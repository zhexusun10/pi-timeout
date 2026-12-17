import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { stripVTControlCharacters } from "node:util";
import {
  type AgentToolResult,
  type BashToolDetails,
  DEFAULT_MAX_BYTES,
  type ExtensionAPI,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BASH_MAX_BYTES, bashTail } from "./bash-output.ts";
import { isValidTimeoutSeconds } from "./config.ts";

export const backgroundOutputSchema = Type.Object({
  job_id: Type.String({ description: "Running background job, not a completed command" }),
  full_output_path: Type.String(),
  output: Type.String(),
  truncated: Type.Literal(false),
  exit_code: Type.Null(),
  wall_time_seconds: Type.Number(),
});

const STARTUP_WINDOW_MS = 500;

type Result = AgentToolResult<BashToolDetails | undefined>;
type Data = (data: Buffer) => void;
type Update = (result: Result) => void;
type Run = (signal: AbortSignal, onData: Data) => Promise<Result>;
export type WrapOutput = (next: Data) => { onData: Data; finish?: () => void };
type Input = { command: string; timeout?: number; toolCallId?: string };

interface ForegroundCall {
  steer: ReturnType<typeof gate>;
  queued?: () => boolean;
  controller?: AbortController;
  done?: Promise<unknown>;
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((wake) => { resolve = wake; });
  return { promise, resolve };
}

function stillQueued(check: () => boolean): boolean | undefined {
  try {
    return check();
  } catch {
    // The SDK can dispose the input context without a session_shutdown event.
    return undefined;
  }
}

// Don't leave a partial character in Pi's decoder when switching to the job log.
// Its final U+FFFD could cross the byte limit and create a second, unreported log.
// Keep at most three raw bytes and pass them through unchanged, even on failure.
function alignUtf8(write: Data) {
  let pending: Buffer | undefined;
  return {
    onData(this: unknown, data: Buffer) {
      const chunk = pending ? Buffer.concat([pending, data]) : data;
      let end = chunk.length;
      for (let i = end - 1; i >= Math.max(0, end - 3); i--) {
        const byte = chunk[i]!;
        if ((byte & 0xc0) === 0x80) continue;
        if (byte >= 0xc2 && byte <= 0xf4) {
          const width = byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
          if (end - i < width) end = i;
        }
        break;
      }
      pending = end < chunk.length ? Buffer.from(chunk.subarray(end)) : undefined;
      if (end) write.call(this, pending ? chunk.subarray(0, end) : chunk);
    },
    finish() {
      if (pending) write(pending);
    },
  };
}

function commandLabel(command: string) {
  return JSON.stringify(command.length > 200 ? `${command.slice(0, 200)}…` : command);
}

interface Job {
  id: string;
  command: string;
  fullOutputPath: string;
  cancel: () => void;
  done: Promise<JobResult>;
}

// Read only the end of the original file, even for a server that has logged for hours.
async function readTail(file: FileHandle) {
  const { size } = await file.stat();
  // A few extra bytes let truncateTail discard a partial UTF-8 character at the start.
  const length = Math.min(size, BASH_MAX_BYTES + 4);
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
  const tail = bashTail(buffer.toString("utf8", 0, bytesRead));
  const text = stripVTControlCharacters(tail.content).replace(/[\x00-\x08\x0b-\x1f]/g, "");
  return { output: text, truncated: tail.truncated || size > length };
}

interface JobResult {
  exitCode?: number;
  status: string;
  output: string;
  truncated: boolean;
  isError: boolean;
}

const TRUNCATED = "[Output truncated; showing tail]\n";
const XML_ENTITIES = new Map([["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"]]);

function escapeXml(text: string): string {
  return text.replace(/[&<>]/g, (char) => XML_ENTITIES.get(char)!);
}

function completionMessage(id: string, command: string, path: string, result: JobResult): string {
  const exit = result.exitCode === undefined ? "" : ` exit_code="${result.exitCode}"`;
  const open = `<background-result id="${id}"${exit}>\n`;
  const close = "\n</background-result>";
  const header = open + escapeXml(`Command: ${command}\nFull output: ${path}\n`);
  const prefix = header + escapeXml(result.status) + "\n\n";
  const budget = BASH_MAX_BYTES - Buffer.byteLength(prefix + close);
  // A custom operation's exception can itself exceed the entire message budget.
  if (budget < Buffer.byteLength(TRUNCATED)) {
    const note = "[Job details truncated]" + close;
    return (Buffer.byteLength(header + note) <= BASH_MAX_BYTES ? header : open) + note;
  }

  const output = result.output || "(no output)";
  const escaped = escapeXml(output);
  let excess = Buffer.byteLength(escaped) - budget;
  if (!result.truncated && excess <= 0) return prefix + escaped + close;

  // Remove whole source code points at their escaped cost. Slicing the encoded
  // string by byte count alone could split a UTF-8 character or an XML entity.
  excess += Buffer.byteLength(TRUNCATED);
  let offset = 0;
  for (const char of output) {
    if (excess <= 0) break;
    const encoded = XML_ENTITIES.get(char) ?? char;
    excess -= Buffer.byteLength(encoded);
    offset += encoded.length;
  }
  return prefix + TRUNCATED + escaped.slice(offset) + close;
}

