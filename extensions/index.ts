import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BackgroundJobs } from "../lib/background.ts";
import { createDefaultTimeoutBashToolDefinition } from "../lib/bash-timeout.ts";
import { readTimeoutSettings, writeTimeoutSettings } from "../lib/config.ts";
import { applyBackground, registerTimeoutCommand, type TimeoutCommandController } from "../lib/timeout-command.ts";

const BACKGROUND_ENTRY = "pi-timeout:background";

function getRecordedBackgroundEnabled(entries: SessionEntry[]): boolean | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type === "custom" && entry.customType === BACKGROUND_ENTRY && typeof entry.data === "boolean") {
      return entry.data;
    }
    // Sessions predating the switch already record the bash declaration Pi sent to the model.
    if (entry.type !== "message" && entry.type !== "compaction") continue;
    const message = entry.type === "message" ? entry.message : entry.systemMessage;
    if (message?.role !== "system") continue;
    const bash = message.toolsAdded?.find((tool) => tool.name === "bash");
    const properties = (bash?.parameters as { properties?: object } | undefined)?.properties;
    if (properties) return Object.hasOwn(properties, "background");
  }
  return undefined;
}

export default function piTimeout(pi: ExtensionAPI): void {
  let { defaultTimeoutSeconds, backgroundEnabled } = readTimeoutSettings();
  let currentCwd = process.cwd();
  const backgroundJobs = new BackgroundJobs(pi);

  const registerBash = (): void => {
    pi.registerTool(
      createDefaultTimeoutBashToolDefinition({
        cwd: currentCwd,
        backgroundJobs,
        getDefaultTimeoutSeconds: () => defaultTimeoutSeconds,
        backgroundEnabled,
      }),
    );
  };

  const controller: TimeoutCommandController = {
    getTimeoutSeconds: () => defaultTimeoutSeconds,
    setTimeoutSeconds: (seconds) => {
      defaultTimeoutSeconds = seconds;
      const saved = writeTimeoutSettings({ ...readTimeoutSettings(), defaultTimeoutSeconds });
      registerBash();
      return saved;
    },
    // Only change the saved default. Re-registering bash would invalidate the current prompt cache.
    getBackgroundDefault: () => readTimeoutSettings().backgroundEnabled,
    setBackgroundDefault: (enabled) => writeTimeoutSettings({ ...readTimeoutSettings(), backgroundEnabled: enabled }),
  };

  registerBash();

  pi.on("session_start", (_event, ctx) => {
    const settings = readTimeoutSettings();
    const recorded = getRecordedBackgroundEnabled(ctx.sessionManager.getBranch());
    currentCwd = ctx.cwd;
    defaultTimeoutSeconds = settings.defaultTimeoutSeconds;
    backgroundEnabled = recorded ?? settings.backgroundEnabled;
    registerBash();
    // A non-model entry fixes the choice even if /reload happens before the first turn.
    if (recorded === undefined) pi.appendEntry(BACKGROUND_ENTRY, backgroundEnabled);
  });

  pi.on("tool_execution_start", ({ toolName, toolCallId }) => {
    if (backgroundEnabled && toolName === "bash") backgroundJobs.beginCall(toolCallId);
  });
  pi.on("tool_execution_end", ({ toolName, toolCallId }) => {
    if (toolName === "bash") backgroundJobs.endCall(toolCallId);
  });
  pi.on("input", (event, ctx) => {
    const userSteer = event.streamingBehavior === "steer" && (event.source === "interactive" || event.source === "rpc");
    // Pi exposes one boolean for BOTH queues. Only an empty -> nonempty transition
    // can tell us this input made it through subsequent handlers.
    const observe = backgroundEnabled && userSteer && !ctx.hasPendingMessages();
    backgroundJobs.onInput(observe ? () => ctx.hasPendingMessages() : undefined);
  });
  pi.on("session_shutdown", () => backgroundJobs.shutdown());

  registerTimeoutCommand(pi, controller);
  pi.registerCommand("bg", {
    description: "List bash jobs, set /bg on|off for new sessions, or stop a job with /bg stop <id>",
    getArgumentCompletions: (prefix) => {
      const items = ["on", "off", "stop"]
        .filter((value) => value.startsWith(prefix.trim().toLowerCase()))
        .map((value) => ({ value, label: value }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      const input = args.trim().toLowerCase();
      if (!input) {
        const current = backgroundEnabled ? "on" : "off";
        const next = controller.getBackgroundDefault() ? "on" : "off";
        const status = `Background jobs: ${current} (this session), ${next} (new sessions)`;
        return ctx.ui.notify(`${status}\n${backgroundJobs.list()}`, "info");
      }
      if (input === "on" || input === "off") return applyBackground(input === "on", controller, ctx);
      const id = /^stop\s+(\S+)$/.exec(input)?.[1];
      if (!id) return ctx.ui.notify("Usage: /bg [on|off|stop <id>]", "warning");
      if (await backgroundJobs.stop(id)) ctx.ui.notify(`Stopped background bash job ${id}.`, "info");
      else ctx.ui.notify(`No running background bash job ${id}.`, "warning");
    },
  });
}
