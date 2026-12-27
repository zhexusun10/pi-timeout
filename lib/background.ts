import { addAbortListener } from "node:events";
import { open, unlink, type FileHandle } from "node:fs/promises";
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
import { abortedText, BASH_MAX_BYTES, bashLogPath, bashResultText, bashTail, cleanTerminalText, previewFooter } from "./bash-output.ts";
import { BACKGROUND_NOTICE, BACKGROUND_STATE, readReceipt, type BackgroundState } from "./background-context.ts";
import { BackgroundJobIds, JOB_ID_PATTERN } from "./background-id.ts";
import { isValidTimeoutSeconds } from "./config.ts";

export const backgroundOutputSchema = Type.Object({
  job_id: Type.String({ pattern: JOB_ID_PATTERN, description: "Running background job, not a completed command" }),
  full_output_path: Type.String(),
  output: Type.String(),
  truncated: Type.Literal(false),
  exit_code: Type.Null(),
  wall_time_seconds: Type.Number(),
});

const STARTUP_WINDOW_MS = 500;
const RECEIPT_TIMEOUT_MS = 5000;

type Run = (signal: AbortSignal, onData: (data: Buffer) => void) => Promise<AgentToolResult<BashToolDetails | undefined>>;

interface Job {
  id: string;
  toolCallId?: string;
  command: string;
  fullOutputPath: string;
  cancel: () => void;
  done: Promise<JobResult>;
  launch?: { receipt: string; decide: (accepted: boolean) => void };
}

// A launch can be cancelled before the log has drained. Keep a bounded copy of
// the actual pipe bytes, not a path (or a view into a potentially huge chunk).
class OutputTail {
  private readonly bytes = Buffer.alloc(BASH_MAX_BYTES + 4); // allow for a split UTF-8 character
  private size = 0;

  get byteLength() {
    return this.size;
  }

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
    const content = cleanTerminalText(tail.content);
    return { ...tail, content, totalBytes: this.size, outputBytes: Buffer.byteLength(content) };
  }
}

interface JobResult {
  aborted?: boolean;
  exitCode?: number;
  error?: string;
  tail: TruncationResult;
  lineSize?: string;
  isError: boolean;
}

const XML_ENTITIES = new Map([["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"]]);

function escapeXml(text: string): string {
  return text.replace(/[&<>]/g, (char) => XML_ENTITIES.get(char)!);
}

type Footer = (visible: TruncationResult, lineSize?: string) => string;

