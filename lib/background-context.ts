import type { AgentToolResult, ContextEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { abortedText, BASH_MAX_BYTES } from "./bash-output.ts";
import { jobId, type BackgroundJobIds } from "./background-id.ts";

export const BACKGROUND_NOTICE = "bash-background-result";
// Do not replay old snapshot text; older sessions only contribute terminal status.
const LEGACY_STATE = "pi-timeout:background-result";
export const BACKGROUND_STATE = LEGACY_STATE + ":v2";

export type BackgroundState =
  | { kind: "withheld" }
  | { kind: "preview" | "aborted"; output: string }
  | { kind: "completed"; content: string; isError: boolean };

interface ActiveJobs {
  isActive(id: string, toolCallId: string): boolean;
}

type Message = ContextEvent["messages"][number];

// The live tool result and its persisted message must agree on what counts
// as a receipt. Do not infer a job from text, wording, or a log path.
export function readReceipt(toolCallId: string, result: { details?: unknown; content: AgentToolResult<unknown>["content"] }) {
  const id = jobId(result.details);
  const block = result.content[0];
  if (!id || !toolCallId || result.content.length !== 1 || block?.type !== "text" || !block.text) return;
  return { id, key: `${id}:${toolCallId}`, toolCallId, text: block.text };
}

function receipt(message: Message) {
  if (message.role !== "toolResult" || message.toolName !== "bash" || message.isError) return;
  return readReceipt(message.toolCallId, message);
}

export class BackgroundContext {
  private readonly restored = new Set<string>();

  private readonly ids?: Pick<BackgroundJobIds, "remember">;

  constructor(ids?: Pick<BackgroundJobIds, "remember">) {
    this.ids = ids;
  }

  restore(branch: SessionEntry[]) {
    this.restored.clear();
    for (const entry of branch) {
      if (entry.type !== "message") continue;
      const launch = receipt(entry.message);
      if (!launch) continue;
      this.restored.add(entry.id);
      this.ids?.remember(launch.id);
    }
  }

  project(messages: Message[], branch: SessionEntry[], jobs: ActiveJobs) {
    if (!messages.some(receipt)) return;
    const launches = new Map<string, { entryId: string; text: string }>();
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
        if (launch) launches.set(launch.key, { entryId: entry.id, text: launch.text });
        if (entry.message.role === "custom" && entry.message.customType === BACKGROUND_NOTICE) notice(entry.message.details);
      } else if (entry.type === "custom_message" && entry.customType === BACKGROUND_NOTICE) {
        notice(entry.details);
      } else if (entry.type === "custom" && (entry.customType === BACKGROUND_STATE || entry.customType === LEGACY_STATE)) {
        const data = entry.data as BackgroundState & { jobId: string; toolCallId: string };
        if (!jobId(data) || typeof data.toolCallId !== "string") continue;
        const key = `${data.jobId}:${data.toolCallId}`;
        if (states.get(key)?.kind === "withheld") continue;
        if (entry.customType === LEGACY_STATE) {
          if (data.kind === "completed" && typeof data.isError === "boolean" && !states.has(key)) {
            states.set(key, { kind: "completed", isError: data.isError, content: data.isError ? "failed" : "completed" });
          }
          continue;
        }
        // Only raw snapshots use the output limit; completed notices are already formatted.
        if (data.kind === "withheld") states.set(key, data);
        else if (data.kind === "completed" && typeof data.content === "string" && typeof data.isError === "boolean") {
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
      const original = launches.get(key);
      if (!original || delivered.has(key) || jobs.isActive(id, toolCallId)) return message;
      // Respect an earlier context filter. Compare against the actual branch
      // entry, never against a hard-coded version of the receipt wording.
      if (launch.text !== original.text) return message;
      const state = states.get(key);
      if (state?.kind === "withheld") return message;
      if ((!state || state.kind === "preview") && !this.restored.has(original.entryId)) return message;
      const text = state?.kind === "completed" ? state.content : abortedText(state?.output ?? "");
      const isError = state?.kind === "completed" ? state.isError : true;
      return { ...message, details: undefined, content: [{ type: "text", text }], isError };
    }) };
  }
}
