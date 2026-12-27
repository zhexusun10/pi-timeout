import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  type AgentToolResult,
  type BashToolDetails,
  formatSize,
  truncateTail,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";

export const BASH_MAX_BYTES = 20 * 1024;

export function bashLogPath() {
  return join(tmpdir(), `pi-bash-${randomBytes(8).toString("hex")}.log`);
}

export function cleanTerminalText(text: string) {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f]/g, "");
}

export function abortedText(output: string, status = "Background command aborted") {
  const suffix = "\n\n" + status;
  const tail = truncateTail(output, { maxBytes: BASH_MAX_BYTES - Buffer.byteLength(suffix) });
  const text = cleanTerminalText(tail.content).replace(/\n+$/, "");
  return text ? text + suffix : status;
}

// Keep Pi's line limit and UTF-8 handling. Only the byte budget changes.
export function bashTail(text: string, previous?: TruncationResult): TruncationResult {
  if (!previous?.truncated) return truncateTail(text, { maxBytes: BASH_MAX_BYTES });
  if (previous.outputBytes <= BASH_MAX_BYTES) return { ...previous, maxBytes: BASH_MAX_BYTES };

  // Pi joins retained lines without a terminator. Preserve a final blank line on the second pass.
  if (text.endsWith("\n") && text.split("\n").length === previous.outputLines) text += "\n";
  const tail = truncateTail(text, { maxBytes: BASH_MAX_BYTES });
  return { ...tail, totalBytes: previous.totalBytes, totalLines: previous.totalLines };
}

type Result = AgentToolResult<BashToolDetails | undefined>;
type Update = (result: Result) => void;

function exceedsLimit(text: string, details?: BashToolDetails) {
  // Pi's preview can already be line-limited even when its structured output is complete.
  return details?.truncation?.truncated === true || Buffer.byteLength(text) > BASH_MAX_BYTES;
}

// Match Pi when rebuilding a result from captured output rather than its native text.
export function bashResultParts(output: string, exitCode: unknown, error?: string) {
  const text = output || (error === undefined ? "(no output)" : "");
  const status = error ?? (typeof exitCode === "number" && exitCode !== 0 ? `Command exited with code ${exitCode}` : "");
  return { text, suffix: text && status ? "\n\n" + status : status };
}

export function bashResultText(output: string, exitCode: unknown, error?: string) {
  const { text, suffix } = bashResultParts(output, exitCode, error);
  return text + suffix;
}

// Match Pi's Bash footer using the range actually retained, not the pre-clipping snapshot.
export function previewFooter(tail: TruncationResult, location: string, lineSize?: string) {
  const start = tail.totalLines - tail.outputLines + 1;
  if (tail.lastLinePartial) {
    const size = lineSize ? ` (line is ${lineSize})` : "";
    return `\n\n[Showing last ${formatSize(tail.outputBytes)} of line ${start}${size}. ${location}]`;
  }
  const limit = tail.truncatedBy === "bytes" ? ` (${formatSize(tail.maxBytes)} limit)` : "";
  return `\n\n[Showing lines ${start}-${tail.totalLines} of ${tail.totalLines}${limit}. ${location}]`;
}

