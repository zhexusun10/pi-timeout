import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type BashOperations, createBashToolDefinition, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DEFAULT_BASH_TIMEOUT_SECONDS } from "../lib/config.ts";
import {
  createBashTimeoutSchema,
  createDefaultTimeoutBashToolDefinition,
  formatTimeoutFieldDescription,
  prefixDefaultTimeoutMessage,
} from "../lib/bash-timeout.ts";

const dummyCtx = { cwd: process.cwd() } as ExtensionToolContext;

describe("bash timeout schema and message formatting", () => {
  it("formats the timeout field description for default, custom, and disabled timeouts", () => {
    const defaultDescription = "Timeout in seconds (optional, default 120s for foreground commands, no default for background commands).";
    assert.equal(formatTimeoutFieldDescription(DEFAULT_BASH_TIMEOUT_SECONDS), defaultDescription);
    assert.equal(
      formatTimeoutFieldDescription(45),
      "Timeout in seconds (optional, default 45s for foreground commands, no default for background commands).",
    );
    const native = createBashToolDefinition(dummyCtx.cwd).parameters.properties.timeout as { description?: string };
    assert.equal(formatTimeoutFieldDescription(null), native.description);

    const schema = createBashTimeoutSchema(DEFAULT_BASH_TIMEOUT_SECONDS);
    assert.equal((schema.properties.command as { description?: string }).description, "Shell command to execute");
    assert.equal((schema.properties.timeout as { description?: string }).description, defaultDescription);
    assert.ok("background" in schema.properties);
    assert.equal(
      (schema.properties.background as { description?: string }).description,
      "Run the command in the background and return immediately (useful for dev servers and long-running builds). " +
        "You do not need to use '&' at the end of the command when using this parameter. " +
        "You will be notified when it completes. DO NOT poll for completion.",
    );
  });

  it("reuses Pi's timeout field verbatim when disabled and never mutates the native schema", () => {
    const native = createBashToolDefinition(dummyCtx.cwd).parameters;
    const timeout = Type.With(native.properties.timeout, { description: "Timeout in seconds (optional)", minimum: 1 });
    const parameters = Type.Object({ ...native.properties, timeout });
    const enabled = createBashTimeoutSchema(120, parameters);
    assert.deepEqual(enabled.required, ["command"]);
    assert.deepEqual(enabled.properties.timeout, { ...timeout, description: formatTimeoutFieldDescription(120) });
    const disabled = createBashTimeoutSchema(null, parameters);
    assert.equal(disabled.properties.timeout, timeout);
    assert.ok("background" in disabled.properties && "background" in enabled.properties);
    assert.deepEqual(disabled.properties.background, enabled.properties.background);
    assert.equal(timeout.description, "Timeout in seconds (optional)");
    assert.deepEqual(disabled.required, ["command"]);
  });

  it("prefixes default timeout status cleanly without affecting non-timeout messages", () => {
    assert.equal(
      prefixDefaultTimeoutMessage("Command timed out after 180 seconds"),
      "Default timeout: Command timed out after 180 seconds",
    );
    assert.equal(
      prefixDefaultTimeoutMessage("partial output\n\nCommand timed out after 180 seconds"),
      "partial output\n\nDefault timeout: Command timed out after 180 seconds",
    );
    assert.equal(
      prefixDefaultTimeoutMessage(
        "Command timed out after 180 seconds. The shell exited with code 0 after 1.2 seconds, but background processes it started kept writing output until the timeout.",
      ),
      "Default timeout: Command timed out after 180 seconds. The shell exited with code 0 after 1.2 seconds, but background processes it started kept writing output until the timeout.",
    );
    assert.equal(
      prefixDefaultTimeoutMessage("Default timeout: Command timed out after 180 seconds"),
      "Default timeout: Command timed out after 180 seconds",
    );
    assert.equal(prefixDefaultTimeoutMessage("Command aborted"), "Command aborted");
    assert.equal(
      prefixDefaultTimeoutMessage("Command timed out after 180 seconds\n\nCommand aborted"),
      "Command timed out after 180 seconds\n\nCommand aborted",
    );
  });
});