async function outcome(run: () => Promise<Result>) {
  try {
    const result = await run();
    const value = result.structuredContent;
    const code = value && typeof value === "object" && "exit_code" in value ? value.exit_code : undefined;
    const exitCode = typeof code === "number" ? code : undefined;
    const isError = result.isError === true || (exitCode !== undefined && exitCode !== 0);
    let status = isError ? "failed" : "completed";
    if (exitCode !== undefined) status += ` (exit code ${exitCode})`;
    return { exitCode, isError, status };
  } catch (error) {
    return { isError: true, status: `failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function readNativeLog(path: string, completion: Promise<Result>): Promise<JobResult> {
  const status = await outcome(() => completion);
  const log = await open(path, "r");
  try {
    return { ...status, ...await readTail(log) };
  } finally {
    await log.close();
  }
}

function captureError(error: unknown): JobResult {
  return { status: `Could not capture command output: ${String(error)}`, output: "", truncated: false, isError: true };
}

async function runToLog(file: FileHandle, controller: AbortController, run: Run): Promise<JobResult> {
  const stream = file.createWriteStream({ autoClose: false });
  let writeError: Error | undefined;
  const flushed = finished(stream).catch((error: Error) => {
    writeError = error;
    controller.abort();
  });
  try {
    const result = await outcome(() => run(controller.signal, function onData(this: unknown, data) {
      if (!stream.writable || stream.write(data)) return;
      // Pi attaches onData directly to both child pipes. Pause the pipe that filled the
      // write queue until the file catches up. Custom operations may have no stream.
      if (this instanceof Readable) {
        this.pause();
        stream.once("drain", () => this.resume());
      }
    }));
    stream.end();
    await flushed;
    if (writeError) throw writeError;
    return { ...result, ...await readTail(file) };
  } finally {
    stream.destroy();
  }
}

/** One registry per extension session, shared across /timeout tool re-registrations. */
export class BackgroundJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly foreground = new Map<string | symbol, ForegroundCall>();
  private pendingSteer?: (lastCheck?: boolean) => void;
  private readonly stopping = new Set<Promise<JobResult>>();
  private readonly pi?: Pick<ExtensionAPI, "sendMessage">;
  private closed = false;

  constructor(pi?: Pick<ExtensionAPI, "sendMessage">) {
    this.pi = pi;
  }

  // Pi announces the call before validation and permission hooks. Reserve its
  // identity now without starting a process or bypassing those hooks.
  beginCall(id: string): void {
    if (!this.closed) this.foreground.set(id, { steer: gate() });
  }

  endCall(id: string): void {
    this.foreground.delete(id); // Also runs for blocked calls that never reached execute.
  }

  private attach(id: string | symbol, controller: AbortController, done: Promise<unknown>) {
    const call = this.foreground.get(id) ?? { steer: gate() };
    call.controller = controller;
    call.done = done;
    this.foreground.set(id, call);
    // A steer can be withdrawn while the tool waits for permission.
    if (call.queued && stillQueued(call.queued)) call.steer.resolve();
    call.queued = undefined;
    return call.steer;
  }

  /** Called before Pi queues input. Only a user steer supplies a queue check. */
  onInput(queued?: () => boolean): void {
    // Finish checking the previous steer before a follow-up or extension message can satisfy it.
    this.pendingSteer?.(true);
    if (!queued || this.closed || !this.foreground.size) return;
    const waiting = [...this.foreground];
    let retryMs = 4;
    const check = (lastCheck = false) => {
      if (this.pendingSteer !== check) return;
      this.pendingSteer = undefined;
      const active = waiting.filter(([id, call]) => this.foreground.get(id) === call && !call.controller?.signal.aborted);
      if (!active.length) return;
      const accepted = stillQueued(queued);
      if (accepted === undefined) return;
      if (accepted) {
        for (const [, call] of active) {
          if (call.controller) call.steer.resolve();
          else call.queued = queued;
        }
        return;
      }
      // Pi has no post-enqueue extension event. Later async input hooks can outlast
      // setImmediate. Recheck only for this input and only while its calls still block.
      if (lastCheck) return;
      this.pendingSteer = check;
      setTimeout(check, retryMs).unref();
      retryMs = Math.min(250, retryMs * 2);
    };
    this.pendingSteer = check;
    setImmediate(check);
  }

  async runUntilSteered(
    input: Input & { useDefault: boolean }, signal: AbortSignal | undefined,
    run: (signal: AbortSignal, wrap: WrapOutput, update: Update) => Promise<Result>,
    onUpdate: Update,
  ): Promise<Result> {
    if (this.closed || signal?.aborted) throw new Error("Command aborted");
    const started = performance.now();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const listener = signal && addAbortListener(signal, cancel);
    // Keep references to the raw prefix only until Pi spills to disk. No extra files for
    // ordinary foreground calls, and no decoding a character split across the handoff.
    const prefix: Buffer[] = [];
    let bytes = 0;
    let nativePath: string | undefined;
    let write: Data | undefined;
    let detached = false;
    const wrap: WrapOutput = (next) => alignUtf8(function (this: unknown, data) {
      if (write) return write.call(this, data);
      if (!nativePath && data.length) {
        bytes += data.length;
        if (bytes <= DEFAULT_MAX_BYTES) prefix.push(data);
      }
      next(data);
    });
    // Pi may already be writing a log before the next preview announces its path.
    const hasNativeLog = () => nativePath !== undefined || bytes > DEFAULT_MAX_BYTES ||
      truncateTail(new TextDecoder().decode(Buffer.concat(prefix))).truncated;
    const callId = input.toolCallId ?? Symbol();
    const nativeLog = gate();
    const released = gate();
    const steer = this.attach(callId, controller, released.promise);
    try {
      let settled = false;
      const running = run(controller.signal, wrap, (update) => {
        if (detached) return;
        if (!nativePath && update.details?.fullOutputPath) {
          nativePath = update.details.fullOutputPath;
          prefix.length = 0;
          nativeLog.resolve();
        }
        onUpdate(update);
      }).finally(() => { settled = true; });
      const result = await Promise.race([running, steer.promise]);
      if (result) return result;

      const active = () => !settled && !controller.signal.aborted;
      if (!active()) return await running;
      const id = randomBytes(8).toString("hex");
      const path = join(tmpdir(), `pi-bash-${id}.log`);
      let file: FileHandle | undefined;
      if (!hasNativeLog()) {
        try {
          file = await open(path, "wx+", 0o600);
        } catch {
          // Never abandon a live foreground process if a private log can't be created.
          return await running;
        }
        // Exit, abort, or Pi spilling its own log can race the open.
        if (!active() || hasNativeLog()) {
          await file.close();
          await unlink(path);
          file = undefined;
        }
      }
      // A large burst can precede Pi's throttled update announcing its log.
      if (active() && !file && !nativePath) await Promise.race([running, nativeLog.promise]);
      if (!active()) return await running;
      detached = true;
      // Pi includes earlier output in timeout exceptions; the log already contains it.
      const completion = running.catch((error) => {
        if (error instanceof Error) {
          const status = /(?:^|\n\n)(Command timed out after [^\n]+)$/.exec(error.message);
          if (status) throw new Error((input.useDefault ? "Default timeout: " : "") + status[1]);
        }
        throw error;
      });
      const fullOutputPath = nativePath ?? path;
      const done = file
        ? runToLog(file, controller, (_signal, onData) => {
            for (const chunk of prefix) onData(chunk);
            prefix.length = 0;
            write = onData;
            return completion;
          }).finally(() => file.close())
        : readNativeLog(fullOutputPath, completion);
      const job = { id, command: commandLabel(input.command), fullOutputPath, cancel, done: done.catch(captureError) };
      this.jobs.set(id, job);
      return this.receipt(job, input.timeout, started, true);
    } finally {
      this.foreground.delete(callId);
      listener?.[Symbol.dispose]();
      released.resolve();
    }
  }

  async start(
    input: Input, signal: AbortSignal | undefined, run: Run,
  ): Promise<AgentToolResult<BashToolDetails & { jobId?: string }>> {
    if (input.timeout !== undefined && !isValidTimeoutSeconds(input.timeout)) {
      throw new Error("Invalid timeout: expected a positive number of seconds within Pi's timeout limit");
    }
    if (this.closed || signal?.aborted) throw new Error("Command aborted");
    // Match Pi's output-files helper, but create the log before returning even for quiet commands.
    const id = randomBytes(8).toString("hex");
    const fullOutputPath = join(tmpdir(), `pi-bash-${id}.log`);
    const file = await open(fullOutputPath, "wx+", 0o600);
    if (this.closed || signal?.aborted) {
      await file.close();
      await unlink(fullOutputPath);
      throw new Error("Command aborted");
    }

    const controller = new AbortController();
    const started = performance.now();
    const callId = input.toolCallId ?? Symbol();
    const cancel = () => {
      controller.abort();
      startup.resolve();
    };
    let cancelledByCaller = false;
    const listener = signal && addAbortListener(signal, () => {
      cancelledByCaller = true;
      cancel();
    });
    const command = commandLabel(input.command);
    // Register before invoking custom operations, which can synchronously stop the session.
    const done = Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) throw new Error("Command aborted");
        return runToLog(file, controller, run);
      })
      .finally(async () => {
        await file.close();
        // A cancelled launch never handed the caller a receipt or a log path.
        if (cancelledByCaller) await unlink(fullOutputPath);
      })
      .catch(captureError);
    const job = { id, command, fullOutputPath, cancel, done };
    this.jobs.set(id, job);

    // Commit to one delivery path without another await. Cancellation wins until
    // the turn listener is removed, even if the timer fired in the same turn.
    // A user steer can also end the brief startup wait of an explicitly backgrounded job.
    const startup = this.attach(callId, controller, done);
    const timer = setTimeout(startup.resolve, STARTUP_WINDOW_MS);
    const inline = await Promise.race([done, startup.promise]);
    this.foreground.delete(callId);
    clearTimeout(timer);
    listener?.[Symbol.dispose]();
    if (cancelledByCaller) {
      // Reject immediately, but let shutdown() wait for process and log cleanup.
      void done.then(() => this.jobs.delete(id));
      throw new Error("Command aborted");
    }
    if (!this.jobs.has(id)) throw new Error("Command aborted");
    const wallTime = Math.round((performance.now() - started) / 100) / 10;
    if (inline) {
      this.jobs.delete(id);
      const output = inline.output || "(no output)";
      const text = `${inline.status}\n\n` + (inline.truncated ? `${TRUNCATED}${output}\nFull output: ${fullOutputPath}` : output);
      return {
        content: [{ type: "text" as const, text }],
        details: { fullOutputPath },
        isError: inline.isError,
        structuredContent: inline.exitCode === undefined ? undefined : {
          output: inline.output, truncated: inline.truncated, full_output_path: fullOutputPath,
          exit_code: inline.exitCode, wall_time_seconds: wallTime,
        },
      };
    }

    return this.receipt(job, input.timeout, started, false);
  }

  private receipt(job: Job, timeout: number | undefined, started: number, steered: boolean) {
    const { id, command, fullOutputPath, done } = job;
    const wallTime = Math.round((performance.now() - started) / 100) / 10;
    // Steer at the next tool-batch boundary instead of waiting for the whole
    // agent loop to stop. triggerTurn also wakes an idle session.
    void done
      .then((result) => {
        if (!this.jobs.delete(id)) return;
        this.pi?.sendMessage(
          {
            customType: "bash-background-result",
            content: completionMessage(id, command, fullOutputPath, result),
            display: false,
            details: { jobId: id, fullOutputPath },
          },
          { triggerTurn: true, deliverAs: "steer" },
        );
      })
      .catch((error: unknown) => {
        // A disposed Pi runtime can reject delivery after the tool call has already returned.
        console.warn(`Could not deliver background bash result ${id}: ${String(error)}`);
      });

    const output = [
      `Started background bash job ${id}${timeout === undefined ? "" : ` (timeout ${timeout}s)`}.`,
      ...(steered ? ["The command moved to the background because a new user message arrived."] : []),
      `Full output: ${fullOutputPath}`,
      "Do not poll, sleep, repeatedly read the log, or start another copy while waiting. " +
        "Continue independent work or end your turn. You will be resumed automatically with the output when the command exits.",
    ].join("\n");
    return {
      content: [{ type: "text" as const, text: output }],
      details: { jobId: id, fullOutputPath },
      structuredContent: {
        job_id: id,
        full_output_path: fullOutputPath,
        output,
        truncated: false,
        exit_code: null,
        wall_time_seconds: wallTime,
      },
    };
  }

  list(): string {
    if (!this.jobs.size) return "No running background bash jobs.";
    const rows = Array.from(this.jobs.values(), (job) => `${job.id}: ${job.command}\n${job.fullOutputPath}`);
    return `${rows.join("\n")}\nStop a job with /bg stop <id>.`;
  }

  async stop(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    // Don't wake the agent for an intentional stop or after switching sessions.
    this.jobs.delete(id);
    this.stopping.add(job.done);
    job.cancel();
    await job.done;
    this.stopping.delete(job.done);
    return true;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.pendingSteer = undefined;
    const waiting = [...this.foreground.values()];
    this.foreground.clear();
    for (const { controller } of waiting) controller?.abort();
    // /bg stop removes a job from the visible list before cleanup finishes.
    await Promise.all([
      ...waiting.map(({ done }) => done),
      ...this.stopping,
      ...Array.from(this.jobs.keys(), (id) => this.stop(id)),
    ]);
  }
}
