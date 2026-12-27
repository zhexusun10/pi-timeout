import { addAbortListener } from "node:events";
import { createWriteStream, type WriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { Readable } from "node:stream";
import {
  type AgentToolResult,
  type BashToolDetails,
  type ExtensionAPI,
  DEFAULT_MAX_LINES,
  formatSize,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  abortedText, BASH_MAX_BYTES, bashErrorSuffix, bashLogPath, bashResultParts, bashTail,
  cleanTerminalText, clippedPreview, clippedResult, previewFooter,
} from "./bash-output.ts";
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

type BashResult = AgentToolResult<BashToolDetails | undefined>;
type Run = (
  signal: AbortSignal, onData: (data: Buffer) => void, inlineBytes: () => Buffer | undefined,
) => Promise<BashResult>;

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

  bytesView() {
    const offset = this.size % this.bytes.length;
    return this.size <= this.bytes.length
      ? this.bytes.subarray(0, this.size)
      : Buffer.concat([this.bytes.subarray(offset), this.bytes.subarray(0, offset)]);
  }

  snapshot() {
    const tail = bashTail(this.bytesView().toString("utf8"));
    return { ...tail, totalBytes: this.size };
  }
}

interface JobResult {
  native?: BashResult;
  failure?: unknown;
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
  const open = `<background-result id="${id}">\n`;
  const close = "\n</background-result>";

  const { tail, lineSize } = result;
  // Reserve space for Pi's error suffix so truncation never drops a failure.
  const error = cleanTerminalText(result.error ?? "") || (result.isError && !result.exitCode ? "failed" : undefined);
  const body = bashResultParts(tail.content, result.exitCode, error);
  const output = escapeXml(body.text);
  const suffix = escapeXml(body.suffix) + close;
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

// Hold the startup bytes in the existing tail. Spill once, on byte overflow or
// handoff, and copy the prefix before the circular buffer can overwrite it.
class JobOutput {
  readonly tail = new OutputTail();
  readonly path = bashLogPath();
  private stream?: WriteStream;
  private opened?: Promise<void>;
  private closed?: Promise<void>;
  private created = false;
  private failure?: Error;
  private background?: AbortController;

  inlineBytes() {
    if (this.background) return;
    // A spilled command only feeds its bounded preview to Pi, never a second log.
    return this.stream ? Buffer.from(this.tail.snapshot().content) : this.tail.bytesView();
  }

  handoff(controller: AbortController) {
    this.background = controller;
    this.startLog();
  }

  private startLog() {
    if (this.stream) return;
    const stream = createWriteStream(this.path, { flags: "wx", mode: 0o600 });
    this.stream = stream;
    this.opened = new Promise<void>((resolve) => {
      stream.once("open", () => { this.created = true; resolve(); });
      stream.once("error", (error) => {
        this.failure = error;
        // An inline command can report full_output_error, but an active job needs its log.
        this.background?.abort();
        resolve();
      });
    });
    this.closed = new Promise<void>((resolve) => stream.once("close", resolve));
    if (this.tail.byteLength) stream.write(Buffer.from(this.tail.bytesView()));
  }

  async ready() {
    await this.opened;
    if (this.failure) throw this.failure;
  }

  append(data: Buffer, source: unknown) {
    if (!this.stream && this.tail.byteLength + data.length > BASH_MAX_BYTES) this.startLog();
    this.tail.append(data);
    const stream = this.stream;
    if (!stream?.writable || stream.write(data)) return;
    if (source instanceof Readable) {
      source.pause();
      const resume = () => {
        stream.off("drain", resume);
        stream.off("close", resume);
        source.resume();
      };
      stream.once("drain", resume);
      stream.once("close", resume);
    }
  }

  async finish(discard: () => boolean) {
    if (!this.stream) return;
    this.stream.end();
    await this.closed;
    if (discard() || this.failure) await this.discard();
    if (this.failure && this.background) throw this.failure;
  }

  async inlineResult(result: JobResult): Promise<BashResult> {
    if (!this.stream) {
      if (!result.native) throw result.failure;
      return result.native;
    }
    const clipped = clippedPreview(result.tail, this.failure ? undefined : this.path, result.lineSize, this.failure?.message);
    if (result.native) return clippedResult(result.native, clipped);
    const suffix = bashErrorSuffix(result.failure, result.tail.content);
    if (suffix !== undefined) throw new Error(clipped.text + suffix, { cause: result.failure });
    await this.discard();
    throw result.failure;
  }

