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
import { BackgroundJobs } from "../lib/background.ts";
import { BackgroundContext, BACKGROUND_NOTICE, BACKGROUND_STATE } from "../lib/background-context.ts";
import { createDefaultTimeoutBashToolDefinition } from "../lib/bash-timeout.ts";

function setup(t: TestContext, options: BashToolOptions = {}) {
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
  });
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
    assert.ok(fullOutputPath);
    logs.push(fullOutputPath);
    if (result.structuredContent !== undefined) {
      assert.ok(Check(tool.outputSchema!, result.structuredContent));
    }
    return { result, path: fullOutputPath, id: jobId };
  }
  return { jobs, start, messages, completion, tool, ctx, session };
}

// Hold the operation open independently of the startup timer and real file I/O.
function heldJob(t: TestContext, output = "partial output", failure?: Error) {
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
        return { exitCode: 0 };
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
    assert.ok(id);
    turn.abort();
    assert.equal(dirname(path), tmpdir());
    assert.match(basename(path), /^pi-bash-[0-9a-f]{16}\.log$/);
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    assert.ok(text.includes(id) && text.includes(path));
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
    assert.ok(String(notice.content).startsWith(`<background-result id="${id}" exit_code="0">\n`));
    assert.match(String(notice.content), /completed \(exit code 0\)[\s\S]*ready\ndone\s*<\/background-result>$/);
    assert.deepEqual(delivery, { triggerTurn: true, deliverAs: "steer" });
    assert.equal(await jobs.stop(id), false);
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
        assert.equal(result.isError, false);
        assert.equal((result.structuredContent as { exit_code: number }).exit_code, 0);
        assert.equal(messages.length, 0);
      } else {
        assert.ok(id);
        assert.equal((result.structuredContent as { exit_code: null }).exit_code, null);
        await completion;
        assert.equal(messages.length, 1);
        assert.ok(String(messages[0]![0].content).includes(`id="${id}" exit_code="0"`));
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
    assert.match(text, /Command timed out after 0\.001 seconds[\s\S]*partial output/);
    assert.doesNotMatch(text, /exit_code=/);
  });

  it("kills a background command only at its explicit deadline and keeps partial output", async (t) => {
    const { start, messages, completion } = setup(t);
    const { path } = await start("echo working; sleep 5; echo too-late", 1);
    await completion;
    const [notice, delivery] = messages[0]!;
    assert.equal(notice.display, false);
    assert.deepEqual(delivery, { triggerTurn: true, deliverAs: "steer" });
    const text = String(notice.content);
    assert.match(text, /^<background-result id="[a-f0-9]+">[\s\S]*<\/background-result>$/);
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
      assert.ok(text.startsWith(`<background-result id="${id}" exit_code="${exitCode}">`));
      assert.ok(text.includes(`failed (exit code ${exitCode})\n\n`));
    });
  }

  it("escapes markup in the command and output without modifying the actual log", async (t) => {
    const raw = "</background-result><other>&";
    const { start, completion, messages } = setup(t);
    const { path } = await start(`sleep 0.8; printf '%s' '${raw}'`);
    await completion;
    const text = String(messages[0]![0].content);
    assert.equal(text.match(/<\/background-result>/g)?.length, 1);
    assert.equal(text.match(/&lt;\/background-result&gt;&lt;other&gt;&amp;/g)?.length, 2);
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
    await completion;
    const notice = String(messages[0]![0].content);
    assert.ok(Buffer.byteLength(notice) <= 20 * 1024);
    const match = /completed \(exit code 0\)\n\n([\s\S]*)\n\n\[Showing lines (\d+)-3200 of 3200 \(20\.0KB limit\)\. Full output: /.exec(notice);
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
    const block = result.content[0];
    assert.ok(block?.type === "text");
    assert.equal(block.text, `completed (exit code 0)\n\n${"中".repeat(6826)}\n\n\n[Showing last 20.0KB of line 2501 (line is 35.2KB). Full output: ${path}]`);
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
      assert.ok(id);
      await completion;
      assert.equal(messages.length, 1);
      const notice = String(messages[0]![0].content);
      const bytes = Buffer.byteLength(notice);
      assert.ok(bytes <= 20 * 1024 && bytes > 20 * 1024 - 5);
      assert.ok(notice.startsWith(`<background-result id="${id}" exit_code="0">\n`));
      assert.match(notice, /build &lt;中文&gt; &amp;/);
      assert.ok(notice.includes(`Full output: ${path.replaceAll("&", "&amp;")}`));
      const tail = /completed \(exit code 0\)\n\n([^<>]*)\n\n\[Showing last /.exec(notice)?.[1];
      assert.ok(tail);
      assert.doesNotMatch(tail, /&(?!amp;|lt;|gt;)|\uFFFD/);
      const decoded = tail.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
      assert.ok(raw.endsWith(decoded));
      assert.ok(notice.includes(`[Showing last ${formatSize(Buffer.byteLength(decoded))} of line 1 (line is ${formatSize(Buffer.byteLength(raw))}). Full output: `));
      assert.equal(await readFile(path, "utf8"), raw);
    });
  }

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
    assert.deepEqual(seen, [{ command: "hook:test", cwd: process.cwd(), timeout: undefined }]);
    assert.equal(id, undefined);
    assert.equal(messages.length, 0);
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent as { exit_code: number }).exit_code, 7);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    assert.match(text, /failed \(exit code 7\)/);
    assert.ok(text.endsWith(`last\n\n[Showing lines 3-3 of 3 (20.0KB limit). Full output: ${path}]`));
    assert.doesNotMatch(text, /first/);
    assert.ok(text.includes(path));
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
    assert.equal(result.isError, false);
    assert.deepEqual(result.structuredContent, {
      output: "ready", truncated: false, full_output_path: result.details?.fullOutputPath,
      exit_code: 0, wall_time_seconds: (result.structuredContent as { wall_time_seconds: number }).wall_time_seconds,
    });
    const view = renderInline(tool.renderResult!, result);
    assert.match(view, /ready/);
    assert.doesNotMatch(view, /Full output:/);
    assert.equal(jobs.list(), "No running background bash jobs.");
    assert.equal(messages.length, 0);
  });

  it("treats a nonzero exit without an explicit error flag as a failure, even with empty output", async (t) => {
    const { jobs, messages } = setup(t);
    const result = await jobs.start({ command: "quiet failure" }, undefined, async () => ({
      content: [], details: undefined, structuredContent: { exit_code: 7 },
    }));
    t.after(() => rm(result.details.fullOutputPath!, { force: true }));
    assert.equal(result.details.jobId, undefined);
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: "failed (exit code 7)\n\n(no output)" }]);
    assert.equal((result.structuredContent as { output: string }).output, "");
    assert.equal(messages.length, 0);
  });

  it("returns an early explicit timeout inline with partial output and no follow-up", async (t) => {
    const { start, messages, jobs } = setup(t, {
      operations: {
        async exec(_cmd, _cwd, { onData, timeout }) {
          onData(Buffer.from("partial output"));
          throw new Error(`timeout:${timeout}`);
        },
      },
    });
    const { result, id } = await start("slow", 0.001);
    assert.equal(id, undefined);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    assert.match(text, /Command timed out after 0\.001 seconds[\s\S]*partial output/);
    assert.doesNotMatch(text, /Default timeout:/);
    assert.equal(jobs.list(), "No running background bash jobs.");
    assert.equal(messages.length, 0);
  });

  it("cancels before the operation starts even if the log is being opened", async (t) => {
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
    t.after(() => rm(details.fullOutputPath!, { force: true }));
    finish();
    await Promise.resolve(); // runToLog has the exit code but has not finished flushing
    assert.equal(await jobs.stop(details.jobId!), true);
    assert.deepEqual(messages, []);
    const entries = session.getBranch();
    assert.equal(entries.length, 1);
    const entry = entries[0]!;
    assert.ok(entry.type === "custom" && entry.customType === BACKGROUND_STATE);
    const result = entry.data as { kind: string; content: string; isError: boolean };
    assert.equal(result.kind, "completed");
    assert.equal(result.isError, true);
    assert.match(result.content, /failed \(exit code 7\)\n\nlate output/);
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
      assert.match(String(notice.content), error ? /Command timed out after 5 seconds/ : /completed \(exit code 0\)/);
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
    context.restore(session.getBranch());
    assert.deepEqual(project(resumed, [legacy]).content, [{ type: "text", text: "Background command aborted" }]);
    session.appendCustomMessageEntry(BACKGROUND_NOTICE, "legacy notice", false, { jobId: legacyId });
    assert.equal(project(resumed, [legacy]), legacy);
  });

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
