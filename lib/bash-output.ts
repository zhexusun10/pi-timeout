import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentToolResult,
  type BashToolDetails,
  truncateTail,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";

export const BASH_MAX_BYTES = 20 * 1024;

// Keep Pi's line limit and UTF-8 handling. Only the byte budget changes.
export function bashTail(text: string, previous?: TruncationResult): TruncationResult {
  const tail = truncateTail(text, { maxBytes: BASH_MAX_BYTES });
  if (!previous?.truncated) return tail;
  // Pi may already have retained only a tail. Keep the original totals for the TUI.
  return {
    ...tail, truncated: true, truncatedBy: tail.truncatedBy ?? previous.truncatedBy,
    totalBytes: previous.totalBytes, totalLines: previous.totalLines,
    lastLinePartial: tail.lastLinePartial || (!tail.truncated && previous.lastLinePartial),
  };
}

type Result = AgentToolResult<BashToolDetails | undefined>;
type Update = (result: Result) => void;

function exceedsLimit(text: string, details?: BashToolDetails) {
  // Pi's preview can already be line-limited even when its structured output is complete.
  return details?.truncation?.truncated === true || Buffer.byteLength(text) > BASH_MAX_BYTES;
}

async function clippedOutput(output: string, original?: BashToolDetails) {
  const truncation = bashTail(output, original?.truncation);
  let { fullOutputPath, fullOutputError } = original ?? {};
  // Pi already saves output above its own limit. Only fill the gap between
  // the two byte limits, never write a second log from a partial snapshot.
  if (!original?.truncation?.truncated && !fullOutputPath && !fullOutputError) {
    const path = join(tmpdir(), `pi-bash-${randomBytes(8).toString("hex")}.log`);
    try {
      await writeFile(path, output, { flag: "wx", mode: 0o600 });
      fullOutputPath = path;
    } catch (error) {
      fullOutputError = error instanceof Error ? error.message : String(error);
    }
  }
  const location = fullOutputPath ? `Full output: ${fullOutputPath}` : `Could not save the full output: ${fullOutputError}`;
  const text = `${truncation.content}\n\n[Output truncated; showing tail. ${location}]`;
  return { text, truncation, fullOutputPath, fullOutputError };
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
    const separator = error.message.lastIndexOf("\n\n");
    if (separator < block.text.length || !error.message.startsWith(block.text)) throw error;
    const clipped = await clippedOutput(block.text, last?.details);
    throw new Error(clipped.text + error.message.slice(separator), { cause: error });
  }

  const value = result.structuredContent;
  if (!value || typeof value !== "object" || !("output" in value) || typeof value.output !== "string") return result;
  if (!exceedsLimit(value.output, result.details)) return result;
  const output = result.details?.truncation?.content ?? value.output;
  const { text, truncation, fullOutputPath, fullOutputError } = await clippedOutput(output, result.details);
  const status = value.exit_code ? `\n\nCommand exited with code ${value.exit_code}` : "";
  return {
    ...result,
    content: [{ type: "text", text: text + status }],
    details: { ...result.details, truncation, fullOutputPath, fullOutputError },
    structuredContent: {
      ...value, output: truncation.content, truncated: true,
      ...(fullOutputPath ? { full_output_path: fullOutputPath } : {}),
      ...(fullOutputError ? { full_output_error: fullOutputError } : {}),
    },
  };
}