  private async discard() {
    if (!this.created) return;
    this.created = false;
    await unlink(this.path);
  }
}

async function captureRun(
  output: JobOutput, controller: AbortController, run: Run, inlineBytes: () => Buffer | undefined,
): Promise<JobResult> {
  // Count LF boundaries across chunks. Keep only the line sizes a partial preview
  // could reference, including an overlong line followed by blank lines.
  const lineSizes = new Float64Array(DEFAULT_MAX_LINES);
  let lines = 0;
  let pending = 0;
  let native: BashResult | undefined;
  let failure: unknown;
  let exitCode: number | undefined;
  let isError = true;
  let aborted = false;
  try {
    native = await run(controller.signal, function onData(this: unknown, data) {
      let start = 0;
      for (let lf = data.indexOf(10); lf !== -1; lf = data.indexOf(10, start)) {
        lineSizes[lines++ % DEFAULT_MAX_LINES] = pending + lf - start;
        pending = 0;
        start = lf + 1;
      }
      pending += data.length - start;
      output.append(data, this);
    }, inlineBytes);
    const value = native.structuredContent;
    const code = value && typeof value === "object" && "exit_code" in value ? value.exit_code : undefined;
    if (typeof code === "number") exitCode = code;
    isError = native.isError === true || (exitCode !== undefined && exitCode !== 0);
  } catch (error) {
    failure = error;
    aborted = error instanceof Error && error.message === "Command aborted";
  }
  // A stop while flushing must not turn an already finished command into an abort.
  aborted ||= controller.signal.aborted;
  if (pending) lineSizes[lines++ % DEFAULT_MAX_LINES] = pending;
  const tail = { ...output.tail.snapshot(), totalLines: lines };
  const lineSize = tail.lastLinePartial ? formatSize(lineSizes[(lines - tail.outputLines) % DEFAULT_MAX_LINES]!) : undefined;
  const error = native ? undefined : failure instanceof Error ? failure.message : String(failure);
  return { aborted, exitCode, isError, tail, lineSize, error, native, failure };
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
      const output = cleanTerminalText(preview.snapshot().content);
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
  ): Promise<AgentToolResult<(BashToolDetails & { jobId?: string }) | undefined>> {
    if (this.closed || signal?.aborted) throw new Error("Operation aborted");
    if (input.timeout !== undefined && !isValidTimeoutSeconds(input.timeout)) {
      throw new Error("Invalid timeout: expected a positive number of seconds within Pi's timeout limit");
    }
    const id = this.ids.reserve();
    const capture = new JobOutput();
    const { path: fullOutputPath, tail: preview } = capture;
    const controller = new AbortController();
    let executing = false;
    let handedOff = false;
    const started = performance.now();
    let timer: NodeJS.Timeout | undefined;
    let endWait: () => void;
    const windowElapsed = new Promise<void>((resolve) => {
      endWait = resolve;
      timer = setTimeout(() => {
        capture.handoff(controller);
        resolve();
      }, STARTUP_WINDOW_MS);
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
          const result = await captureRun(capture, controller, run, () => {
            if (cancelled) return;
            // Commit before Pi formats the result. Its log flush must not
            // trigger another delivery. Spilled output already has one log.
            clearTimeout(timer);
            return capture.inlineBytes();
          });
          if (result.aborted) cancelled = true;
          return result;
        } finally {
          await capture.finish(() => cancelled && !handedOff);
        }
      })
      .catch((error: unknown): JobResult => ({
        error: `Could not capture command output: ${String(error)}`, failure: error,
        aborted: cancelled, tail: preview.snapshot(), isError: true,
      }));
    const job: Job = { id, toolCallId: input.toolCallId, command, fullOutputPath, cancel, done };
    this.jobs.set(id, job);

    // Keep the turn listener until the log is open. Never issue a receipt for a missing file.
    const inline = await Promise.race([done, windowElapsed]);
    clearTimeout(timer);
    if (!inline && !cancelled) {
      try {
        await capture.ready();
      } catch (error) {
        listener?.[Symbol.dispose]();
        cancel();
        void done.then(() => this.discardLaunch(id));
        throw error;
      }
    }
    listener?.[Symbol.dispose]();
    if (cancelled) {
      // Reject immediately, but let shutdown() wait for process and log cleanup.
      void done.then(() => this.discardLaunch(id));
      throw new Error(executing ? abortedText(preview.snapshot().content, "Command aborted") : "Operation aborted");
    }
    const wallTime = Math.round((performance.now() - started) / 100) / 10;
    if (inline) {
      this.discardLaunch(id);
      return capture.inlineResult(inline);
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
      // Only asynchronous messages and recovery state need terminal cleanup.
      const contentTail = cleanTerminalText(result.tail.content);
      if (result.aborted) {
        this.record(job, { kind: "aborted", output: contentTail });
        return result;
      }
      const content = completionMessage(id, fullOutputPath, {
        ...result, tail: { ...result.tail, content: contentTail, outputBytes: Buffer.byteLength(contentTail) },
      });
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