// XML expansion can force another cut even when the raw log fit in 20 KiB.
// Prefer complete lines. If only blank lines would remain, keep part of the long line too.
function fitEscapedTail(tail: TruncationResult, lineSize: string | undefined, formatFooter: Footer, budget: number) {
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
    const next = formatFooter(visible);
    const bytes = used + Buffer.byteLength(encoded) + (footer ? 1 : 0);
    if (partial || bytes + Buffer.byteLength(next) > budget) {
      if (onlyBlank && (!footer || line.trim())) {
        const size = partial ? lineSize : formatSize(Buffer.byteLength(line));
        const clipped = fitPartialLine(lines.slice(i).join("\n"), visible, formatFooter, size, budget);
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

function fitPartialLine(raw: string, tail: TruncationResult, formatFooter: Footer, size: string | undefined, budget: number) {
  const visible = { ...tail, lastLinePartial: true, outputBytes: Buffer.byteLength(raw) };
  // Count unescaped bytes for the label, but charge the actual XML and footer.
  let bytes = Buffer.byteLength(escapeXml(raw));
  let offset = 0;
  for (const char of raw) {
    if (bytes <= budget && bytes + Buffer.byteLength(formatFooter(visible, size)) <= budget) break;
    if (char === "\n") return; // The caller can still show the complete blank lines.
    bytes -= Buffer.byteLength(XML_ENTITIES.get(char) ?? char);
    visible.outputBytes -= Buffer.byteLength(char);
    offset += char.length;
  }
  if (offset === raw.length) return;
  return escapeXml(raw.slice(offset)) + formatFooter(visible, size);
}

function completionMessage(id: string, path: string, result: JobResult) {
  const exit = result.exitCode === undefined ? "" : ` exit_code="${result.exitCode}"`;
  const open = `<background-result id="${id}"${exit}>\n`;
  const close = "\n</background-result>";

  const { tail, lineSize } = result;
  const status = cleanTerminalText(result.error ?? "") || (result.isError && !result.exitCode ? "failed" : undefined);
  const output = escapeXml(tail.content || (status ? "" : "(no output)"));
  const suffix = status ? (output ? "\n\n" : "") + escapeXml(status) + close : close;
  const budget = BASH_MAX_BYTES - Buffer.byteLength(open + suffix);
  if (!tail.truncated && Buffer.byteLength(output) <= budget) return open + output + suffix;

  const location = escapeXml(`Full output: ${path}`);
  const formatFooter: Footer = (visible, size) => previewFooter(visible, location, size);
  const footer = formatFooter(tail, lineSize);
  if (tail.truncated && Buffer.byteLength(output + footer) <= budget) return open + output + footer + suffix;
  const clipped = fitEscapedTail(tail, lineSize, formatFooter, budget);
  if (clipped) return open + clipped + suffix;

  // A custom operation's exception can itself exceed the entire message budget.
  const header = open + location + "\n";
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
  let error: string | undefined;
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
  } catch (err) {
    aborted = err instanceof Error && err.message === "Command aborted";
    error = err instanceof Error ? err.message : String(err);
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
    return { aborted, exitCode, isError, tail, lineSize, error };
  } finally {
    stream.destroy();
  }
}

// Save only changed, bounded snapshots. No nested tool calls or extra shell processes.
function watchOutput(preview: OutputTail, save: (output: string) => void) {
  let remaining = 128 * 1024;
  let delay = 5000;
  let previous = "";
  let bytes = 0;
  let timer: NodeJS.Timeout | undefined;

  function checkpoint() {
    if (bytes !== preview.byteLength) {
      bytes = preview.byteLength;
      const output = preview.snapshot().content;
      if (output && output !== previous) {
        const cost = Buffer.byteLength(JSON.stringify(output)) + 256;
        if (cost > remaining) return;
        remaining -= cost;
        previous = output;
        save(output);
      }
    }
    timer = setTimeout(checkpoint, delay).unref();
    delay = Math.min(delay * 2, 60_000);
  }

  checkpoint();
  return () => clearTimeout(timer);
}

type BackgroundAPI = Pick<ExtensionAPI, "sendMessage"> & Partial<Pick<ExtensionAPI, "appendEntry" | "on">>;

/** One registry per extension session, shared across /timeout tool re-registrations. */
export class BackgroundJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly stopping = new Map<string, Job>();
  private readonly pi?: BackgroundAPI;
  private readonly ids: BackgroundJobIds;
  private closed = false;

  constructor(pi?: BackgroundAPI, ids = new BackgroundJobIds()) {
    this.pi = pi;
    this.ids = ids;
    // Only the real launch goes through Pi. Do not publish a job whose receipt was suppressed.
    pi?.on?.("tool_execution_end", (event) => {
      if (event.toolName === "bash") this.observeLaunch(event.toolCallId, event.result, event.isError);
    });
  }

  private discardLaunch(id: string) {
    this.jobs.delete(id);
    this.ids.releaseUnpublished(id);
  }

  // Pi drops structuredContent when another extension replaces only content.
  // A redacted launch must not be undone by our later context projection.
  observeLaunch(callId: string, result: AgentToolResult<unknown>, isError: boolean) {
    for (const job of this.jobs.values()) {
      if (job.toolCallId !== callId || !job.launch) continue;
      const receipt = isError ? undefined : readReceipt(callId, result);
      const value = result.structuredContent;
      const intact = value !== null && typeof value === "object" && "job_id" in value && value.job_id === job.id;
      job.launch.decide(receipt?.id === job.id && (intact || receipt.text === job.launch.receipt));
    }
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
    const fullOutputPath = bashLogPath();
    const file = await open(fullOutputPath, "wx+", 0o600);
    let id: string;
    try {
      if (this.closed || signal?.aborted) throw new Error("Operation aborted");
      id = this.ids.reserve();
    } catch (error) {
      await file.close();
      await unlink(fullOutputPath);
      throw error;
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
        error: `Could not capture command output: ${String(error)}`,
        aborted: cancelled, tail: preview.snapshot(), isError: true,
      }));
    const job: Job = { id, toolCallId: input.toolCallId, command, fullOutputPath, cancel, done };
    this.jobs.set(id, job);

    // Commit to one delivery path without another await. Cancellation wins until
    // the turn listener is removed, even if the timer fired in the same turn.
    const inline = await Promise.race([done, windowElapsed]);
    clearTimeout(timer);
    listener?.[Symbol.dispose]();
    if (cancelled) {
      // Reject immediately, but let shutdown() wait for process and log cleanup.
      void done.then(() => this.discardLaunch(id));
      throw new Error(executing ? abortedText(preview.snapshot().content, "Command aborted") : "Operation aborted");
    }
    const wallTime = Math.round((performance.now() - started) / 100) / 10;
    if (inline) {
      this.discardLaunch(id);
      const { tail } = inline;
      const footer = tail.truncated ? previewFooter(tail, `Full output: ${fullOutputPath}`, inline.lineSize) : "";
      const text = bashResultText(tail.content + footer, inline.exitCode, inline.error);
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
    this.ids.remember(id);
    const output = [
      `Started background bash job ${id}${input.timeout === undefined ? "" : ` (timeout ${input.timeout}s)`}.`,
      `Full output: ${fullOutputPath}`,
      "Continue independent work or end your turn. You will be resumed automatically with the output when the command finishes.",
    ].join("\n");
    this.track(job, preview, output);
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

  private track(job: Job, preview: OutputTail, receipt: string) {
    const { id, fullOutputPath } = job;
    let stopCheckpoints: (() => void) | undefined;
    const launched = new Promise<boolean>((resolve) => {
      const decide = (accepted: boolean) => {
        job.launch = undefined;
        if (!accepted) this.record(job, { kind: "withheld" });
        else if (job.toolCallId && this.pi?.appendEntry) {
          stopCheckpoints = watchOutput(preview, (output) => this.record(job, { kind: "preview", output }));
        }
        resolve(accepted);
      };
      if (this.pi?.on && job.toolCallId) job.launch = { receipt, decide };
      else decide(true);
    });

    job.done = job.done.then(async (result) => {
      // The process may finish before Pi delivers the original tool_execution_end.
      const expiry = job.launch && setTimeout(() => job.launch?.decide(false), RECEIPT_TIMEOUT_MS).unref();
      const accepted = await launched;
      clearTimeout(expiry);
      stopCheckpoints?.();
      const notify = this.jobs.delete(id);
      if (!accepted) return result;
      if (result.aborted) {
        this.record(job, { kind: "aborted", output: result.tail.content });
        return result;
      }
      const content = completionMessage(id, fullOutputPath, result);
      this.record(job, { kind: "completed", content, isError: result.isError });
      if (notify) {
        try {
          this.pi?.sendMessage(
            { customType: BACKGROUND_NOTICE, content, display: false, details: { jobId: id, toolCallId: job.toolCallId, fullOutputPath } },
            { triggerTurn: true, deliverAs: "steer" },
          );
        } catch {
          console.warn(`Could not deliver background bash result ${id}.`);
        }
      }
      return result;
    });
  }

  list(): string {
    if (!this.jobs.size) return "No running background bash jobs.";
    const rows = Array.from(this.jobs.values(), (job) => {
      // /bg can expose a handle even before the startup window ends.
      this.ids.remember(job.id);
      return `${job.id}: ${job.command}\n${job.fullOutputPath}`;
    });
    return `${rows.join("\n")}\nStop a job with /bg stop <id>.`;
  }

  async stop(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    // Don't wake the agent for an intentional stop or after switching sessions.
    this.jobs.delete(id);
    this.stopping.set(id, job);
    // A shutdown can prevent tool_execution_end from ever arriving.
    job.launch?.decide(false);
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