describe("bash tool execution with default timeout", () => {
  it("applies default timeout when agent omits timeout and prefixes timeout return with Default timeout:", async () => {
    let seenTimeout: number | undefined;
    const ops: BashOperations = {
      exec: async (_command, _cwd, { onData, timeout }) => {
        seenTimeout = timeout;
        onData(Buffer.from("still working..."));
        throw new Error(`timeout:${timeout}`);
      },
    };

    const tool = createDefaultTimeoutBashToolDefinition({
      cwd: process.cwd(),
      getDefaultTimeoutSeconds: () => DEFAULT_BASH_TIMEOUT_SECONDS,
      baseOptions: { operations: ops, exposeSessionEnvironment: false },
    });

    await assert.rejects(
      () => tool.execute("call-1", { command: "sleep 300" }, undefined, undefined, dummyCtx),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "still working...\n\nDefault timeout: Command timed out after 120 seconds");
        return true;
      },
    );
    assert.equal(seenTimeout, 120);
  });

  it("does NOT prefix Default timeout when agent explicitly specifies timeout", async () => {
    const seenTimeouts: Array<number | undefined> = [];
    const ops: BashOperations = {
      exec: async (_command, _cwd, { timeout }) => {
        seenTimeouts.push(timeout);
        throw new Error(`timeout:${timeout}`);
      },
    };

    const tool = createDefaultTimeoutBashToolDefinition({
      cwd: process.cwd(),
      getDefaultTimeoutSeconds: () => DEFAULT_BASH_TIMEOUT_SECONDS,
      baseOptions: { operations: ops, exposeSessionEnvironment: false },
    });

    await assert.rejects(
      () => tool.execute("call-2", { command: "sleep 300", timeout: 15 }, undefined, undefined, dummyCtx),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "Command timed out after 15 seconds");
        return true;
      },
    );

    // An explicit timeout equal to the default is still an explicit choice.
    await assert.rejects(
      () => tool.execute("call-3", { command: "sleep 300", timeout: 120 }, undefined, undefined, dummyCtx),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "Command timed out after 120 seconds");
        return true;
      },
    );

    assert.deepEqual(seenTimeouts, [15, 120]);
  });

  it("keeps only the timeout override in a foreground-only session and rejects background calls", async () => {
    const timeouts: Array<number | undefined> = [];
    const options = {
      cwd: dummyCtx.cwd,
      getDefaultTimeoutSeconds: () => 45,
      backgroundEnabled: false,
      baseOptions: {
        exposeSessionEnvironment: false,
        operations: {
          exec: async (_command, _cwd, { timeout }) => {
            timeouts.push(timeout);
            throw new Error(`timeout:${timeout}`);
          },
        } satisfies BashOperations,
      },
    };
    const tool = createDefaultTimeoutBashToolDefinition(options);
    const native = createBashToolDefinition(dummyCtx.cwd, options.baseOptions);
    assert.equal(tool.description, native.description);
    assert.deepEqual(tool.outputSchema, native.outputSchema);
    assert.deepEqual(tool.promptGuidelines, native.promptGuidelines);
    assert.deepEqual(Object.keys(tool.parameters.properties), ["command", "timeout"]);
    assert.doesNotMatch(JSON.stringify(tool.parameters), /background/i);
    await assert.rejects(
      tool.execute("disabled", { command: "dev", background: true }, undefined, undefined, dummyCtx),
      /background bash jobs are disabled/i,
    );
    await assert.rejects(
      tool.execute("default", { command: "build" }, undefined, undefined, dummyCtx),
      /Default timeout: Command timed out after 45 seconds/,
    );
    await assert.rejects(
      tool.execute("explicit", { command: "build", timeout: 15 }, undefined, undefined, dummyCtx),
      (err: unknown) => err instanceof Error && err.message === "Command timed out after 15 seconds",
    );
    assert.deepEqual(timeouts, [45, 15]);
  });

  it("passes undefined timeout when default timeout is disabled", async () => {
    let seenTimeout: number | undefined = 999;
    const ops: BashOperations = {
      exec: async (_command, _cwd, { onData, timeout }) => {
        seenTimeout = timeout;
        onData(Buffer.from("done\n"));
        return { exitCode: 0 };
      },
    };

    const tool = createDefaultTimeoutBashToolDefinition({
      cwd: process.cwd(),
      getDefaultTimeoutSeconds: () => null,
      baseOptions: { operations: ops, exposeSessionEnvironment: false },
    });

    const result = await tool.execute("call-4", { command: "echo done" }, undefined, undefined, dummyCtx);
    assert.equal(seenTimeout, undefined);
    assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", "done\n");
  });

  it("preserves abort and non-zero exit behavior unchanged", async () => {
    const abortOps: BashOperations = {
      exec: async () => {
        throw new Error("aborted");
      },
    };
    const abortTool = createDefaultTimeoutBashToolDefinition({
      cwd: process.cwd(),
      getDefaultTimeoutSeconds: () => 180,
      baseOptions: { operations: abortOps, exposeSessionEnvironment: false },
    });
    await assert.rejects(
      () => abortTool.execute("call-5", { command: "sleep 10" }, undefined, undefined, dummyCtx),
      (err: unknown) => err instanceof Error && err.message === "Command aborted",
    );

    const exitOps: BashOperations = {
      exec: async (_command, _cwd, { onData }) => {
        onData(Buffer.from("Command timed out after 180 seconds"));
        return { exitCode: 2 };
      },
    };
    const exitTool = createDefaultTimeoutBashToolDefinition({
      cwd: process.cwd(),
      getDefaultTimeoutSeconds: () => 180,
      baseOptions: { operations: exitOps, exposeSessionEnvironment: false },
    });
    const result = await exitTool.execute("call-6", { command: "false" }, undefined, undefined, dummyCtx);
    assert.equal(result.isError, true);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    assert.equal(text, "Command timed out after 180 seconds\n\nCommand exited with code 2");
  });

  it("enforces a real local shell default timeout and distinguishes explicit timeout", async () => {
    const tool = createDefaultTimeoutBashToolDefinition({
      cwd: process.cwd(),
      getDefaultTimeoutSeconds: () => 0.3,
      baseOptions: { exposeSessionEnvironment: false },
    });

    const okResult = await tool.execute("real-ok", { command: "echo hello-pi-timeout" }, undefined, undefined, dummyCtx);
    const okText = okResult.content[0]?.type === "text" ? okResult.content[0].text : "";
    assert.match(okText, /hello-pi-timeout/);

    await assert.rejects(
      () => tool.execute("real-default-timeout", { command: "sleep 5" }, undefined, undefined, dummyCtx),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Default timeout: Command timed out after 0\.3 seconds/);
        return true;
      },
    );

    await assert.rejects(
      () => tool.execute("real-explicit-timeout", { command: "sleep 5", timeout: 0.3 }, undefined, undefined, dummyCtx),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^Command timed out after 0\.3 seconds/);
        assert.doesNotMatch(err.message, /Default timeout:/);
        return true;
      },
    );
  });
});
