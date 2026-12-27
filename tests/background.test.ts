import assert from "node:assert/strict";
import { EventEmitter, getEventListeners, once } from "node:events";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { Readable } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import {
  type AgentToolResult,
  type BashToolOptions,
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionToolContext,
  formatSize,
  initTheme,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { BackgroundJobs, backgroundOutputSchema } from "../lib/background.ts";
import { BackgroundJobIds, jobId } from "../lib/background-id.ts";
import { BackgroundContext, BACKGROUND_NOTICE, BACKGROUND_STATE } from "../lib/background-context.ts";
import { createDefaultTimeoutBashToolDefinition } from "../lib/bash-timeout.ts";

function setup(t: TestContext, options: BashToolOptions = {}, ids?: BackgroundJobIds) {
  const events = new EventEmitter();
  const messages: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const completion = once(events, "result");
  const session = SessionManager.inMemory(process.cwd());
  const jobs = new BackgroundJobs({
    appendEntry(type, data) {
      session.appendCustomEntry(type, data);
    },
    sendMessage(message, delivery) {
      messages.push([message, delivery]);
      events.emit("result");
    },
  }, ids);
  const ctx = { cwd: process.cwd() } as ExtensionToolContext;
  const tool = createDefaultTimeoutBashToolDefinition({
    cwd: ctx.cwd,
    getDefaultTimeoutSeconds: () => 0.03,
    backgroundJobs: jobs,
    baseOptions: { exposeSessionEnvironment: false, ...options },
  });
  const logs: string[] = [];
  t.after(async () => {
    await jobs.shutdown();
    await Promise.all(logs.map((path) => rm(path, { force: true })));
  });
  async function start(command: string, timeout?: number, signal?: AbortSignal) {
    const result = await tool.execute("call", { command, background: true, timeout }, signal, undefined, ctx);
    const { fullOutputPath, jobId } = result.details ?? {};
    if (fullOutputPath) logs.push(fullOutputPath);
    if (result.structuredContent !== undefined) {
      assert.ok(Check(tool.outputSchema!, result.structuredContent));
    }
    return { result, path: fullOutputPath, id: jobId };
  }
  return { jobs, start, messages, completion, tool, ctx, session };
}

// Hold the operation open independently of the startup timer and real file I/O.
function heldJob(t: TestContext, output = "partial output", failure?: Error, exitCode = 0) {
  const events = new EventEmitter();
  const entered = once(events, "entered");
  const release = once(events, "release");
  const fixture = setup(t, {
    operations: {
      async exec(_command, _cwd, { onData, signal, timeout }) {
        onData(Buffer.from(output));
        events.emit("entered");
        await release;
        if (signal?.aborted) throw new Error("aborted");
        if (failure) throw failure;
        if (timeout !== undefined) throw new Error(`timeout:${timeout}`);
        return { exitCode };
      },
    },
  });
  return { ...fixture, entered, finish: () => events.emit("release") };
}

async function launchedJob(t: TestContext, output: string, failure?: Error) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = heldJob(t, output, failure);
  const launch = fixture.start("background");
  await fixture.entered;
  t.mock.timers.tick(500);
  const { result, id, path } = await launch;
  assert.ok(path);
  assert.ok(id);
  const receipt = {
    role: "toolResult" as const, toolName: "bash", toolCallId: "call", timestamp: 1,
    content: result.content, details: { jobId: id, fullOutputPath: path }, isError: false,
  };
  const entryId = fixture.session.appendMessage(receipt);
  const context = new BackgroundContext();
  function project(jobs = fixture.jobs, messages: ContextEvent["messages"] = [receipt]) {
    const projected = context.project(messages, fixture.session.getBranch(), jobs)?.messages[0] ?? messages[0];
    assert.ok(projected?.role === "toolResult");
    return projected;
  }
  function terminalEntries() {
    return fixture.session.getBranch().filter((e) => e.type === "custom" && e.customType === BACKGROUND_STATE &&
      (e.data as { kind: string }).kind !== "preview");
  }
  return { ...fixture, receipt, id, path, entryId, context, project, terminalEntries };
}

type Render = NonNullable<ReturnType<typeof createDefaultTimeoutBashToolDefinition>["renderResult"]>;

function renderInline(render: Render, result: Parameters<Render>[0]) {
  initTheme("dark");
  const context = { state: {}, showImages: false, args: { command: "test", background: true } } as Parameters<Render>[3];
  const view = render(result, { expanded: true, isPartial: false }, {} as Parameters<Render>[2], context);
  return view.render(200).join("\n");
}

