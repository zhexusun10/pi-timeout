import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import {
  type AgentToolResult,
  type BashToolDetails,
  type ExtensionAPI,
  DEFAULT_MAX_LINES,
  formatSize,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BASH_MAX_BYTES, bashTail, previewFooter } from "./bash-output.ts";
import { abortedText, BACKGROUND_NOTICE, BACKGROUND_STATE, filterOutput, type BackgroundState } from "./background-context.ts";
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

type Run = (signal: AbortSignal, onData: (data: Buffer) => void) => Promise<AgentToolResult<BashToolDetails | undefined>>;

interface Job {
  id: string;
  toolCallId?: string;
  command: string;
  fullOutputPath: string;
  cancel: () => void;
  done: Promise<JobResult>;
}

// A launch can be cancelled before the log has drained. Keep a bounded copy of
// the actual pipe bytes, not a path (or a view into a potentially huge chunk).
class OutputTail {
  private readonly bytes = Buffer.alloc(BASH_MAX_BYTES + 4); // allow for a split UTF-8 character
  private size = 0;

  append(data: Buffer) {
    const capacity = this.bytes.length;
    const start = Math.max(0, data.length - capacity);
    const copied = data.copy(this.bytes, (this.size + start) % capacity, start);
    if (start + copied < data.length) data.copy(this.bytes, 0, start + copied);
    this.size += data.length;
  }

  snapshot() {
    const offset = this.size % this.bytes.length;
    const bytes = this.size <= this.bytes.length
      ? this.bytes.subarray(0, this.size)
      : Buffer.concat([this.bytes.subarray(offset), this.bytes.subarray(0, offset)]);
    const tail = bashTail(bytes.toString("utf8"));
    const content = filterOutput(tail.content);
    return { ...tail, content, totalBytes: this.size, outputBytes: Buffer.byteLength(content) };
  }
}

interface JobResult {
  aborted?: boolean;
  exitCode?: number;
  status: string;
  tail: TruncationResult;
  lineSize?: string;
  isError: boolean;
}

const XML_ENTITIES = new Map([["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"]]);

function escapeXml(text: string): string {
  return text.replace(/[&<>]/g, (char) => XML_ENTITIES.get(char)!);
}

// XML expansion can force another cut even when the raw log fit in 20 KiB.
// Prefer complete lines. If only blank lines would remain, keep part of the long line too.
function fitEscapedTail(result: JobResult, location: string, budget: number): string | undefined {
  const { tail } = result;
  const lines = tail.content.split("\n", tail.outputLines);
  const visible = { ...tail, truncatedBy: "bytes" as const, lastLinePartial: false };
  let footer = "";
  let used = 0;
  let onlyBlank = true;
  for (let i = lines.length - 1; i >= 0; --i) {
    const line = lines[i]!;
    const encoded = escapeXml(line);
    const partial = i === 0 && tail.lastLinePartial;
    visible.outputLines = lines.length - i;
    const next = previewFooter(visible, location);
    const bytes = used + Buffer.byteLength(encoded) + (footer ? 1 : 0);
    if (partial || bytes + Buffer.byteLength(next) > budget) {
      if (onlyBlank && (!footer || line.trim())) {
        const size = partial ? result.lineSize : formatSize(Buffer.byteLength(line));
        const clipped = fitPartialLine(lines.slice(i).join("\n"), visible, location, size, budget);
        if (clipped) return clipped;
      }
      return footer ? escapeXml(lines.slice(i + 1).join("\n")) + footer : undefined;
    }
    onlyBlank &&= !line.trim();
    used = bytes;
    footer = next;
  }
  return footer ? escapeXml(lines.join("\n")) + footer : undefined;
}

function fitPartialLine(raw: string, tail: TruncationResult, location: string, size: string | undefined, budget: number) {
  const visible = { ...tail, lastLinePartial: true, outputBytes: Buffer.byteLength(raw) };
  // Only the displayed byte count changes width as we trim. Count the unescaped
  // bytes for the label, but charge each whole code point at its escaped cost.
  const space = budget - Buffer.byteLength(previewFooter(visible, location, size)) + formatSize(visible.outputBytes).length;
  let bytes = Buffer.byteLength(escapeXml(raw));
  let offset = 0;
  for (const char of raw) {
    if (bytes <= space && bytes + formatSize(visible.outputBytes).length <= space) break;
    if (char === "\n") return; // The caller can still show the complete blank lines.
    bytes -= Buffer.byteLength(XML_ENTITIES.get(char) ?? char);
    visible.outputBytes -= Buffer.byteLength(char);
    offset += char.length;
  }
  if (offset === raw.length) return;
  return escapeXml(raw.slice(offset)) + previewFooter(visible, location, size);
}

