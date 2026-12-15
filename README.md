# pi-timeout

A [Pi](https://github.com/earendil-works/pi) extension that adds a configurable foreground timeout (**120s** by default) and background jobs to the built-in `bash` tool. Background support is enabled by default; use `/bg off` for timeout-only behavior in new sessions.

[![CI](https://github.com/zhexusun10/pi-timeout/actions/workflows/ci.yml/badge.svg)](https://github.com/zhexusun10/pi-timeout/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-simple-timeout)](https://www.npmjs.com/package/pi-simple-timeout)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

## Install from [npm](https://www.npmjs.com/package/pi-simple-timeout)

```bash
pi install npm:pi-simple-timeout
```

Already installed? Run `pi update npm:pi-simple-timeout`. Then start a new Pi session or run `/reload` in an existing session.

GitHub installation also works:

```bash
pi install git:github.com/zhexusun10/pi-timeout
```

## What's new in 0.4.0

- `background: true` now waits up to 500 ms for a result. Quick commands and startup errors return directly without an extra agent turn. Longer jobs still return a job ID and notify the agent when they finish.
- If you call `bash` programmatically, check for `job_id` before expecting a follow-up. The 500 ms window does not stop the command or change its timeout.
- Cancelling a launch stops the command without waiting for cleanup. Pi still waits for cleanup when shutting down, including jobs already being stopped with `/bg stop`.

## Foreground commands

| Area | Before (Pi built-in `bash`) | After (`pi-timeout`) |
| --- | --- | --- |
| `bash` schema `timeout` description | `Timeout in seconds (optional, no default timeout)` | `Timeout in seconds (optional, default 120s for foreground commands, no default for background commands).` (updates live with your TUI setting) |
| Agent omits `timeout` | Runs with no timeout | Times out after the configured default (`120s` by default) |
| Return message on default timeout | — | `Default timeout: Command timed out after 120 seconds` |
| Agent specifies explicit `timeout` | `Command timed out after <N> seconds` | Unchanged (`Command timed out after <N> seconds`) |

Foreground commands keep Pi's rendering, output truncation and structured results. A timeout stops the command; it never moves a running command to the background. Both modes respect `shellPath` and `shellCommandPrefix`.

## Background commands

**`/bg off` and `/bg on` apply only to new sessions.** Run `/bg off`, then `/new` to use `bash` without the `background` parameter, background instructions or background output schema. The configured foreground timeout stays in effect. Use `/bg on` to enable background jobs again for new sessions.

Changing this preference leaves the current session's tool declaration and jobs untouched, so it doesn't invalidate the prompt cache. Reloading Pi or resuming an existing session preserves that session's background setting.

Ask Pi to start a dev server in the background. The agent can call `bash` like this, without `nohup` or `&`:

```json
{ "command": "npm run dev", "background": true }
```

The call waits up to 500 ms for a final result. If the result is ready, Pi returns it directly, including failures and timeouts, without a job ID or a follow-up turn. Otherwise, Pi returns a job ID and a private log path to the agent. The log combines stdout and stderr in the OS temporary directory (`pi-bash-<16 hex digits>.log`). A launch receipt (`job_id`, `full_output_path`, `exit_code: null` in structured results) does not mean the server is ready. Pi's TUI shows the command, not the launch receipt or the asynchronous `<background-result>` message. Both remain in the session context.

**Background jobs have no default timeout.** To stop a job after a specific number of seconds, pass `timeout` explicitly:

```json
{ "command": "npm run build", "background": true, "timeout": 600 }
```

- `/bg` shows the current session's background setting, the default for new sessions, and running jobs with their log paths.
- `/bg stop <id>` stops the process tree without sending a completion message or waking the agent. Use this for an intentional stop.
- Once a job ID is returned, all other exits, including external signals and timeouts, send the output tail and log path to the agent and trigger a follow-up turn. No exit code is treated as a user stop.
- Quitting, reloading, or switching sessions stops remaining jobs without waking the agent. Logs stay in the temporary directory.

## Adjusting Bash settings in the TUI

Run `/timeout` in Pi:

- `/timeout` — Open the interactive TUI selector to toggle **Background jobs for new sessions**, choose a timeout preset (`30s`, `60s`, `120s [default]`, `180s`, `300s`, `600s`), enter a custom value (`Custom...`), disable the default timeout (`Disable`), or reset to `120s`.
- `/timeout <value>` — Set directly without opening the dialog:
  - `/timeout 120` or `/timeout 120s`
  - `/timeout 5m`
  - `/timeout reset` (or `/timeout default`)
  - `/timeout off` (or `/timeout none`) — Restore Pi's native `timeout` field and timeout behavior without changing the background setting. In a session started with background jobs off, this also restores Pi's original input and output schemas and description.

Updating the timeout immediately refreshes the active `bash` tool schema and persists your choice to `~/.pi/agent/pi-timeout.json` (or `$PI_TIMEOUT_SETTINGS` if set).

## Configuration

```json
{
  "version": 1,
  "defaultTimeoutSeconds": 120,
  "backgroundEnabled": true
}
```

Existing configuration files without `backgroundEnabled` keep background support enabled. Set it to `false` for timeout-only mode in new sessions.

## Development

```bash
npm ci --ignore-scripts
npm run check
npm test
npm run verify:load
npm pack
```

## License

MIT
