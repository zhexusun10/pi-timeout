import { randomBytes } from "node:crypto";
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
import { isValidTimeoutSeconds } from "./config.ts";

export const backgroundOutputSchema = Type.Object({
  job_id: Type.String({ description: "Running background job, not a completed command" }),
  full_output_path: Type.String(),
  output: Type.String(),
  truncated: Type.Literal(false),
  exit_code: Type.Null(),
  wall_time_seconds: Type.Number(),
});

type Run = (signal: AbortSignal, onData: (data: Buffer) => void) => Promise<AgentToolResult<BashToolDetails | undefined>>;

interface Job {
  id: string;
  command: string;
  fullOutputPath: string;
  controller: AbortController;
  done: Promise<void>;
}

// Read only the end of the original file, even for a server that has logged for hours.
async function readTail(file: FileHandle): Promise<string> {
  const { size } = await file.stat();
  // A few extra bytes let truncateTail discard a partial UTF-8 character at the start.
  const length = Math.min(size, DEFAULT_MAX_BYTES + 4);
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
  const tail = truncateTail(buffer.toString("utf8", 0, bytesRead));
  const text = stripVTControlCharacters(tail.content).replace(/[\x00-\x08\x0b-\x1f]/g, "");
  return `${tail.truncated || size > length ? "[Output truncated; showing tail]\n" : ""}${text || "(no output)"}`;
}

interface JobResult {
  exitCode?: number;
  text: string;
}

function completionMessage(id: string, command: string, path: string, result: JobResult): string {
  const exit = result.exitCode === undefined ? "" : ` exit_code="${result.exitCode}"`;
  // Keep arbitrary command text and output inside the notification, even if they contain its closing tag.
  const body = `Command: ${command}\nFull output: ${path}\n${result.text}`
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<background-result id="${id}"${exit}>\n${body}\n</background-result>`;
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
    status = result.isError ? "failed" : "completed";
    if (exitCode !== undefined) status += ` (exit code ${exitCode})`;
  } catch (error) {
    status = `failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    stream.end();
    await flushed;
  }
  try {
    if (writeError) throw writeError;
    return { exitCode, text: `${status}\n\n${await readTail(file)}` };
  } finally {
    stream.destroy();
  }
}

/** One registry per extension session, shared across /timeout tool re-registrations. */
export class BackgroundJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly pi?: Pick<ExtensionAPI, "sendMessage">;
  private closed = false;

  constructor(pi?: Pick<ExtensionAPI, "sendMessage">) {
    this.pi = pi;
  }

  async start(input: { command: string; timeout?: number }, signal: AbortSignal | undefined, run: Run) {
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

    // The tool call ends now. Only this session (not the original turn's signal) owns the job.
    const controller = new AbortController();
    const command = JSON.stringify(input.command.length > 200 ? `${input.command.slice(0, 200)}…` : input.command);
    const done = runToLog(file, controller, run)
      .finally(() => file.close())
      .catch((error: unknown): JobResult => ({
        text: `Could not capture command output: ${String(error)}`,
      }))
      .then((result) => {
        if (!this.jobs.delete(id)) return;
        this.pi?.sendMessage(
          {
            customType: "bash-background-result",
            content: completionMessage(id, command, fullOutputPath, result),
            display: false,
            details: { jobId: id, fullOutputPath },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      })
      .catch((error: unknown) => {
        // A disposed Pi runtime can reject delivery after the tool call has already returned.
        console.warn(`Could not deliver background bash result ${id}: ${String(error)}`);
      });
    this.jobs.set(id, { id, command, fullOutputPath, controller, done });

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
        wall_time_seconds: 0,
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
    job.controller.abort();
    await job.done;
    return true;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all(Array.from(this.jobs.keys(), (id) => this.stop(id)));
  }
}