function completionMessage(id: string, command: string, path: string, result: JobResult): string {
  const exit = result.exitCode === undefined ? "" : ` exit_code="${result.exitCode}"`;
  const open = `<background-result id="${id}"${exit}>\n`;
  const close = "\n</background-result>";
  const commandLine = open + escapeXml(`Command: ${command}\n`);
  const location = escapeXml(`Full output: ${path}`);
  const header = commandLine + location + "\n";
  const status = escapeXml(result.status) + "\n\n";
  const { tail } = result;
  const output = escapeXml(tail.content || "(no output)");
  if (!tail.truncated && Buffer.byteLength(header + status + output + close) <= BASH_MAX_BYTES) {
    return header + status + output + close;
  }

  // A truncated result carries the path once, in the same footer as foreground Bash.
  const prefix = commandLine + status;
  const budget = BASH_MAX_BYTES - Buffer.byteLength(prefix + close);
  const footer = previewFooter(tail, location, result.lineSize);
  if (tail.truncated && Buffer.byteLength(output + footer) <= budget) return prefix + output + footer + close;
  const clipped = fitEscapedTail(result, location, budget);
  if (clipped) return prefix + clipped + close;

  // A custom operation's exception can itself exceed the entire message budget.
  const note = "[Job details truncated]" + close;
  return (Buffer.byteLength(header + note) <= BASH_MAX_BYTES ? header : open) + note;
}

