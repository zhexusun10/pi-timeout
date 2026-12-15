import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BackgroundJobs } from "../lib/background.ts";
import { createDefaultTimeoutBashToolDefinition } from "../lib/bash-timeout.ts";
import { readTimeoutSettings, writeTimeoutSettings, type TimeoutSettings } from "../lib/config.ts";
import { registerTimeoutCommand } from "../lib/timeout-command.ts";

export default function piTimeout(pi: ExtensionAPI): void {
  let settings: TimeoutSettings = readTimeoutSettings();
  let currentCwd = process.cwd();
  const backgroundJobs = new BackgroundJobs(pi);

  const registerBash = (): void => {
    pi.registerTool(
      createDefaultTimeoutBashToolDefinition({
        cwd: currentCwd,
        backgroundJobs,
        getDefaultTimeoutSeconds: () => settings.defaultTimeoutSeconds,
      }),
    );
  };

  registerBash();

  pi.on("session_start", (_event, ctx) => {
    currentCwd = ctx.cwd;
    settings = readTimeoutSettings();
    registerBash();
  });

  pi.on("session_shutdown", () => backgroundJobs.shutdown());

  pi.registerCommand("bg", {
    description: "List running background bash jobs, or stop one with /bg stop <id>",
    handler: async (args, ctx) => {
      const input = args.trim();
      if (!input) return ctx.ui.notify(backgroundJobs.list(), "info");
      const id = /^stop\s+(\S+)$/.exec(input)?.[1];
      if (!id) return ctx.ui.notify("Usage: /bg [stop <id>]", "warning");
      if (await backgroundJobs.stop(id)) ctx.ui.notify(`Stopped background bash job ${id}.`, "info");
      else ctx.ui.notify(`No running background bash job ${id}.`, "warning");
    },
  });

  registerTimeoutCommand(pi, {
    getTimeoutSeconds: () => settings.defaultTimeoutSeconds,
    setTimeoutSeconds: (nextTimeout) => {
      settings = { version: 1, defaultTimeoutSeconds: nextTimeout };
      const saved = writeTimeoutSettings(settings);
      registerBash();
      return saved;
    },
  });
}
