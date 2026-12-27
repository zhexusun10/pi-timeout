import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BackgroundJobs } from "../lib/background.ts";
import { BackgroundJobIds } from "../lib/background-id.ts";
import { BackgroundContext } from "../lib/background-context.ts";
import { createDefaultTimeoutBashToolDefinition } from "../lib/bash-timeout.ts";
import { readTimeoutSettings, writeTimeoutSettings } from "../lib/config.ts";
import { applyBackground, registerTimeoutCommand, type TimeoutCommandController } from "../lib/timeout-command.ts";

const BACKGROUND_ENTRY = "pi-timeout:background";

function sessionBackgroundPreference(pi: ExtensionAPI, entries: SessionEntry[], fallback: boolean): boolean {
  let fromDeclaration: boolean | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type === "custom" && entry.customType === BACKGROUND_ENTRY && typeof entry.data === "boolean") {
      return entry.data;
    }
    if (fromDeclaration !== undefined || (entry.type !== "message" && entry.type !== "compaction")) continue;
    const message = entry.type === "message" ? entry.message : entry.systemMessage;
    if (message?.role !== "system") continue;
    const bash = message.toolsAdded?.find((tool) => tool.name === "bash");
    const properties = (bash?.parameters as { properties?: object } | undefined)?.properties;
    if (properties) fromDeclaration = Object.hasOwn(properties, "background");
  }
  // Migrate legacy declarations once, before a temporary codemode override
  // can become the latest declaration in the session.
  const enabled = fromDeclaration ?? fallback;
  pi.appendEntry(BACKGROUND_ENTRY, enabled);
  return enabled;
}

export default function piTimeout(pi: ExtensionAPI): void {
  let { defaultTimeoutSeconds, backgroundEnabled: sessionBackground } = readTimeoutSettings();
  let currentCwd = process.cwd();
  const jobIds = new BackgroundJobIds();
  const backgroundJobs = new BackgroundJobs(pi, jobIds);
  const backgroundContext = new BackgroundContext(jobIds);

  // Pi binds getActiveTools only after loading extension factories.
  let sessionReady = false;
  const canStartBackground = () => sessionBackground && (!sessionReady || !pi.getActiveTools().includes("codemode"));
  let declaredBackground = sessionBackground;
  const registerBash = (): void => {
    declaredBackground = canStartBackground();
    pi.registerTool(
      createDefaultTimeoutBashToolDefinition({
        cwd: currentCwd,
        backgroundJobs,
        getDefaultTimeoutSeconds: () => defaultTimeoutSeconds,
        backgroundEnabled: canStartBackground,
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
    const branch = ctx.sessionManager.getBranch();
    backgroundContext.restore(branch);
    currentCwd = ctx.cwd;
    defaultTimeoutSeconds = settings.defaultTimeoutSeconds;
    sessionBackground = sessionBackgroundPreference(pi, branch, settings.backgroundEnabled);
    sessionReady = true;
    registerBash();
  });

  // Pi snapshots the direct tool when wrapping it. Refresh only when its shape changes.
  pi.on("before_agent_start", () => {
    if (canStartBackground() !== declaredBackground) registerBash();
  });

  pi.on("session_tree", (_event, ctx) => backgroundContext.restore(ctx.sessionManager.getBranch()));
  pi.on("context", (event, ctx) =>
    backgroundContext.project(event.messages, ctx.sessionManager.getBranch(), backgroundJobs));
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
        const current = canStartBackground() ? "on" : "off";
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