async function runToLog(file: FileHandle, controller: AbortController, run: Run, output: OutputTail): Promise<JobResult> {
  const stream = file.createWriteStream({ autoClose: false });
  // Count LF boundaries across chunks. Keep only the line sizes a partial preview
  // could reference, including an overlong line followed by blank lines.
  const lineSizes = new Float64Array(DEFAULT_MAX_LINES);
  let lines = 0;
  let pending = 0;
  let writeError: Error | undefined;
  const flushed = finished(stream).catch((error: Error) => {
    writeError = error;
    controller.abort();
  });
  let status: string;
  let exitCode: number | undefined;
  let isError = true;
  let aborted = false;
  try {
    const result = await run(controller.signal, function onData(this: unknown, data) {
      if (!stream.writable) return;
      output.append(data);
      let start = 0;
      for (let lf = data.indexOf(10); lf !== -1; lf = data.indexOf(10, start)) {
        lineSizes[lines++ % DEFAULT_MAX_LINES] = pending + lf - start;
        pending = 0;
        start = lf + 1;
      }
      pending += data.length - start;
      if (stream.write(data)) return;
      // Pi attaches onData directly to both child pipes. Pause the pipe that filled the
      // write queue until the file catches up. Custom operations may have no stream.
      if (this instanceof Readable) {
        this.pause();
        stream.once("drain", () => this.resume());
      }
    });
    const value = result.structuredContent;
    const code = value && typeof value === "object" && "exit_code" in value ? value.exit_code : undefined;
    if (typeof code === "number") exitCode = code;
    isError = result.isError === true || (exitCode !== undefined && exitCode !== 0);
    status = isError ? "failed" : "completed";
    if (exitCode !== undefined) status += ` (exit code ${exitCode})`;
  } catch (error) {
    aborted = error instanceof Error && error.message === "Command aborted";
    status = `failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    // A stop while flushing must not turn an already finished command into an abort.
    aborted ||= controller.signal.aborted;
    stream.end();
    await flushed;
  }
  try {
    if (writeError) throw writeError;
    if (pending) lineSizes[lines++ % DEFAULT_MAX_LINES] = pending;
    const tail = { ...output.snapshot(), totalLines: lines };
    const lineSize = tail.lastLinePartial ? formatSize(lineSizes[(lines - tail.outputLines) % DEFAULT_MAX_LINES]!) : undefined;
    return { aborted, exitCode, isError, tail, lineSize, status };
  } finally {
    stream.destroy();
  }
}

type BackgroundAPI = Pick<ExtensionAPI, "sendMessage"> & Partial<Pick<ExtensionAPI, "appendEntry">>;

/** One registry per extension session, shared across /timeout tool re-registrations. */
export class BackgroundJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly stopping = new Map<string, Job>();
  private readonly pi?: BackgroundAPI;
  private closed = false;

  constructor(pi?: BackgroundAPI) {
    this.pi = pi;
  }

  isActive(id: string, toolCallId: string) {
    return (this.jobs.get(id) ?? this.stopping.get(id))?.toolCallId === toolCallId;
  }

  private record(job: Job, state: BackgroundState) {
    if (!job.toolCallId) return;
    try {
      this.pi?.appendEntry?.(BACKGROUND_STATE, { jobId: job.id, toolCallId: job.toolCallId, ...state });
    } catch (error) {
      // Persistence must not prevent delivery to a still-active runtime.
      console.warn(`Could not save background bash result ${job.id}: ${String(error)}`);
    }
  }

  async start(
    input: { command: string; timeout?: number; toolCallId?: string }, signal: AbortSignal | undefined, run: Run,
  ): Promise<AgentToolResult<BashToolDetails & { jobId?: string }>> {
    if (this.closed || signal?.aborted) throw new Error("Operation aborted");
    if (input.timeout !== undefined && !isValidTimeoutSeconds(input.timeout)) {
      throw new Error("Invalid timeout: expected a positive number of seconds within Pi's timeout limit");
    }
    // Match Pi's output-files helper, but create the log before returning even for quiet commands.
    const id = randomBytes(8).toString("hex");
    const fullOutputPath = join(tmpdir(), `pi-bash-${id}.log`);
    const file = await open(fullOutputPath, "wx+", 0o600);
    if (this.closed || signal?.aborted) {
      await file.close();
      await unlink(fullOutputPath);
      throw new Error("Operation aborted");
    }

    const controller = new AbortController();
    const preview = new OutputTail();
    let executing = false;
    let handedOff = false;
    const started = performance.now();
    let timer: NodeJS.Timeout | undefined;
    let endWait: () => void;
    const windowElapsed = new Promise<void>((resolve) => {
      endWait = resolve;
      timer = setTimeout(resolve, STARTUP_WINDOW_MS);
    });
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      controller.abort();
      endWait();
    };
    const listener = signal && addAbortListener(signal, cancel);
    const command = JSON.stringify(input.command.length > 200 ? `${input.command.slice(0, 200)}…` : input.command);
    // Register before invoking custom operations, which can synchronously stop the session.
    const done = Promise.resolve()
      .then(async () => {
        try {
          if (cancelled) throw new Error("Operation aborted");
          executing = true;
          const result = await runToLog(file, controller, run, preview);
          if (result.aborted) cancelled = true;
          return result;
        } finally {
          await file.close();
          // A cancelled launch never handed the caller a receipt or a log path.
          if (cancelled && !handedOff) await unlink(fullOutputPath);
        }
      })
      .catch((error: unknown): JobResult => ({
        status: `Could not capture command output: ${String(error)}`,
        aborted: cancelled, tail: preview.snapshot(), isError: true,
      }));
    const job = { id, toolCallId: input.toolCallId, command, fullOutputPath, cancel, done };
    this.jobs.set(id, job);

    // Commit to one delivery path without another await. Cancellation wins until
    // the turn listener is removed, even if the timer fired in the same turn.
    const inline = await Promise.race([done, windowElapsed]);
    clearTimeout(timer);
    listener?.[Symbol.dispose]();
    if (cancelled) {
      // Reject immediately, but let shutdown() wait for process and log cleanup.
      void done.then(() => this.jobs.delete(id));
      throw new Error(executing ? abortedText(preview.snapshot().content, "Command aborted") : "Operation aborted");
    }
    const wallTime = Math.round((performance.now() - started) / 100) / 10;
    if (inline) {
      this.jobs.delete(id);
      const { tail } = inline;
      const footer = tail.truncated ? previewFooter(tail, `Full output: ${fullOutputPath}`, inline.lineSize) : "";
      const text = `${inline.status}\n\n${tail.content || "(no output)"}${footer}`;
      return {
        content: [{ type: "text" as const, text }],
        details: { fullOutputPath },
        isError: inline.isError,
        structuredContent: inline.exitCode === undefined ? undefined : {
          output: tail.content, truncated: tail.truncated, full_output_path: fullOutputPath,
          exit_code: inline.exitCode, wall_time_seconds: wallTime,
        },
      };
    }

    handedOff = true;
    // Only this continuation commits a final result. stop() takes away the
    // right to notify, but still waits for this job's normal cleanup.
    void done
      .then((result) => {
        const notify = this.jobs.delete(id);
        if (result.aborted) {
          this.record(job, { kind: "aborted", output: result.tail.content });
          return;
        }
        const content = completionMessage(id, command, fullOutputPath, result);
        // sendMessage can queue a notification that never reaches the session.
        this.record(job, { kind: "completed", content, isError: result.isError });
        if (!notify) return;
        this.pi?.sendMessage(
          {
            customType: BACKGROUND_NOTICE,
            content,
            display: false,
            details: { jobId: id, toolCallId: job.toolCallId, fullOutputPath },
          },
          { triggerTurn: true, deliverAs: "steer" },
        );
      })
      .catch((error: unknown) => {
        // A disposed Pi runtime can reject delivery after the tool call has already returned.
        console.warn(`Could not deliver background bash result ${id}: ${String(error)}`);
      });

    // A crash may leave only the launch and this filtered snapshot on disk.
    const partial = preview.snapshot().content;
    if (partial) this.record(job, { kind: "preview", output: partial });
    const output = [
      `Started background bash job ${id}${input.timeout === undefined ? "" : ` (timeout ${input.timeout}s)`}.`,
      `Full output: ${fullOutputPath}`,
      "Continue independent work or end your turn. You will be resumed automatically with the output when the command finishes.",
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
    this.stopping.set(id, job);
    job.cancel();
    await job.done;
    this.stopping.delete(id);
    return true;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    // /bg stop removes a job from the visible list before cleanup finishes.
    await Promise.all([
      ...Array.from(this.stopping.values(), (job) => job.done),
      ...Array.from(this.jobs.keys(), (id) => this.stop(id)),
    ]);
  }
}
