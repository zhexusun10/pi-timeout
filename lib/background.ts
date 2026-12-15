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
  type ExtensionAPI,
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

type Run = (signal: AbortSignal, onData: (data: Buffer) => void) => Promise<AgentToolResult<BashToolDetails | undefined>>;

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

async function runToLog(file: FileHandle, controller: AbortController, run: Run): Promise<JobResult> {
  const stream = file.createWriteStream({ autoClose: false });
  let writeError: Error | undefined;
  const flushed = finished(stream).catch((error: Error) => {
    writeError = error;
    controller.abort();
  });
  let status: string;
  let exitCode: number | undefined;
  let isError = true;
  try {
    const result = await run(controller.signal, function onData(this: unknown, data) {
      if (!stream.writable || stream.write(data)) return;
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
    status = `failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    stream.end();
    await flushed;
  }
  try {
    if (writeError) throw writeError;
    const { output, truncated } = await readTail(file);
    return { exitCode, isError, output, truncated, status };
  } finally {
    stream.destroy();
  }
}

/** One registry per extension session, shared across /timeout tool re-registrations. */
export class BackgroundJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly stopping = new Set<Promise<JobResult>>();
  private readonly pi?: Pick<ExtensionAPI, "sendMessage">;
  private closed = false;

  constructor(pi?: Pick<ExtensionAPI, "sendMessage">) {
    this.pi = pi;
  }

  async start(
    input: { command: string; timeout?: number }, signal: AbortSignal | undefined, run: Run,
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
    let timer: NodeJS.Timeout | undefined;
    let endWait: () => void;
    const windowElapsed = new Promise<void>((resolve) => {
      endWait = resolve;
      timer = setTimeout(resolve, STARTUP_WINDOW_MS);
    });
    const cancel = () => {
      controller.abort();
      endWait();
    };
    let cancelledByCaller = false;
    const listener = signal && addAbortListener(signal, () => {
      cancelledByCaller = true;
      cancel();
    });
    const command = JSON.stringify(input.command.length > 200 ? `${input.command.slice(0, 200)}…` : input.command);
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
      .catch((error: unknown): JobResult => ({
        status: `Could not capture command output: ${String(error)}`,
        output: "", truncated: false, isError: true,
      }));
    this.jobs.set(id, { id, command, fullOutputPath, cancel, done });

    // Commit to one delivery path without another await. Cancellation wins until
    // the turn listener is removed, even if the timer fired in the same turn.
    const inline = await Promise.race([done, windowElapsed]);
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
      `Started background bash job ${id}${input.timeout === undefined ? "" : ` (timeout ${input.timeout}s)`}.`,
      `Full output: ${fullOutputPath}`,
      "Do not poll, sleep, repeatedly read the log, or start another copy while waiting. " +
        "For a server, verify readiness before claiming it is ready. " +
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
    // /bg stop removes a job from the visible list before cleanup finishes.
    await Promise.all([...this.stopping, ...Array.from(this.jobs.keys(), (id) => this.stop(id))]);
  }
}
