import assert from "node:assert/strict";
import { EventEmitter, getEventListeners, once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import {
  type BashToolOptions,
  type ExtensionAPI,
  type ExtensionToolContext,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { BackgroundJobs } from "../lib/background.ts";
import { createDefaultTimeoutBashToolDefinition } from "../lib/bash-timeout.ts";

function setup(t: TestContext, options: BashToolOptions = {}) {
  const events = new EventEmitter();
  const messages: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const completion = once(events, "result");
  const jobs = new BackgroundJobs({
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
  return { jobs, start, messages, completion, tool, ctx };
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
    assert.match(text, /do not poll/i);
    assert.match(text, /Continue independent work or end your turn\./);
    assert.match(text, /resumed automatically with the output/i);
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

  it("releases an explicit background launch on steer without waiting out the startup window", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { jobs, start, entered, finish, completion, messages } = heldJob(t);
    const launch = start("build");
    await entered;
    jobs.onInput(() => true);
    const { id, result } = await launch;
    assert.ok(id);
    assert.doesNotMatch(JSON.stringify(result.content), /new user message/);
    finish();
    await completion;
    assert.equal(messages.length, 1);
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
      const tail = /\[Output truncated; showing tail\]\n([^<>]*)\n<\/background-result>$/.exec(notice)?.[1];
      assert.ok(tail);
      assert.doesNotMatch(tail, /&(?!amp;|lt;|gt;)|\uFFFD/);
      const decoded = tail.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
      assert.ok(raw.endsWith(decoded));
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
    assert.match(text, /truncated[\s\S]*last/);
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
    assert.match(notice, /Output truncated/);
    assert.equal(Buffer.byteLength(notice), 20 * 1024);
    assert.ok(notice.endsWith("`".repeat(100) + "\n</background-result>"));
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
        await assert.rejects(launch, /Command aborted/);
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
    await assert.rejects(start("noop", undefined, AbortSignal.abort()), /Command aborted/);
    assert.equal(calls, 0);
    assert.equal(messages.length, 0);
  });

  for (const [label, prefix, spilled] of [
    ["a short prefix", "x".repeat(10), false],
    ["a large prefix", "x".repeat(80 * 1024), true],
    ["a burst of short lines between Pi's throttled updates", "x\n".repeat(2100), true],
  ] as const) {
    it(`hands off a foreground command once with ${label}`, async (t) => {
      const events = new EventEmitter();
      const ready = once(events, "ready");
      const finish = once(events, "finish");
      const turn = new AbortController();
      const output = Buffer.from(prefix + "\n🌍done\n");
      const split = Buffer.byteLength(prefix) + 2; // Middle of the four-byte globe.
      let calls = 0;
      const { jobs, tool, ctx, messages, completion } = setup(t, {
        operations: { async exec(_command, _cwd, { onData, signal, timeout }) {
          calls++;
          assert.equal(timeout, 20);
          onData(output.subarray(0, 1));
          onData(output.subarray(1, split));
          events.emit("ready");
          await finish;
          assert.equal(signal?.aborted, false);
          onData(output.subarray(split));
          return { exitCode: 7 };
        } },
      });
      let updates = 0;
      let nativePath: string | undefined;
      const running = tool.execute("fg", { command: "build", timeout: 20, background: false }, turn.signal, (update) => {
        updates++;
        nativePath = update.details?.fullOutputPath;
      }, ctx);
      await ready;
      assert.equal(jobs.list(), "No running background bash jobs.");
      jobs.onInput(() => true);
      jobs.onInput(() => true);
      const result = await running;
      const { jobId, fullOutputPath } = result.details ?? {};
      assert.ok(jobId && fullOutputPath);
      t.after(() => rm(fullOutputPath, { force: true }));
      if (spilled) assert.equal(fullOutputPath, nativePath);
      assert.ok(Check(tool.outputSchema!, result.structuredContent));
      assert.match(JSON.stringify(result.content), /new user message/);
      assert.equal(getEventListeners(turn.signal, "abort").length, 0);
      assert.ok(jobs.list().includes(jobId));
      assert.equal(messages.length, 0);
      const prior = updates;
      turn.abort();
      events.emit("finish");
      await completion;
      assert.equal(calls, 1);
      assert.equal(updates, prior);
      assert.deepEqual(await readFile(fullOutputPath), output);
      assert.equal(messages.length, 1);
      assert.match(String(messages[0]![0].content), /exit_code="7"[\s\S]*🌍done/);
      assert.equal(jobs.list(), "No running background bash jobs.");
    });
  }

  for (const size of [51199, 51200, 51201]) {
    it(`creates only one log for a UTF-8 character split at byte ${size}`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "pi-timeout-split-"));
      const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
      const original = process.env[key];
      process.env[key] = dir;
      t.after(async () => {
        if (original === undefined) delete process.env[key];
        else process.env[key] = original;
        await rm(dir, { recursive: true, force: true });
      });
      const events = new EventEmitter();
      const ready = once(events, "ready");
      const finish = once(events, "finish");
      const output = Buffer.from("x".repeat(size - 1) + "🌍done");
      const { jobs, tool, ctx, completion } = setup(t, {
        operations: { async exec(_cmd, _cwd, { onData }) {
          onData(output.subarray(0, size));
          events.emit("ready");
          await finish;
          onData(output.subarray(size));
          return { exitCode: 0 };
        } },
      });
      const running = tool.execute("split", { command: "build" }, undefined, undefined, ctx);
      await ready;
      jobs.onInput(() => true);
      const receipt = await running;
      events.emit("finish");
      assert.ok(receipt.details?.jobId && receipt.details.fullOutputPath);
      await completion;
      assert.deepEqual(await readFile(receipt.details.fullOutputPath), output);
      assert.deepEqual(await readdir(dir), [basename(receipt.details.fullOutputPath)]);
    });
  }

  it("keeps the original default deadline and reports a promoted timeout only once", async (t) => {
    const { tool, ctx, jobs, entered, finish, completion, messages } = heldJob(t);
    const running = tool.execute("fg", { command: "build" }, undefined, undefined, ctx);
    await entered;
    jobs.onInput(() => true);
    const result = await running;
    assert.ok(result.details?.jobId);
    t.after(() => rm(result.details!.fullOutputPath!, { force: true }));
    finish();
    await completion;
    assert.equal(messages.length, 1);
    const text = String(messages[0]![0].content);
    assert.match(text, /Default timeout: Command timed out after 0\.03 seconds/);
    assert.equal(text.match(/partial output/g)?.length, 1);
  });

  it("does not promote on a withdrawn steer or after cancellation", async (t) => {
    const { tool, ctx, jobs, entered, finish, messages } = heldJob(t);
    const turn = new AbortController();
    const running = tool.execute("fg", { command: "build" }, turn.signal, undefined, ctx);
    await entered;
    jobs.onInput(() => false);
    await nextTurn();
    jobs.onInput(() => true);
    turn.abort();
    finish();
    await assert.rejects(running, /Command aborted/);
    assert.equal(jobs.list(), "No running background bash jobs.");
    assert.equal(messages.length, 0);
  });

  it("does not mistake a later follow-up for a steer consumed by another extension", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { tool, ctx, jobs, entered, finish, messages } = heldJob(t);
    const running = tool.execute("fg", { command: "build" }, undefined, undefined, ctx);
    await entered;
    let queued = false;
    jobs.onInput(() => queued);
    await nextTurn();
    jobs.onInput(); // Called before Pi enqueues a follow-up.
    queued = true;
    t.mock.timers.tick(1000);
    await nextTurn();
    finish();
    await assert.rejects(running, /Default timeout/);
    assert.equal(messages.length, 0);
  });

  it("hands off all concurrent calls blocking a steer but not subsequent commands", async (t) => {
    const { tool, ctx, jobs, entered, finish, messages } = heldJob(t);
    const run = (name: string) => tool.execute(name, { command: name }, undefined, undefined, ctx);
    const active = [run("one"), run("two")];
    await entered;
    jobs.onInput(() => true);
    const later = run("later");
    const receipts = await Promise.all(active);
    for (const { details } of receipts) {
      assert.ok(details?.jobId && details.fullOutputPath);
      t.after(() => rm(details.fullOutputPath!, { force: true }));
    }
    const stopping = receipts.map((result) => jobs.stop(result.details!.jobId!));
    finish();
    await assert.rejects(later, /Default timeout/);
    assert.deepEqual(await Promise.all(stopping), [true, true]);
    assert.equal(messages.length, 0);
  });

  for (const action of ["withdrawn", "blocked"] as const) {
    it(`discards an early steer when the input is ${action} before Bash runs`, async (t) => {
      const { jobs, tool, ctx, entered, finish, messages } = heldJob(t);
      jobs.beginCall("before");
      let queued = true;
      jobs.onInput(() => queued);
      await nextTurn();
      if (action === "withdrawn") queued = false;
      else {
        jobs.endCall("before");
        jobs.beginCall("before"); // Even reusing the id must not inherit the old steer.
      }
      const running = tool.execute("before", { command: "build" }, undefined, undefined, ctx);
      await entered;
      await nextTurn();
      finish();
      await assert.rejects(running, /Default timeout/);
      assert.equal(messages.length, 0);
    });
  }

  it("waits for foreground cleanup when shutdown races a steer", async (t) => {
    const { tool, ctx, jobs, entered, finish, messages } = heldJob(t);
    const running = tool.execute("fg", { command: "build" }, undefined, undefined, ctx);
    await entered;
    jobs.onInput(() => true);
    let closed = false;
    const shutdown = jobs.shutdown().then(() => { closed = true; });
    await nextTurn();
    const returnedEarly = closed;
    finish();
    await assert.rejects(running, /Command aborted/);
    await shutdown;
    assert.equal(returnedEarly, false);
    assert.equal(messages.length, 0);
  });

  it("does not consult a disposed input context once a command has finished", async (t) => {
    const { tool, ctx, jobs, entered, finish, messages } = heldJob(t);
    const running = tool.execute("fg", { command: "build" }, undefined, undefined, ctx);
    await entered;
    let checks = 0;
    jobs.onInput(() => { checks++; return true; });
    finish();
    await assert.rejects(running, /Default timeout/);
    await nextTurn();
    assert.equal(checks, 0);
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
