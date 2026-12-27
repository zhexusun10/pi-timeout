# pi-timeout

Give [Pi](https://github.com/earendil-works/pi)'s built-in `bash` tool a **120-second foreground timeout** and **background jobs that report back without polling**. No extra agent tools or configuration required.

**`background` decides whether Pi can move on. `timeout` decides when to stop the command.** A slow command never becomes a background job just because it ran out of time.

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

## Choosing how to run a command

The agent still calls `bash`. Background support is enabled by default, but commands run in the foreground unless the agent sets `background: true`. **With `codemode` active (`on` or `only`), Bash is foreground-only.** The Bash schema omits `background` for both direct and nested calls. The configured timeout still applies. Turning `codemode` off restores the session's background preference. Both modes respect Pi's `shellPath` and `shellCommandPrefix`. Foreground calls keep Pi's native rendering and structured result schema.

| What the agent needs | `bash` arguments | What happens |
| --- | --- | --- |
| Test results before the next edit | `{ "command": "npm test" }` | Wait for the result. Stop after 120 seconds by default. |
| A slow build before packaging | `{ "command": "npm run build", "timeout": 600 }` | Wait up to 10 minutes without changing the default for other commands. |
| The same build while reviewing docs | `{ "command": "npm run build", "background": true, "timeout": 600 }` | Continue independent work. The same 10-minute deadline still applies. |
| A dev server for browser checks | `{ "command": "npm run dev", "background": true }` | No default deadline. Stop it with `/bg stop <id>` when finished. |

## Why these defaults?

- **120 seconds in the foreground.** Pi's built-in `bash` has no default timeout. A 60-second limit would cut off an 80-second test suite. Two minutes lets it finish while still putting a deadline on a hung command. Use `/timeout 60` for faster feedback on stalls or `/timeout 5m` for slower projects.
- **500 ms to catch startup errors.** If `npm run dev` fails in 150 ms because the port is busy, Pi can return `EADDRINUSE` in the original call without an extra agent turn. The trade-off is up to half a second of initial waiting for a longer job. This window applies only to `background: true` and never resets the command's deadline.
- **No default background timeout.** A dev server is supposed to keep running. A build usually isn't. Set `timeout` in **seconds** on finite jobs so a stalled build won't run for the rest of the session.

## How this compares to Codex CLI and OpenCode

Suppose `npm test` accidentally starts in watch mode. The agent expected a final result and supplied no options. What happens if the command keeps running?

| Shell tool | Default behavior | Where it helps |
| --- | --- | --- |
| [Codex CLI 0.177.4](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/tools/handlers/shell_spec.rs#L14-L18) · resumable `exec_command` | After the default 10-second `yield_time_ms` wait, a running command can return a session ID. [`write_stdin`](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/tools/handlers/shell_spec.rs#L98-L127) can collect more output or send input. | Interactive programs where the agent needs to keep talking to the process. |
| [OpenCode 2.5.1](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/shell.ts#L34-L86) · direct shell calls | After 120 seconds, the foreground command [moves to the background](https://github.com/anomalyco/opencode/pull/63699). The agent gets a notification when it exits. | A genuinely slow build can finish even if the agent underestimated its runtime. |
| **pi-timeout 0.5.2** · Pi `bash` | After 120 seconds, Pi stops the foreground command and reports `Default timeout: Command timed out after 120 seconds`. | An accidental watcher doesn't keep rerunning tests on every subsequent edit. |

For non-interactive tests, we prefer Pi's agent to get a 30-second test result in **one `bash` call**, without choosing a yield interval or managing a terminal session. If the tests hang, the deadline still applies. The cost is that an unexpectedly slow three-minute build also stops at two minutes. Give that build a longer `timeout` rather than raising the limit for every command.

## How background jobs report back

Use `background: true` without `nohup` or a trailing `&`. Pi tracks the command itself and captures both stdout and stderr. Since [v0.4.0](https://github.com/zhexusun10/pi-timeout/releases/tag/v0.4.0), programmatic callers can check `job_id` to tell the two outcomes apart:

- **Final result:** If the command finishes within the startup window, Pi returns its normal Bash result or throws the original error, including explicit timeouts. Output keeps its original line endings and terminal codes. Only truncated output needs a log. There is no `job_id` and no follow-up turn.
- **Job receipt:** Otherwise, Pi returns `job_id`, `full_output_path`, and `exit_code: null`. The agent can continue working or end its turn. The notification tag contains only the job ID. The body shows the output, with Pi’s `Command exited with code N` suffix only for nonzero exits. It repeats the log path only if the result is truncated. **A receipt does not mean a server is ready.** Verify readiness before using it.

If the agent is still working, Pi queues the result as a steering message. The agent can use it after the current tool batch, without waiting for the entire run to end. This does not interrupt a running tool. If the agent is idle, the result starts a new turn.

The TUI hides the receipt and asynchronous `<background-result>` message; both remain in the session context.

### Output and cleanup

Foreground and background commands show up to the last **20 KiB or 2,000 lines** of output, whichever limit is reached first. This uses Pi's truncation rules with a 20 KiB limit instead of the default 50 KiB. Tags, truncation notices, and error messages are added afterward. Background notifications preserve literal `&`, `<`, and `>` characters.

Truncated previews report the visible line range and total line count, for example `[Showing lines 501-2500 of 2500. Full output: /tmp/bash.log]`. If only part of a long line fits, the footer shows its line number and the amount retained instead.

For foreground and quick background results, `structuredContent.truncated` is `true` when either limit cuts the output. Use `full_output_path` to search the complete log with `grep` instead of loading it into context. The limits apply to the preview, not the file.

Each running job has a six-digit `job_id` string (e.g. `/bg stop 382916`). IDs in launch receipts stay reserved after completion and when the session branch is reopened. Its private log in the OS temporary directory has an independent random name (`pi-bash-<16 hex digits>.log`). If the log writer falls behind, the extension pauses the local output pipe until the writer catches up. Only a bounded tail of the command's output is kept in memory for notifications and cancellation.

After handoff, the extension waits for Pi to finish processing the launch receipt before saving snapshots or notifying the model. If a filter hides the receipt, the extension also withholds the job's output and notification. If the receipt is still pending five seconds after the job exits, it is treated as hidden.

**Extension compatibility:** Pi handles permission checks and `tool_result` for the original Bash call. Background notifications and recovery snapshots come directly from the captured output, not another Bash call. Third-party Bash overrides and output filters are not supported for these results. If you rely on a redaction plugin, use `/bg off` and start a new session. Logs and saved output may contain sensitive data.

For crash recovery, the extension saves changed output snapshots at handoff and then at intervals starting at 5 seconds and backing off to 60 seconds, with a 128 KiB snapshot budget per job. A crash can lose output since the last checkpoint. Older snapshots are not reused.

- `/bg` shows running jobs, log paths, the current session's setting, and the default for new sessions.
- `/bg stop <id>` waits for process-tree cleanup without waking the agent. On the next model request, the launch receipt is replaced with any captured output and `Background command aborted`. The original receipt remains in session history. Resuming a session uses the same rule for lost jobs, unless an actual completion was recorded. The extension never reopens a log path from a receipt.
- Cancelling before execution reports `Operation aborted`. Cancelling during startup stops the command and reports any partial output followed by `Command aborted`. External signals and timeouts still notify the agent for jobs that returned an ID. After Pi returns a job ID, the job belongs to the session and survives the end of the calling turn. Quitting, reloading, or switching sessions stops remaining jobs and waits for cleanup without waking the agent. Logs stay in the temporary directory.

The [background tests](https://github.com/zhexusun10/pi-timeout/blob/v0.5.2/tests/background.test.ts) exercise the 499/500/501 ms boundary, cancellation, cleanup, and notification size. The [output tests](https://github.com/zhexusun10/pi-timeout/blob/v0.5.2/tests/bash-output.test.ts) check both limits, UTF-8, and access to full logs on failure. The [session tests](https://github.com/zhexusun10/pi-timeout/blob/v0.5.2/tests/extension.test.ts) verify queued delivery, silent stops, and recovery after reopening a session.

## Adjusting Bash settings in the TUI

**Timeout changes apply immediately.** Pi updates the `timeout` description the agent sees. Only the configured default adds the `Default timeout:` prefix to errors, so you can tell whether to adjust the project workflow or a single call.

**Background availability changes with the next session.** Run `/bg off`, then `/new` for timeout-only behavior. This removes the background parameter, instructions, and job output schema. `/bg on` restores them for future sessions. Changing the default leaves existing jobs and the current tool declaration untouched, avoiding a prompt cache invalidation. Resumed and reloaded sessions keep their original setting.

- `/timeout` — Open the interactive TUI selector to toggle **Background jobs for new sessions**, choose a timeout preset (`30s`, `60s`, `120s [default]`, `180s`, `300s`, `600s`), enter a custom value (`Custom...`), disable the default timeout (`Disable`), or reset to `120s`.
- `/timeout <value>` — Set directly without opening the dialog:
  - `/timeout 120` or `/timeout 120s`
  - `/timeout 5m`
  - `/timeout reset` (or `/timeout default`)
  - `/timeout off` (or `/timeout none`) — Restore Pi's native `timeout` field and timeout behavior without changing the background setting. In a session started with background jobs off, this also restores Pi's original input and output schemas. The 20 KiB output limit still applies.

## Configuration

Pi saves both settings in `~/.pi/agent/pi-timeout.json` (or `$PI_TIMEOUT_SETTINGS` if set). The defaults are:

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
