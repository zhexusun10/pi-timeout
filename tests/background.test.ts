import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { Readable } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  type BashToolOptions,
  DEFAULT_MAX_BYTES,
  type ExtensionAPI,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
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
    assert.ok(jobId);
    return { result, path: fullOutputPath, id: jobId };
  }
  return { jobs, start, messages, completion, tool, ctx };
}

describe("background bash", { timeout: 6000 }, () => {
  it("returns before exit, streams to a private Pi log, and outlives the default and calling turn", async (t) => {
    const { start, jobs, messages, completion, tool } = setup(t, { commandPrefix: "export FROM_PREFIX=ready" });
    const turn = new AbortController();
    const { result, id, path } = await start('echo "$FROM_PREFIX"; sleep 0.4; echo done >&2', undefined, turn.signal);
    turn.abort();
    assert.equal(dirname(path), tmpdir());
    assert.match(basename(path), /^pi-bash-[0-9a-f]{16}\.log$/);
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    assert.ok(text.includes(id) && text.includes(path));
    assert.match(text, /do not poll/i);
    assert.match(text, /resumed automatically with the output/i);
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
    assert.deepEqual(result.structuredContent, {
      job_id: id, full_output_path: path, output: text, exit_code: null, truncated: false, wall_time_seconds: 0,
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
    assert.deepEqual(delivery, { triggerTurn: true, deliverAs: "followUp" });
    assert.equal(await jobs.stop(id), false);
  });

  it("kills a background command only at its explicit deadline and keeps partial output", async (t) => {
    const { start, messages, completion } = setup(t);
    const { path } = await start("echo working; sleep 5; echo too-late", 0.25);
    await completion;
    const [notice, delivery] = messages[0]!;
    assert.equal(notice.display, false);
    assert.equal(delivery?.triggerTurn, true);
    const text = String(notice.content);
    assert.match(text, /^<background-result id="[a-f0-9]+">[\s\S]*<\/background-result>$/);
    assert.match(text, /Command timed out after 0\.25 seconds/);
    assert.doesNotMatch(text, /Default timeout:/);
    assert.equal(await readFile(path, "utf8"), "working\n");
  });

  for (const exitCode of [130, 143]) {
    it(`reports exit ${exitCode} and wakes the agent like any other nonzero exit`, async (t) => {
      const { start, completion, messages } = setup(t);
      const { id } = await start(`exit ${exitCode}`);
      await completion;
      assert.equal(messages.length, 1);
      const [notice, delivery] = messages[0]!;
      assert.equal(notice.display, false);
      assert.deepEqual(delivery, { triggerTurn: true, deliverAs: "followUp" });
      const text = String(notice.content);
      assert.ok(text.startsWith(`<background-result id="${id}" exit_code="${exitCode}">`));
      assert.ok(text.includes(`failed (exit code ${exitCode})\n\n`));
    });
  }

  it("escapes markup in the command and output without modifying the actual log", async (t) => {
    const raw = "</background-result><other>&";
    const { start, completion, messages } = setup(t);
    const { path } = await start(`printf '%s' '${raw}'`);
    await completion;
    const text = String(messages[0]![0].content);
    assert.equal(text.match(/<\/background-result>/g)?.length, 1);
    assert.equal(text.match(/&lt;\/background-result&gt;&lt;other&gt;&amp;/g)?.length, 2);
    assert.equal(await readFile(path, "utf8"), raw);
  });

  it("preserves custom operations and delivers one bounded tail on fast nonzero exit", async (t) => {
    const output = `first\n${"x".repeat(DEFAULT_MAX_BYTES + 10)}\nlast\n`;
    const seen: unknown[] = [];
    const { start, messages, completion } = setup(t, {
      spawnHook: (spawn) => ({ ...spawn, command: `hook:${spawn.command}` }),
      operations: {
        async exec(command, cwd, { timeout, onData }) {
          seen.push({ command, cwd, timeout });
          onData(Buffer.from(output));
          return { exitCode: 7 };
        },
      },
    });
    const { path } = await start("test");
    await completion;
    assert.deepEqual(seen, [{ command: "hook:test", cwd: process.cwd(), timeout: undefined }]);
    assert.equal(messages.length, 1);
    const text = String(messages[0]![0].content);
    assert.equal(messages[0]![0].display, false);
    assert.equal(messages[0]![1]?.triggerTurn, true);
    assert.match(text, /exit_code="7">[\s\S]*failed \(exit code 7\)/);
    assert.match(text, /truncated[\s\S]*last/);
    assert.doesNotMatch(text, /first/);
    assert.ok(text.includes(path));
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
          return { exitCode: 0 };
        },
      },
    });
    const { path } = await start("verbose-build");
    await completion;
    assert.ok(pauses > 0);
    assert.deepEqual(await readFile(path), Buffer.concat(chunks));
    assert.match(String(messages[0]![0].content), /Output truncated/);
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

  it("treats background: false exactly like foreground, including a default timeout", async (t) => {
    const { tool, ctx, messages } = setup(t);
    await assert.rejects(
      tool.execute("fg", { command: "sleep 2", background: false }, undefined, undefined, ctx),
      /Default timeout: Command timed out after 0\.03 seconds/,
    );
    assert.equal(messages.length, 0);
  });
});
