import { stripVTControlCharacters } from "node:util";
import { type ContextEvent, type SessionEntry, truncateTail } from "@earendil-works/pi-coding-agent";
import { BASH_MAX_BYTES } from "./bash-output.ts";
import type { BackgroundJobs } from "./background.ts";

export const BACKGROUND_NOTICE = "bash-background-result";
export const BACKGROUND_STATE = "pi-timeout:background-result";

export type BackgroundState =
  | { kind: "preview" | "aborted"; output: string }
  | { kind: "completed"; content: string; isError: boolean };

export function filterOutput(text: string) {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f]/g, "");
}

export function abortedText(output: string, status = "Background command aborted") {
  const suffix = "\n\n" + status;
  const tail = truncateTail(output, { maxBytes: BASH_MAX_BYTES - Buffer.byteLength(suffix) });
  const text = filterOutput(tail.content).replace(/\n+$/, "");
  return text ? text + suffix : status;
}

type Message = ContextEvent["messages"][number];

function jobId(details: unknown) {
  if (!details || typeof details !== "object" || !("jobId" in details)) return;
  if (typeof details.jobId === "string" && /^[a-f0-9]{16}$/.test(details.jobId)) return details.jobId;
}

// Match only the standalone Bash receipt. Never resurrect content hidden by a
// tool-result filter, or interpret a log path or a nested tool's text as state.
function receipt(message: Message) {
  if (message.role !== "toolResult" || message.toolName !== "bash" || message.isError) return;
  const id = jobId(message.details);
  const block = message.content[0];
  if (!id || !message.toolCallId || message.content.length !== 1 || block?.type !== "text") return;
  const prefix = `Started background bash job ${id}`;
  if (!block.text.startsWith(prefix + ".") && !block.text.startsWith(prefix + " (timeout ")) return;
  return { id, key: `${id}:${message.toolCallId}`, toolCallId: message.toolCallId };
}

export class BackgroundContext {
  private readonly restored = new Set<string>();

  restore(branch: SessionEntry[]) {
    this.restored.clear();
    for (const entry of branch) {
      if (entry.type === "message" && receipt(entry.message)) this.restored.add(entry.id);
    }
  }

  project(messages: Message[], branch: SessionEntry[], jobs: BackgroundJobs) {
    if (!messages.some(receipt)) return;
    const launches = new Map<string, string>();
    const states = new Map<string, BackgroundState>();
    const delivered = new Set<string>();
    const legacyNotices = new Set<string>();
    function notice(details: unknown) {
      const id = jobId(details);
      if (!id) return;
      const { toolCallId } = details as { toolCallId?: string };
      if (toolCallId === undefined) legacyNotices.add(id);
      else if (typeof toolCallId === "string") delivered.add(`${id}:${toolCallId}`);
    }

    for (const entry of branch) {
      if (entry.type === "message") {
        const launch = receipt(entry.message);
        if (launch) launches.set(launch.key, entry.id);
        if (entry.message.role === "custom" && entry.message.customType === BACKGROUND_NOTICE) notice(entry.message.details);
      } else if (entry.type === "custom_message" && entry.customType === BACKGROUND_NOTICE) {
        notice(entry.details);
      } else if (entry.type === "custom" && entry.customType === BACKGROUND_STATE) {
        const data = entry.data as BackgroundState & { jobId: string; toolCallId: string };
        if (!jobId(data) || typeof data.toolCallId !== "string") continue;
        const key = `${data.jobId}:${data.toolCallId}`;
        if (data.kind === "completed" && typeof data.content === "string" && typeof data.isError === "boolean" &&
            Buffer.byteLength(data.content) <= BASH_MAX_BYTES) {
          states.set(key, data);
        } else if ((data.kind === "aborted" || data.kind === "preview") && typeof data.output === "string" &&
            Buffer.byteLength(data.output) <= BASH_MAX_BYTES && states.get(key)?.kind !== "completed") {
          states.set(key, data);
        }
      }
    }
    for (const message of messages) {
      if (message.role === "custom" && message.customType === BACKGROUND_NOTICE) notice(message.details);
    }

    // Old notices didn't record a call ID. Only pair them with an unambiguous launch.
    if (legacyNotices.size) {
      const unique = new Map<string, string | undefined>();
      for (const key of launches.keys()) {
        const id = key.slice(0, key.indexOf(":"));
        if (legacyNotices.has(id)) unique.set(id, unique.has(id) ? undefined : key);
      }
      for (const key of unique.values()) if (key) delivered.add(key);
    }

    // Return new messages only. Session entries and Pi's tool/UI history keep
    // the original receipt, even across repeated requests and branch switches.
    return { messages: messages.map((message): Message => {
      const launch = receipt(message);
      if (!launch || message.role !== "toolResult") return message;
      const { id, key, toolCallId } = launch;
      const entryId = launches.get(key);
      if (!entryId || delivered.has(key) || jobs.isActive(id, toolCallId)) return message;
      const state = states.get(key);
      if ((!state || state.kind === "preview") && !this.restored.has(entryId)) return message;
      const text = state?.kind === "completed" ? state.content : abortedText(state?.output ?? "");
      const isError = state?.kind === "completed" ? state.isError : true;
      return { ...message, details: undefined, content: [{ type: "text", text }], isError };
    }) };
  }
}