function partialLineSize(tail: TruncationResult, output: string, previous?: TruncationResult, nativeText?: string) {
  if (!tail.lastLinePartial) return;
  const snapshot = previous && output === previous.content;
  if (snapshot && previous.lastLinePartial && tail.outputLines === previous.outputLines) {
    // On timeout or beyond Pi's structured output limit, the footer can be the
    // only record of the line size. A zero describes a trailing newline, not this line.
    const size = nativeText?.slice(output.length).match(/^\n\n\[Showing last \S+ of line \d+ \(line is ([\d.]+[KM]?B)\)/)?.[1];
    return size === "0B" ? undefined : size;
  }
  // Locate the partial line from the end without splitting a large structured result.
  let end = output.length;
  if (!snapshot && output.endsWith("\n")) end--;
  for (let i = 1; i < tail.outputLines; i++) end = output.lastIndexOf("\n", end - 1);
  const start = output.lastIndexOf("\n", end - 1) + 1;
  return formatSize(Buffer.byteLength(output.slice(start, end)));
}

async function clippedOutput(output: string, original?: BashToolDetails, nativeText?: string) {
  const truncation = bashTail(original?.truncation?.content ?? output, original?.truncation);
  let { fullOutputPath, fullOutputError } = original ?? {};
  // Pi already saves output above its own limit. Only fill the gap between
  // the two byte limits, never write a second log from a partial snapshot.
  if (!original?.truncation?.truncated && !fullOutputPath && !fullOutputError) {
    const path = bashLogPath();
    try {
      await writeFile(path, output, { flag: "wx", mode: 0o600 });
      fullOutputPath = path;
    } catch (error) {
      fullOutputError = error instanceof Error ? error.message : String(error);
    }
  }
  const size = partialLineSize(truncation, output, original?.truncation, nativeText);
  return clippedPreview(truncation, fullOutputPath, size, fullOutputError);
}

// Foreground Bash and a quick command that already spilled to disk use the same result shape.
export function clippedPreview(truncation: TruncationResult, fullOutputPath?: string, size?: string, fullOutputError?: string) {
  const location = fullOutputPath ? `Full output: ${fullOutputPath}` : `Could not save the full output: ${fullOutputError}`;
  const text = truncation.content + previewFooter(truncation, location, size);
  return { text, truncation, fullOutputPath, fullOutputError };
}

// Pi prefixes a timeout or termination error with its captured output. Replace
// only that prefix, never an unrelated exception from a custom operation.
export function bashErrorSuffix(error: unknown, output: string): string | undefined {
  if (!(error instanceof Error) || !error.message.startsWith(output)) return;
  const separator = error.message.lastIndexOf("\n\n");
  if (separator >= output.length) return error.message.slice(separator);
}

/** Keep Pi's execution, streaming throttle, and exit/timeout handling. */
export async function runForeground(run: (update: Update) => Promise<Result>, onUpdate?: Update): Promise<Result> {
  // Pi throws on timeout/abort instead of returning details. Its last update
  // separates the actual output and log metadata from the final status text.
  let last: Result | undefined;
  let result: Result;
  try {
    result = await run((update) => {
      last = update;
      if (!onUpdate) return;
      const block = update.content[0];
      if (block?.type !== "text" || !exceedsLimit(block.text, update.details)) return onUpdate(update);
      const truncation = bashTail(block.text, update.details?.truncation);
      onUpdate({ ...update, content: [{ type: "text", text: truncation.content }], details: { ...update.details, truncation } });
    });
  } catch (error) {
    const block = last?.content[0];
    if (!(error instanceof Error) || block?.type !== "text" || !exceedsLimit(block.text, last?.details)) throw error;
    const suffix = bashErrorSuffix(error, block.text);
    if (suffix === undefined) throw error;
    const clipped = await clippedOutput(block.text, last?.details, error.message);
    throw new Error(clipped.text + suffix, { cause: error });
  }

  const value = result.structuredContent;
  if (!value || typeof value !== "object" || !("output" in value) || typeof value.output !== "string") return result;
  if (!exceedsLimit(value.output, result.details)) return result;
  const output = value.truncated ? result.details?.truncation?.content ?? value.output : value.output;
  const block = result.content[0];
  return clippedResult(result, await clippedOutput(output, result.details, block?.type === "text" ? block.text : undefined));
}

export function clippedResult(result: Result, preview: ReturnType<typeof clippedPreview>): Result {
  const { text, truncation, fullOutputPath, fullOutputError } = preview;
  const value = result.structuredContent;
  if (!value || typeof value !== "object" || !("exit_code" in value)) return result;
  return {
    ...result,
    content: [{ type: "text", text: bashResultText(text, value.exit_code) }],
    details: { ...result.details, truncation, fullOutputPath, fullOutputError },
    structuredContent: {
      ...value, output: truncation.content, truncated: true,
      ...(fullOutputPath ? { full_output_path: fullOutputPath } : {}),
      ...(fullOutputError ? { full_output_error: fullOutputError } : {}),
    },
  };
}
