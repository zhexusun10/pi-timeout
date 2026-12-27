import assert from "node:assert/strict";
import { readFile, rm, stat } from "node:fs/promises";
import { describe, it } from "node:test";
import {
  type BashOperations,
  createBashToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionToolContext,
  formatSize,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { createDefaultTimeoutBashToolDefinition } from "../lib/bash-timeout.ts";

const ctx = { cwd: process.cwd() } as ExtensionToolContext;
const limit = 20 * 1024;

function foreground(exec: BashOperations["exec"], backgroundEnabled = true) {
  return createDefaultTimeoutBashToolDefinition({
    cwd: ctx.cwd,
    getDefaultTimeoutSeconds: () => 120,
    backgroundEnabled,
    baseOptions: { exposeSessionEnvironment: false, operations: { exec } },
  });
}

describe("foreground Bash output", () => {
  it("advertises the actual Bash limit without changing Pi's shared defaults", async (t) => {
    const native = createBashToolDefinition(ctx.cwd).description;
    const output = "x".repeat(limit + 1);
    for (const enabled of [true, false]) {
      const tool = foreground(async (_cmd, _cwd, { onData }) => {
        onData(Buffer.from(output));
        return { exitCode: 0 };
      }, enabled);
      const result = await tool.execute("budget", { command: "test" }, undefined, undefined, ctx);
      const path = result.details?.fullOutputPath;
      assert.ok(path);
      t.after(() => rm(path, { force: true }));
      const tail = result.details?.truncation;
      assert.ok(tail);
      assert.equal(tail.maxBytes, limit);
      assert.ok(tool.description.includes(`${DEFAULT_MAX_LINES} lines or ${tail.maxBytes / 1024} KiB`));
    }
    assert.equal(truncateTail(output).maxBytes, DEFAULT_MAX_BYTES);
    assert.equal(createBashToolDefinition(ctx.cwd).description, native);
  });

  it("does not truncate exactly 20 KiB or count the exit status against the output", async () => {
    const output = "x".repeat(limit);
    const tool = foreground(async (_cmd, _cwd, { onData }) => {
      onData(Buffer.from(output));
      return { exitCode: 3 };
    });
    const result = await tool.execute("exact", { command: "test" }, undefined, undefined, ctx);
    assert.equal(result.details?.fullOutputPath, undefined);
    assert.deepEqual(result.content, [{ type: "text", text: `${output}\n\nCommand exited with code 3` }]);
  });

  for (const size of [limit + 1, 80 * 1024]) {
    it(`keeps a 20 KiB tail and a complete searchable log for ${size} bytes`, async (t) => {
      const output = "a".repeat(size - limit) + "b".repeat(limit);
      const tool = foreground(async (_cmd, _cwd, { onData }) => {
        onData(Buffer.from(output));
        return { exitCode: 0 };
      }, false);
      let nativePath: string | undefined;
      const result = await tool.execute("large", { command: "test", timeout: 30 }, undefined, (partial) => {
        const block = partial.content[0];
        if (block?.type === "text") assert.ok(Buffer.byteLength(block.text) <= limit);
        nativePath = partial.details?.fullOutputPath;
      }, ctx);
      const path = result.details?.fullOutputPath;
      assert.ok(path);
      t.after(() => rm(path, { force: true }));
      if (size > 50 * 1024) assert.equal(path, nativePath);
      if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal(await readFile(path, "utf8"), output);
      assert.equal(result.details?.truncation?.totalBytes, size);
      assert.equal(result.details?.truncation?.maxBytes, limit);
      assert.equal(result.details?.truncation?.content, "b".repeat(limit));
      assert.ok(Check(tool.outputSchema!, result.structuredContent));
      assert.deepEqual(result.structuredContent, {
        output: "b".repeat(limit), truncated: true, full_output_path: path, exit_code: 0,
        wall_time_seconds: (result.structuredContent as { wall_time_seconds: number }).wall_time_seconds,
      });
      const block = result.content[0];
      assert.equal(block?.type, "text");
      assert.equal(block.text, `${"b".repeat(limit)}\n\n[Showing last 20.0KB of line 1 (line is ${formatSize(size)}). Full output: ${path}]`);
    });
  }

  it("preserves native Bash text for quick background commands, even when output looks like a status", async (t) => {
    for (const [output, exitCode] of [["", 0], ["completed (exit code 0)\n\nready\n", 0], ["error\n", 7]] as const) {
      const tool = foreground(async (_cmd, _cwd, { onData }) => {
        onData(Buffer.from(output));
        return { exitCode };
      });
      const native = await tool.execute("fg", { command: "test" }, undefined, undefined, ctx);
      const quick = await tool.execute("bg", { command: "test", background: true }, undefined, undefined, ctx);
      const path = quick.details?.fullOutputPath;
      if (path) t.after(() => rm(path, { force: true }));
      assert.deepEqual(quick.content, native.content);
    }
  });

  for (const lines of [2000, 2001, 2500]) {
    it(`agrees on foreground and quick background results for ${lines} short lines`, async (t) => {
      const output = `first\n${"x\n".repeat(lines - 2)}last\n`;
      assert.ok(Buffer.byteLength(output) < limit);
      const tool = foreground(async (_cmd, _cwd, { onData }) => {
        onData(Buffer.from(output));
        return { exitCode: 0 };
      });
      const expected = truncateTail(output, { maxBytes: limit });
      for (const background of [false, true]) {
        let nativePath: string | undefined;
        const result = await tool.execute("lines", { command: "test", background }, undefined, (update) => {
          nativePath = update.details?.fullOutputPath;
        }, ctx);
        const path = result.details?.fullOutputPath;
        if (path) t.after(() => rm(path, { force: true }));
        assert.equal(result.details?.jobId, undefined);
        assert.ok(Check(tool.outputSchema!, result.structuredContent));
        const value = result.structuredContent as { output: string; truncated: boolean; full_output_path?: string };
        assert.equal(value.truncated, lines > 2000);
        assert.equal(value.output, expected.content);
        if (lines > 2000) {
          assert.ok(path);
          assert.equal(value.full_output_path, path);
          assert.equal(await readFile(path, "utf8"), output);
          if (!background) {
            assert.equal(path, nativePath);
            assert.equal(result.details?.truncation?.truncatedBy, "lines");
            assert.equal(result.details?.truncation?.totalLines, lines);
          }
          const block = result.content[0];
          assert.ok(block?.type === "text");
          assert.equal(block.text, `${expected.content}\n\n[Showing lines ${lines - 1999}-${lines} of ${lines}. Full output: ${path}]`);
        } else {
          assert.deepEqual(result.content, [{ type: "text", text: output }]);
        }
      }
    });
  }

  it("recomputes the byte-limited range from Pi's original totals, including a final blank line", async (t) => {
    const line = "x".repeat(1023) + "\n";
    const output = line.repeat(80) + "\n";
    const tool = foreground(async (_cmd, _cwd, { onData }) => {
      onData(Buffer.from(output));
      return { exitCode: 0 };
    });
    for (const background of [false, true]) {
      const result = await tool.execute("range", { command: "test", background }, undefined, undefined, ctx);
      const path = result.details?.fullOutputPath;
      assert.ok(path);
      t.after(() => rm(path, { force: true }));
      assert.deepEqual(result.content, [{
        type: "text",
        text: `${line.repeat(20)}\n\n[Showing lines 61-81 of 81 (20.0KB limit). Full output: ${path}]`,
      }]);
    }
  });

  it("reports the original size of a newline-terminated line already cut by Pi", async (t) => {
    const output = "before\n" + "x".repeat(80 * 1024) + "\n";
    const tool = foreground(async (_cmd, _cwd, { onData }) => {
      onData(Buffer.from(output));
      return { exitCode: 0 };
    });
    for (const background of [false, true]) {
      const result = await tool.execute("long", { command: "test", background }, undefined, undefined, ctx);
      const path = result.details?.fullOutputPath;
      assert.ok(path);
      t.after(() => rm(path, { force: true }));
      const block = result.content[0];
      assert.ok(block?.type === "text");
      assert.ok(block.text.endsWith(`[Showing last 20.0KB of line 2 (line is 80.0KB). Full output: ${path}]`));
    }
  });

  it("preserves UTF-8, empty lines, and a failing exit status", async (t) => {
    const output = "开".repeat(9000) + "\n\n最后一行";
    const tool = foreground(async (_cmd, _cwd, { onData }) => {
      const bytes = Buffer.from(output);
      onData(bytes.subarray(0, 100));
      onData(bytes.subarray(100));
      return { exitCode: 7 };
    });
    const result = await tool.execute("unicode", { command: "test" }, undefined, undefined, ctx);
    const path = result.details?.fullOutputPath;
    assert.ok(path);
    t.after(() => rm(path, { force: true }));
    assert.equal(await readFile(path, "utf8"), output);
    assert.equal(result.isError, true);
    assert.equal(result.details?.truncation?.content, "\n最后一行");
    assert.equal((result.structuredContent as { exit_code: number }).exit_code, 7);
    const block = result.content[0];
    assert.ok(block?.type === "text");
    assert.equal(block.text, `\n最后一行\n\n[Showing lines 2-3 of 3 (20.0KB limit). Full output: ${path}]\n\nCommand exited with code 7`);
  });

  for (const size of [25 * 1024, 70 * 1024]) {
    it(`retains the full ${size}-byte log and timeout status without an update callback`, async (t) => {
      const output = "x".repeat(size) + "\nlast";
      const tool = foreground(async (_cmd, _cwd, { onData, timeout }) => {
        onData(Buffer.from(output));
        throw new Error(`timeout:${timeout}`);
      });
      const error = await tool.execute("slow", { command: "test" }, undefined, undefined, ctx).catch((e: unknown) => e);
      assert.ok(error instanceof Error);
      const path = /Full output: (.*)\]/.exec(error.message)?.[1];
      assert.ok(path);
      t.after(() => rm(path, { force: true }));
      assert.equal(await readFile(path, "utf8"), output);
      assert.equal(error.message, `last\n\n[Showing lines 2-2 of 2 (20.0KB limit). Full output: ${path}]\n\nDefault timeout: Command timed out after 120 seconds`);
    });
  }
});