describe("background bash", { timeout: 12000 }, () => {
  it("returns before exit, streams to a private Pi log, and outlives the default and calling turn", async (t) => {
    const { start, jobs, messages, completion, tool } = setup(t, { commandPrefix: "export FROM_PREFIX=ready" });
    const turn = new AbortController();
    const { result, id, path } = await start('echo "$FROM_PREFIX"; sleep 1; echo done >&2', undefined, turn.signal);
    assert.ok(id && path);
    assert.match(id, /^[1-9]\d{5}$/);
    turn.abort();
    assert.equal(dirname(path), tmpdir());
    assert.match(basename(path), /^pi-bash-[0-9a-f]{16}\.log$/);
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    assert.ok(text.startsWith(`Started background bash job ${id}.\nFull output: ${path}\n`));
    assert.doesNotMatch(text, /do not poll|start another copy/i);
    assert.match(text, /Continue independent work or end your turn\. You will be resumed automatically with the output when the command finishes\./);
    assert.doesNotMatch(text, /verify readiness/i);
    assert.doesNotMatch(text, /restart/i);
    assert.doesNotMatch(text, /<background-result/);
    const render = tool.renderResult!;
    type RenderArgs = Parameters<typeof render>;
    for (const expanded of [false, true]) {
      const context = { state: {}, showImages: false } as RenderArgs[3];
      const view = render(result, { expanded, isPartial: false }, {} as RenderArgs[2], context);
      assert.deepEqual(view.render(100), []);
    }
    assert.equal(result.content[0]?.type === "text" && result.content[0].text, text);
    const wallTime = (result.structuredContent as { wall_time_seconds: number }).wall_time_seconds;
    assert.ok(wallTime >= 0.5);
    assert.deepEqual(result.structuredContent, {
      job_id: id, full_output_path: path, output: text, exit_code: null, truncated: false, wall_time_seconds: wallTime,
    });
    assert.ok(jobs.list().includes(id));
    for (let i = 0; i < 100 && !(await stat(path)).size; i++) await delay(10);
    assert.equal(await readFile(path, "utf8"), "ready\n");
    assert.equal(messages.length, 0);
    await completion;
    assert.equal(await readFile(path, "utf8"), "ready\ndone\n");
    assert.equal(messages.length, 1);
    const [notice, delivery] = messages[0]!;
    assert.equal(notice.customType, "bash-background-result");
    assert.equal(notice.display, false);
    assert.equal(notice.content, `<background-result id="${id}">\nready\ndone\n\n</background-result>`);
    assert.deepEqual(delivery, { triggerTurn: true, deliverAs: "steer" });
    assert.equal(await jobs.stop(id), false);
  });

  it("uses the same ID range for new receipts and recovery, reading hex IDs only for compatibility", () => {
    const ids = new BackgroundJobIds((min, limit) => {
      assert.deepEqual([min, limit], [100_000, 1_000_000]);
      return min;
    });
    const schema = backgroundOutputSchema.properties.job_id;
    for (const id of [ids.reserve(), "999999"]) {
      assert.ok(Check(schema, id));
      assert.equal(jobId({ jobId: id }), id);
    }
    const legacy = "0123456789abcdef";
    assert.equal(Check(schema, legacy), false);
    assert.equal(jobId({ jobId: legacy }), legacy);
    for (const invalid of ["012345", "12345", "1000000", "123456:call", 123456, null]) {
      assert.equal(Check(schema, invalid), false);
      assert.equal(jobId({ jobId: invalid }), undefined);
    }
  });

  it("retries ID collisions across concurrent launches and jobs still stopping", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const candidates = [100000, 100000, 999999, 100000, 999999, 382916];
    const ids = new BackgroundJobIds(() => {
      const next = candidates.shift();
      assert.ok(next);
      return next;
    });
    const events = new EventEmitter();
    const release = once(events, "release");
    const { start, jobs } = setup(t, {
      operations: { async exec(command) {
        events.emit(command);
        await release;
        return { exitCode: 0 };
      } },
    }, ids);
    async function launch(...commands: string[]) {
      const entered = commands.map((cmd) => once(events, cmd));
      const running = Promise.all(commands.map((cmd) => start(cmd)));
      await Promise.all(entered);
      t.mock.timers.tick(500);
      return running;
    }
    try {
      const pair = await launch("one", "two");
      assert.deepEqual(pair.map(({ id }) => id).sort(), ["100000", "999999"]);
      assert.notEqual(pair[0]!.path, pair[1]!.path);
      const stopping = jobs.stop("100000");
      const [third] = await launch("three");
      assert.equal(third!.id, "382916");
      assert.ok(jobs.list().includes("999999:"));
      events.emit("release");
      assert.equal(await stopping, true);
    } finally {
      events.emit("release");
    }
  });

  it("does not recycle a startup handle already shown by /bg even if the command finishes inline", async (t) => {
    const ids = new BackgroundJobIds(() => 382916);
    const { start, jobs } = setup(t, {
      operations: { async exec() {
        assert.match(jobs.list(), /^382916:/);
        return { exitCode: 0 };
      } },
    }, ids);
    const { result, id } = await start("fast");
    assert.equal(result.isError, undefined);
    assert.equal(id, undefined);
    assert.notEqual(ids.reserve(), "382916");
  });

  it("reclaims inline IDs but never reassigns a receipt after completion or resume", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ids = new BackgroundJobIds(() => 999999);
    const events = new EventEmitter();
    const entered = once(events, "entered");
    const release = once(events, "release");
    const { start, completion, session } = setup(t, {
      operations: { async exec(cmd) {
        if (cmd === "slow") {
          events.emit("entered");
          await release;
        }
        return { exitCode: 0 };
      } },
    }, ids);
    assert.equal((await start("fast")).id, undefined);
    const launch = start("slow");
    await entered;
    t.mock.timers.tick(500);
    events.emit("release");
    const { id, result } = await launch;
    assert.equal(id, "999999");
    session.appendMessage({
      role: "toolResult", toolName: "bash", toolCallId: "call", timestamp: 1,
      content: result.content, details: { jobId: id }, isError: false,
    });
    await completion;
    assert.equal(ids.reserve(), "100000");
    const reopened = new BackgroundJobIds(() => 999999);
    new BackgroundContext(reopened).restore(session.getBranch());
    assert.equal(reopened.reserve(), "100000");
  });

  for (const ms of [499, 500, 501]) {
    it(`delivers exactly once when the operation finishes at ${ms}ms`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const turn = new AbortController();
      const { start, entered, finish, messages, completion, jobs } = heldJob(t);
      const launch = start("boundary", undefined, turn.signal);
      await entered;
      t.mock.timers.tick(ms);
      finish();
      const { result, id } = await launch;
      assert.equal(getEventListeners(turn.signal, "abort").length, 0);
      t.mock.timers.tick(1000);
      if (ms < 500) {
        assert.equal(id, undefined);
        assert.equal(result.isError, undefined);
        assert.equal((result.structuredContent as { exit_code: number }).exit_code, 0);
        assert.equal(messages.length, 0);
      } else {
        assert.ok(id);
        assert.equal((result.structuredContent as { exit_code: null }).exit_code, null);
        await completion;
        assert.equal(messages.length, 1);
        assert.ok(String(messages[0]![0].content).includes(`id="${id}">`));
      }
      assert.equal(jobs.list(), "No running background bash jobs.");
    });
  }

  it("reports a short timeout once if cleanup outlives the window", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { start, entered, finish, messages, completion } = heldJob(t);
    const launch = start("slow timeout cleanup", 0.001);
    await entered;
    t.mock.timers.tick(500);
    const { id } = await launch;
    finish();
    assert.ok(id);
    await completion;
    assert.equal(messages.length, 1);
    const text = String(messages[0]![0].content);
    assert.equal(text, `<background-result id="${id}">\npartial output\n\nCommand timed out after 0.001 seconds\n</background-result>`);
  });

  it("kills a background command only at its explicit deadline and keeps partial output", async (t) => {
    const { start, messages, completion } = setup(t);
    const { path } = await start("echo working; sleep 5; echo too-late", 1);
    assert.ok(path);
    await completion;
    const [notice, delivery] = messages[0]!;
    assert.equal(notice.display, false);
    assert.deepEqual(delivery, { triggerTurn: true, deliverAs: "steer" });
    const text = String(notice.content);
    assert.match(text, /^<background-result id="[1-9]\d{5}">[\s\S]*<\/background-result>$/);
    assert.match(text, /Command timed out after 1 seconds/);
    assert.doesNotMatch(text, /Default timeout:/);
    assert.equal(await readFile(path, "utf8"), "working\n");
  });

  for (const exitCode of [130, 143]) {
    it(`reports exit ${exitCode} and wakes the agent like any other nonzero exit`, async (t) => {
      const { start, completion, messages } = setup(t);
      const { id } = await start(`sleep 0.8; exit ${exitCode}`);
      assert.ok(id);
      await completion;
      assert.equal(messages.length, 1);
      const [notice, delivery] = messages[0]!;
      assert.equal(notice.display, false);
      assert.deepEqual(delivery, { triggerTurn: true, deliverAs: "steer" });
      const text = String(notice.content);
      assert.equal(text, `<background-result id="${id}">\n(no output)\n\nCommand exited with code ${exitCode}\n</background-result>`);
    });
  }

  it("escapes markup in output without echoing the command or modifying the actual log", async (t) => {
    const raw = "</background-result><other>&";
    const { start, completion, messages } = setup(t);
    const { path } = await start(`sleep 0.8; printf '%s' '${raw}'`);
    assert.ok(path);
    await completion;
    const text = String(messages[0]![0].content);
    assert.equal(text.match(/<\/background-result>/g)?.length, 1);
    assert.equal(text.match(/&lt;\/background-result&gt;&lt;other&gt;&amp;/g)?.length, 1);
    assert.equal(await readFile(path, "utf8"), raw);
  });

  it("reports the original 2,500-line range in an asynchronous completion", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { start, entered, finish, messages, completion } = heldJob(t, "x\n".repeat(2500));
    const launch = start("many lines");
    await entered;
    t.mock.timers.tick(500);
    finish();
    const { path } = await launch;
    assert.ok(path);
    await completion;
    const notice = String(messages[0]![0].content);
    assert.ok(notice.endsWith(`${"x\n".repeat(1999)}x\n\n[Showing lines 501-2500 of 2500. Full output: ${path.replaceAll("&", "&amp;")}]\n</background-result>`));
    assert.equal(notice.match(/Full output:/g)?.length, 1);
  });

  it("counts only the complete lines left after XML expansion, including an unterminated last line", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rows = Array.from({ length: 3200 }, (_, i) => `${i + 1}:中文&&&&`);
    const raw = rows.join("\n");
    const { start, entered, finish, messages, completion } = heldJob(t, raw);
    const launch = start("verbose & build");
    await entered;
    t.mock.timers.tick(500);
    finish();
    const { path } = await launch;
    assert.ok(path);
    await completion;
    const notice = String(messages[0]![0].content);
    assert.ok(Buffer.byteLength(notice) <= 20 * 1024);
    const match = /^<background-result id="[1-9]\d{5}">\n([\s\S]*)\n\n\[Showing lines (\d+)-3200 of 3200 \(20\.0KB limit\)\. Full output: /.exec(notice);
    assert.ok(match);
    const first = Number(match[2]);
    assert.ok(first > 2000 && first < 3200);
    assert.equal(match[1], rows.slice(first - 1).join("\n").replaceAll("&", "&amp;"));
    assert.equal(await readFile(path, "utf8"), raw);
  });

  it("tracks a partial UTF-8 line across chunks, including a trailing blank line", async (t) => {
    const raw = Buffer.from("x\n".repeat(2500) + "中".repeat(12000) + "\n\n");
    const { start } = setup(t, {
      operations: { async exec(_cmd, _cwd, { onData }) {
        for (let i = 0; i < raw.length; i += 997) onData(raw.subarray(i, i + 997));
        return { exitCode: 0 };
      } },
    });
    const { result, path } = await start("long line");
    assert.ok(path);
    const block = result.content[0];
    assert.ok(block?.type === "text");
    assert.equal(block.text, `${"中".repeat(6826)}\n\n\n[Showing last 20.0KB of line 2501 (line is 35.2KB). Full output: ${path}]`);
    assert.deepEqual(await readFile(path), raw);
  });

  for (const [label, raw] of [
    ["30,000 ampersands", "&".repeat(30_000)],
    ["expansion below the raw byte limit", "&".repeat(5_000)],
    ["mixed UTF-8 and markup", "🌍<&>中".repeat(2_000) + "末尾</background-result>&"],
  ] as const) {
    it(`budgets the complete escaped notification for ${label}`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { start, entered, finish, messages, completion } = heldJob(t, raw);
      const launch = start("build <中文> &");
      await entered;
      t.mock.timers.tick(500);
      finish();
      const { id, path } = await launch;
      assert.ok(path);
      assert.ok(id);
      await completion;
      assert.equal(messages.length, 1);
      const notice = String(messages[0]![0].content);
      const bytes = Buffer.byteLength(notice);
      assert.ok(bytes <= 20 * 1024 && bytes > 20 * 1024 - 5);
      assert.ok(notice.startsWith(`<background-result id="${id}">\n`));
      assert.doesNotMatch(notice, /build &lt;中文&gt; &amp;/);
      assert.ok(notice.includes(`Full output: ${path.replaceAll("&", "&amp;")}`));
      const tail = /^<background-result id="[1-9]\d{5}">\n([^<>]*)\n\n\[Showing last /.exec(notice)?.[1];
      assert.ok(tail);
      assert.doesNotMatch(tail, /&(?!amp;|lt;|gt;)|\uFFFD/);
      const decoded = tail.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
      assert.ok(raw.endsWith(decoded));
      assert.ok(notice.includes(`[Showing last ${formatSize(Buffer.byteLength(decoded))} of line 1 (line is ${formatSize(Buffer.byteLength(raw))}). Full output: `));
      assert.equal(await readFile(path, "utf8"), raw);
    });
  }

  it("keeps the nonzero exit only in the body after clipping escaped output", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { start, entered, finish, completion, messages } = heldJob(t, "&".repeat(8000), undefined, 7);
    const launch = start("verbose failure");
    await entered;
    t.mock.timers.tick(500);
    finish();
    const { id } = await launch;
    await completion;
    const notice = String(messages[0]![0].content);
    assert.ok(Buffer.byteLength(notice) <= 20 * 1024);
    assert.ok(notice.startsWith(`<background-result id="${id}">\n&amp;`));
    assert.ok(notice.endsWith("]\n\nCommand exited with code 7\n</background-result>"));
    assert.equal(notice.match(/Command exited with code/g)?.length, 1);
  });

  it("preserves the notification envelope even for an oversized operation error", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { start, entered, finish, messages, completion } = heldJob(t, "", new Error("<".repeat(10_000)));
    const launch = start("broken");
    await entered;
    t.mock.timers.tick(500);
    finish();
    const { id } = await launch;
    await completion;
    const notice = String(messages[0]![0].content);
    assert.ok(Buffer.byteLength(notice) <= 20 * 1024);
    assert.ok(notice.startsWith(`<background-result id="${id}">`));
    assert.match(notice, /Full output: .*\n\[Job details truncated\]\n<\/background-result>$/);
  });

  it("preserves custom operations and delivers one bounded tail on fast nonzero exit", async (t) => {
    const output = `first\n${"x".repeat(20 * 1024 + 10)}\nlast\n`;
    const seen: unknown[] = [];
    const { start, messages, tool } = setup(t, {
      spawnHook: (spawn) => ({ ...spawn, command: `hook:${spawn.command}` }),
      operations: {
        async exec(command, cwd, { timeout, onData }) {
          seen.push({ command, cwd, timeout });
          onData(Buffer.from(output));
          return { exitCode: 7 };
        },
      },
    });
    const { path, result, id } = await start("test");
    assert.ok(path);
    assert.deepEqual(seen, [{ command: "hook:test", cwd: process.cwd(), timeout: undefined }]);
    assert.equal(id, undefined);
    assert.equal(messages.length, 0);
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent as { exit_code: number }).exit_code, 7);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    assert.equal(text, `last\n\n[Showing lines 3-3 of 3 (20.0KB limit). Full output: ${path}]\n\nCommand exited with code 7`);
    assert.equal(renderInline(tool.renderResult!, result).match(/Full output:/g)?.length, 1);
    assert.equal(await readFile(path, "utf8"), output);
  });

  it("slows a fast output pipe while the log drains and retains every byte", async (t) => {
    const chunks = Array.from({ length: 32 }, (_, i) => Buffer.alloc(64 * 1024, 65 + i));
    const pipe = Readable.from(chunks);
    let pauses = 0;
    pipe.on("pause", () => pauses++);
    const { start, completion, messages } = setup(t, {
      operations: {
        async exec(_command, _cwd, { onData }) {
          const end = once(pipe, "end");
          pipe.on("data", onData);
          await end;
          await delay(600);
          return { exitCode: 0 };
        },
      },
    });
    const { path } = await start("verbose-build");
    assert.ok(path);
    await completion;
    assert.ok(pauses > 0);
    assert.deepEqual(await readFile(path), Buffer.concat(chunks));
    const notice = String(messages[0]![0].content);
    assert.match(notice, /of line 1 \(line is 2\.0MB\)\. Full output:/);
    assert.equal(Buffer.byteLength(notice), 20 * 1024);
    assert.ok(notice.includes("`".repeat(100) + "\n\n[Showing last "));
  });

  it("returns fast success inline without registering a follow-up", async (t) => {
    const { start, jobs, messages, tool } = setup(t, {
      operations: { async exec(_cmd, _cwd, { onData }) {
        onData(Buffer.from("ready"));
        return { exitCode: 0 };
      } },
    });
    const { result, id } = await start("quick");
    assert.equal(id, undefined);
    assert.equal(result.isError, undefined);
    assert.equal(result.details, undefined);
    assert.deepEqual(result.content, [{ type: "text", text: "ready" }]);
    assert.deepEqual(result.structuredContent, {
      output: "ready", truncated: false,
      exit_code: 0, wall_time_seconds: (result.structuredContent as { wall_time_seconds: number }).wall_time_seconds,
    });
    const view = renderInline(tool.renderResult!, result);
    assert.match(view, /ready/);
    assert.doesNotMatch(view, /Full output:/);
    assert.equal(jobs.list(), "No running background bash jobs.");
    assert.equal(messages.length, 0);
  });

  it("preserves a quiet nonzero exit without creating a log", async (t) => {
    const { start, messages } = setup(t, { operations: { async exec() { return { exitCode: 7 }; } } });
    const { result } = await start("quiet failure");
    assert.equal(result.details, undefined);
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: "(no output)\n\nCommand exited with code 7" }]);
    assert.equal((result.structuredContent as { output: string }).output, "");
    assert.equal(messages.length, 0);
  });

  it("throws an early explicit timeout with partial output and no follow-up", async (t) => {
    const { start, messages, jobs } = setup(t, {
      operations: {
        async exec(_cmd, _cwd, { onData, timeout }) {
          onData(Buffer.from("\x1b[31mpartial\x1b[0m\r\noutput"));
          throw new Error(`timeout:${timeout}`);
        },
      },
    });
    await assert.rejects(start("slow", 0.001), { message: "\x1b[31mpartial\x1b[0m\r\noutput\n\nCommand timed out after 0.001 seconds" });
    assert.equal(jobs.list(), "No running background bash jobs.");
    assert.equal(messages.length, 0);
  });

  it("cancels before the operation starts without opening a log", async (t) => {
    let calls = 0;
    const { start, jobs, messages } = setup(t, {
      operations: { async exec() { calls++; return { exitCode: 0 }; } },
    });
    const turn = new AbortController();
    const launch = start("never ran", undefined, turn.signal);
    turn.abort();
    await assert.rejects(launch, { message: "Operation aborted" });
    assert.equal(calls, 0);
    assert.equal(jobs.list(), "No running background bash jobs.");
    assert.deepEqual(messages, []);
  });

  it("distinguishes a running but silent command from an unstarted operation", async (t) => {
    const turn = new AbortController();
    const { start, entered, finish, messages } = heldJob(t, "");
    const launch = start("silent", undefined, turn.signal);
    await entered;
    turn.abort();
    finish();
    await assert.rejects(launch, { message: "Command aborted" });
    assert.deepEqual(messages, []);
  });

  it("uses only a filtered, UTF-8-safe tail when aborted before the pipe drains", async (t) => {
    const turn = new AbortController();
    const { start, messages } = setup(t, {
      operations: { async exec(_cmd, _cwd, { onData }) {
        const bytes = Buffer.from("first\n" + "中".repeat(30_000) + "\x1b[31mend\x1b[0m\x00");
        onData(bytes.subarray(0, 100));
        onData(bytes.subarray(100));
        turn.abort();
        throw new Error("aborted");
      } },
    });
    await assert.rejects(start("verbose", undefined, turn.signal), (error: Error) => {
      assert.match(error.message, /^中+end\n\nCommand aborted$/);
      assert.ok(Buffer.byteLength(error.message) <= 20 * 1024);
      return true;
    });
    assert.deepEqual(messages, []);
  });

  for (const ms of [1, 500]) {
    it(`lets abort at ${ms}ms win before handoff, without waiting for cleanup`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const turn = new AbortController();
      const { start, jobs, messages, entered, finish } = heldJob(t);
      const launch = start("slow cleanup", undefined, turn.signal);
      await entered;
      const path = jobs.list().split("\n")[1]!;
      t.mock.timers.tick(ms);
      // At 500ms the timer has fired, but its Promise continuation has not run yet.
      turn.abort();
      try {
        await assert.rejects(launch, { message: "partial output\n\nCommand aborted" });
        assert.equal(getEventListeners(turn.signal, "abort").length, 0);
        assert.ok(jobs.list().includes(path));
      } finally {
        finish();
      }
      await jobs.shutdown();
      await assert.rejects(stat(path), { code: "ENOENT" });
      assert.equal(messages.length, 0);
    });
  }

  for (const [label, raw, expected] of [
    ["silent", "", "Background command aborted"],
    ["filtered", "\x1b[32m已有输出\x1b[0m\x07", "已有输出\n\nBackground command aborted"],
    ["line-limited", "old\n".repeat(500) + "x\n".repeat(2000), "x\n".repeat(2000) + "\nBackground command aborted"],
  ] as const) {
    it(`stops a ${label} job once and waits for cleanup without notifying the model`, async (t) => {
      const { id, jobs, finish, messages, context, session, project, receipt, terminalEntries } = await launchedJob(t, raw);
      context.restore(session.getBranch());
      assert.equal(project(), receipt); // live, even when the session tree is re-read
      let stopped = false;
      const stopping = jobs.stop(id).then((value) => { stopped = value; });
      await nextTurn();
      assert.equal(stopped, false);
      assert.equal(project(), receipt);
      finish();
      await stopping;
      assert.equal(stopped, true);
      assert.equal(await jobs.stop(id), false);
      assert.deepEqual(messages, []);
      assert.equal(terminalEntries().length, 1);
      assert.equal(project().isError, true);
      assert.deepEqual(project().content, [{ type: "text", text: expected }]);
      assert.ok(receipt.details.jobId && !receipt.isError);
    });
  }

  it("keeps just one terminal outcome if stop and exit race in the same turn", async (t) => {
    const { id, jobs, finish, messages, project, terminalEntries } = await launchedJob(t, "partial");
    finish();
    await Promise.all([jobs.stop(id), jobs.shutdown()]);
    assert.equal(terminalEntries().length, 1);
    assert.deepEqual(messages, []);
    assert.deepEqual(project().content, [{ type: "text", text: "partial\n\nBackground command aborted" }]);
  });

  for (const decision of ["hide", "allow", "shutdown"] as const) {
    it(`gates a finished job on the launch decision: ${decision}`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const events = new EventEmitter();
      const entered = once(events, "entered");
      const release = once(events, "release");
      const states: unknown[] = [];
      const notices: unknown[] = [];
      const jobs = new BackgroundJobs({
        on: () => () => {}, // simulate a host, with completion of the launch driven below
        appendEntry(_type, data) { states.push(data); },
        sendMessage(message) { notices.push(message.content); events.emit("notice"); },
      });
      const launch = jobs.start({ command: "test", toolCallId: "call" }, undefined, async (_signal, onData) => {
        onData(Buffer.from("private"));
        events.emit("entered");
        await release;
        return { content: [], details: undefined, structuredContent: { exit_code: 0 } };
      });
      await entered;
      t.mock.timers.tick(500);
      const receipt = await launch;
      assert.ok(receipt.details);
      const { jobId: id, fullOutputPath } = receipt.details;
      t.after(async () => {
        await jobs.shutdown();
        await rm(fullOutputPath!, { force: true });
      });
      events.emit("release");
      // The host can still be waiting for an async tool_result handler.
      await delay(50);
      assert.deepEqual({ states, notices }, { states: [], notices: [] });
      if (decision === "allow") {
        const delivered = once(events, "notice");
        jobs.observeLaunch("call", receipt, false);
        await delivered;
        assert.deepEqual(notices, [`<background-result id="${id}">\nprivate\n</background-result>`]);
      } else {
        if (decision === "hide") {
          jobs.observeLaunch("call", { content: [{ type: "text", text: "[hidden]" }], details: receipt.details }, false);
        }
        await jobs.shutdown();
        assert.deepEqual(states, [{ jobId: id, toolCallId: "call", kind: "withheld" }]);
        assert.deepEqual(notices, []);
      }
    });
  }

  it("preserves a completed exit if stop arrives while its log is still flushing", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { jobs, session, messages } = setup(t);
    const events = new EventEmitter();
    const entered = once(events, "entered");
    let finish!: () => void;
    const launch = jobs.start({ command: "failed", toolCallId: "race" }, undefined, (_signal, onData) =>
      new Promise<AgentToolResult<undefined>>((resolve) => {
        finish = () => {
          onData(Buffer.from("late output"));
          resolve({ content: [], details: undefined, structuredContent: { exit_code: 7 } });
        };
        events.emit("entered");
      }));
    await entered;
    t.mock.timers.tick(500);
    const { details } = await launch;
    assert.ok(details);
    t.after(() => rm(details.fullOutputPath!, { force: true }));
    finish();
    await Promise.resolve(); // captureRun has the exit code but has not finished flushing
    assert.equal(await jobs.stop(details.jobId!), true);
    assert.deepEqual(messages, []);
    const entries = session.getBranch();
    assert.equal(entries.length, 1);
    const entry = entries[0]!;
    assert.ok(entry.type === "custom" && entry.customType === BACKGROUND_STATE);
    const result = entry.data as { kind: string; content: string; isError: boolean };
    assert.equal(result.kind, "completed");
    assert.equal(result.isError, true);
    assert.equal(result.content, `<background-result id="${details.jobId}">\nlate output\n\nCommand exited with code 7\n</background-result>`);
  });

  for (const error of [undefined, new Error("timeout:5")]) {
    it(`restores the real ${error ? "timeout" : "success"} if the completion was queued but not delivered`, async (t) => {
      const { id, jobs, finish, messages, completion, session, project, context, receipt, terminalEntries } =
        await launchedJob(t, "final output", error);
      finish();
      await completion;
      assert.equal(await jobs.stop(id), false);
      assert.equal(messages.length, 1);
      assert.equal(terminalEntries().length, 1);
      const [notice] = messages[0]!;
      context.restore(session.getBranch());
      const recovered = project(new BackgroundJobs());
      assert.equal(recovered.isError, !!error);
      assert.deepEqual(recovered.content, [{ type: "text", text: notice.content }]);
      assert.match(String(notice.content), error ? /final output\n\nCommand timed out after 5 seconds/ : /^<background-result id="[1-9]\d{5}">\nfinal output\n<\/background-result>$/);
      session.appendCustomMessageEntry(notice.customType, notice.content, false, notice.details);
      context.restore(session.getBranch());
      assert.equal(project(new BackgroundJobs()), receipt); // the delivered notification is authoritative
    });
  }

  it("recovers lost jobs from this branch and call only, never from a path in the receipt", async (t) => {
    const { id, path, entryId, session, context, project, receipt, finish, completion } =
      await launchedJob(t, "\x1b[32mpartial\x1b[0m\x01");
    finish();
    await completion;
    session.appendCustomMessageEntry(BACKGROUND_NOTICE, "other branch", false, { jobId: id, toolCallId: "call" });
    session.branch(entryId);
    session.appendCustomMessageEntry(BACKGROUND_NOTICE, "wrong call", false, { jobId: id, toolCallId: "different" });
    session.appendCustomEntry(BACKGROUND_STATE, { jobId: id, toolCallId: "different", kind: "aborted", output: "secret" });
    session.appendCustomEntry(BACKGROUND_STATE, { jobId: "1111111111111111", toolCallId: "call", kind: "aborted", output: "secret" });
    await writeFile(path, "file contents must never be returned");
    context.restore(session.getBranch());
    const resumed = new BackgroundJobs();
    assert.deepEqual(project(resumed).content, [{ type: "text", text: "partial\n\nBackground command aborted" }]);
    const other = { ...receipt, toolCallId: "other" };
    assert.equal(project(resumed, [other]), other);
    const redacted = { ...receipt, content: [{ type: "text" as const, text: "[filtered]" }] };
    assert.equal(project(resumed, [redacted]), redacted);
    const nested = { ...receipt, toolName: "codemode" };
    assert.equal(project(resumed, [nested]), nested);

    // Legacy receipt with no trusted snapshot, even though the file exists.
    const legacyId = "1234567890abcdef";
    const legacy = {
      ...receipt, details: { jobId: legacyId, fullOutputPath: path },
      content: [{ type: "text" as const, text: `Started background bash job ${legacyId}.\nFull output: ${path}` }],
    };
    session.appendMessage(legacy);
    const oldState = { jobId: legacyId, toolCallId: "call", kind: "aborted", output: "old unfiltered output" };
    session.appendCustomEntry("pi-timeout:background-result", oldState);
    context.restore(session.getBranch());
    assert.deepEqual(project(resumed, [legacy]).content, [{ type: "text", text: "Background command aborted" }]);
    session.appendCustomEntry("pi-timeout:background-result", {
      ...oldState, kind: "completed", isError: false, content: "old unfiltered completion",
    });
    assert.deepEqual(project(resumed, [legacy]).content, [{ type: "text", text: "completed" }]);
    session.appendCustomMessageEntry(BACKGROUND_NOTICE, "legacy notice", false, { jobId: legacyId });
    assert.equal(project(resumed, [legacy]), legacy);
  });

  for (const initial of ["first", ""]) {
    it(`recovers a post-handoff checkpoint after an initially ${initial ? "noisy" : "silent"} launch`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const events = new EventEmitter();
      const entered = once(events, "entered");
      const { start, jobs, messages, session } = setup(t, {
        operations: { async exec(_command, _cwd, { onData, signal }) {
          onData(Buffer.from(initial));
          events.on("data", (text: string) => onData(Buffer.from(text)));
          events.emit("entered");
          await once(signal!, "abort");
          throw new Error("aborted");
        } },
      });
      const launch = start("long job");
      await entered;
      t.mock.timers.tick(500);
      const { result, id, path } = await launch;
      assert.ok(id);
      assert.deepEqual(result.details, { jobId: id, fullOutputPath: path });
      const receipt = {
        role: "toolResult" as const, toolName: "bash", toolCallId: "call", isError: false, timestamp: 1,
        details: { jobId: id },
        content: [{ type: "text" as const, text: "Different wording" }],
      };
      session.appendMessage(receipt);
      events.emit("data", "-later \x1b[32moutput\x1b[0m");
      await nextTurn();
      t.mock.timers.tick(5000);
      await nextTurn();
      const branch = session.getBranch();
      assert.doesNotMatch(JSON.stringify(branch), /\\u001b/);
      const restored = new BackgroundContext();
      restored.restore(branch);
      const projected = restored.project([receipt], branch, new BackgroundJobs())!.messages[0]!;
      assert.ok(projected.role === "toolResult" && projected.isError);
      assert.deepEqual(projected.content, [{ type: "text", text: initial + "-later output\n\nBackground command aborted" }]);
      t.mock.timers.tick(10_000);
      await nextTurn();
      assert.deepEqual(session.getBranch(), branch);
      await jobs.stop(id);
      assert.deepEqual(messages, []);
      t.mock.timers.tick(60_000);
      await nextTurn();
      assert.equal(session.getBranch().length, branch.length + 1);
    });
  }

  it("waits for a concurrent /bg stop during startup before completing shutdown", async (t) => {
    const { start, jobs, messages, entered, finish } = heldJob(t);
    const launch = start("stopping");
    await entered;
    const [row, path] = jobs.list().split("\n");
    t.after(() => rm(path!, { force: true }));
    const stopping = jobs.stop(row!.split(":")[0]!);
    let closed = false;
    const shutdown = jobs.shutdown().then(() => { closed = true; });
    try {
      await assert.rejects(launch, /Command aborted/);
      await nextTurn();
      assert.equal(closed, false);
    } finally {
      finish();
    }
    assert.equal(await stopping, true);
    await shutdown;
    assert.equal(messages.length, 0);
  });

  it("registers the job before a custom operation can synchronously shut down the session", async (t) => {
    const { jobs, messages } = setup(t);
    let shutdown: Promise<void> | undefined;
    let aborted = false;
    const launch = jobs.start({ command: "shutdown" }, undefined, async (signal) => {
      const path = jobs.list().split("\n")[1];
      if (path) t.after(() => rm(path, { force: true }));
      shutdown = jobs.shutdown();
      aborted = signal.aborted;
      return { content: [], details: undefined, structuredContent: { exit_code: 0 } };
    });
    await assert.rejects(launch, /Command aborted/);
    await shutdown;
    assert.equal(aborted, true);
    assert.equal(messages.length, 0);
  });

  it("rejects invalid timeouts or an already aborted call before starting work", async (t) => {
    let calls = 0;
    const { start, messages } = setup(t, {
      operations: { async exec() { calls++; return { exitCode: 0 }; } },
    });
    for (const timeout of [0, -2, Infinity, 2_147_484]) {
      await assert.rejects(start("noop", timeout), /Invalid timeout/);
    }
    await assert.rejects(start("noop", undefined, AbortSignal.abort()), { message: "Operation aborted" });
    assert.equal(calls, 0);
    assert.equal(messages.length, 0);
  });

  it("treats background: false exactly like foreground, including a default timeout", async (t) => {
    const { tool, ctx, messages } = setup(t);
    await assert.rejects(
      tool.execute("fg", { command: "sleep 2", background: false }, undefined, undefined, ctx),
      /Default timeout: Command timed out after 0\.03 seconds/,
    );
    assert.equal(messages.length, 0);
  });
});
