# subagent extension

Delegate tasks to specialized agents running as headless Pi child processes. The controlling UI shows progress; reports and private logs remain available after completion. No tmux dependency.

## Install

Load the extension as described in the [parent README](../README.md). The six bundled agents are auto-discovered. Add or override agents with `.md` files under `<repo>/.pi/agents/` (project-scoped) or `~/.pi/agent/agents/` (user-scoped); project agents take precedence over user agents, then bundled agents.

The companion [skill](../../skills/subagent/) and [`/sweep` workflow prompt](../../prompts/sweep.md) are loaded by the skill and prompt paths in the [top-level Pi setup](../../../README.md#pi-setup). Loading only the extension does not load these resources. For a standalone installation, add this repository's `pi/skills/subagent` to Pi's `skills` setting and `pi/prompts` to its `prompts` setting, then run `/reload` (or start a new session). Configure only one prompt path for `/sweep`; do not also add the extension's `prompts` directory.

Requires an installed Node/Bun Pi CLI, a POSIX environment with `bash`, Unix domain sockets, and process-group signals. Standalone compiled Pi binaries are not supported. Workers require git; isolated worktrees require a repository with at least one commit.

### Runtime selection

- **Pi CLI:** The child reuses the running CLI and its Node/Bun executable. Supported CLI discovery flags and explicit extension sources carry over, but `--approve` does not.
- **Pi SDK host:** Set `PI_SUBAGENT_PI_ENTRYPOINT` in the trusted host or launcher environment before starting the host. Use the absolute path to the JavaScript `pi` bin declared by an installed `@earendil-works/pi-coding-agent` package (a symlink to that bin also works). Choose an installation compatible with the host's SDK version. The child uses the host's Node/Bun executable. The setting is ignored when the controller already runs a validated Pi CLI.

An intermediate launcher only needs to preserve this environment variable. The setting is not read from project configuration and cannot name a shell command, a `PATH` entry, or a launcher wrapper. If the host has no valid runtime configured, subagent dispatch fails with setup instructions; the host session can still run. There is no fallback to `PATH` or to rerunning a launcher.

In SDK mode the child uses normal Pi discovery. Configure any providers or tools the child needs through Pi's own configuration. SDK command-line arguments, host-only extensions and inline tools, and the host's project trust approval do not carry over. Bind the SDK session's extensions and use a shutdown path that emits and awaits `session_shutdown` (for example, `await runtime.dispose()` on an `AgentSessionRuntime`); disposing a bare `AgentSession` is not sufficient to run extension cleanup.

## Tools and execution

| Tool              | Purpose                                                              |
| ----------------- | -------------------------------------------------------------------- |
| `subagent`        | Spawn a subagent in the background; deliver its report later.        |
| `subagent_steer`  | Redirect a running subagent.                                         |
| `subagent_cancel` | Cancel a task, escalating to SIGTERM/SIGKILL if needed.              |
| `subagent_status` | List active/recent completed tasks or retrieve a task's full report. |

Children receive `report`, `progress`, and `ask` tools instead of delegation tools. Only the spawned child process is a subagent: its descendants (tool processes, or programs that embed Pi) inherit its `PI_SUBAGENT_*` variables but run as normal Pi processes, printing a warning instead of joining or exiting for the child's task. Use `isSubagentProcess()` from [subagent-identity.ts](../lib/subagent-identity.ts) rather than testing those variables directly. Lifecycle events are available on `pi.events` under `subagent:*`; see [events.ts](main/events.ts) for the event contract.

`background` defaults to `true`. Set `background: false` only when the user explicitly requests synchronous execution. Continue independent work or yield the turn; do not busy-poll. Sequential campaigns can launch one background worker at a time. Overlap only independent work and avoid concurrent writes to shared files.

The controller owns child lifetime: session shutdown cancels unfinished tasks. A one-shot `pi -p` controller must stay alive until completion or its caller must explicitly request synchronous delegation. Background dispatch alone does not keep it alive.

Each child inherits the controller's provider, model, thinking level, environment, sandbox, and proxy lifetime at dispatch. Later model changes affect future children only. Children do not rerun launch wrappers, acquire independent proxy leases, or escape the controller's restrictions.

Extensions can opt into [spawn-time state snapshots](../lib/README.md#subagent-state). OCR approval is inherited by subsequently launched children when OCR is loaded and allowed by their tool configuration; later approval or revocation does not reach existing children. This is cooperative workflow state, not authenticated authorization.

## Default agents

| Agent       | Use case                                       | Worktree | ask_policy |
| ----------- | ---------------------------------------------- | -------- | ---------- |
| `scout`     | Read-only reconnaissance                       | false    | human      |
| `linter`    | Run linter, report findings                    | false    | human      |
| `tester`    | Run tests, report failures                     | false    | human      |
| `reviewer`  | Review code, report concerns                   | false    | human      |
| `formatter` | Run formatter, write changes, report           | false    | human      |
| `worker`    | Implement scoped change, commit, report branch | true     | deny       |

See [agents/](agents/) for tool lists and instructions. Prompt restrictions such as "read-only" are not enforced bash denylists. Workers commit even with `worktree: false`; use the main agent or a custom non-committing agent for edits without commits.

## Agent frontmatter

Agent files contain frontmatter followed by a system prompt:

| Field              | Required | Meaning                                                                |
| ------------------ | -------- | ---------------------------------------------------------------------- |
| `description`      | yes      | One-line summary surfaced to the main agent.                           |
| `tools`            | yes      | Comma-separated tool list, plus mandatory `report`, `progress`, `ask`. |
| `disallowed_tools` | no       | Comma-separated denylist; cannot exclude mandatory bus tools.          |
| `worktree`         | no       | Isolated git worktree; defaults to `false`.                            |
| `ask_policy`       | no       | `human` (default), `deny`, or `llm`.                                   |

The `tools` list replaces Pi's default tool selection; top-level defaults do not add tools to it. Per-call `worktree` and `ask_policy` arguments override frontmatter.

`human` prompts the user; `deny` tells the child to make a reasonable assumption; `llm` consults the controller's model at extra token cost. After 10 successful LLM answers, the next question goes to the user, then the budget resets. Unavailable LLM answers or dismissed/unavailable escalation prompts fall back to `deny`.

## Sandbox setup

Authorize the installed runtime, task files, transcript directory, worktree paths (including shared Git metadata), and socket subtree before starting the controller. Policy changes require a new sandbox process, not just `/reload`.

Set `PI_SUBAGENT_SOCKET_ROOT` to an existing, absolute, user-owned private directory (mode `0700`), and authorize socket bind/connect beneath it. An invalid or overlong configured root fails without fallback. Without an override, unsandboxed and Linux launches use the OS temporary directory. If socket paths exceed platform limits, choose a shorter permitted root. Abrupt controller death can leave orphaned socket directories.

For a wrapper smoke test, run `node pi/extensions/subagent/tests/sandbox-smoke.mjs /absolute/path/to/bin/pi` from the repository root (or supply your unsandboxed wrapper). It uses a deterministic provider without paid model calls and retains diagnostic artifacts. That wrapper test does not check sandbox denial or proxy access. The SDK smoke test below checks both with a disposable nono sandbox and loopback upstream.

## State and inspection

Task artifacts live at `${XDG_STATE_HOME:-~/.local/state}/pi/subagent/<task_id>/`. Useful files include `result.json` (saved result), `bus.jsonl` (communication log), `stdout.log`, `stderr.log`, and the child's prompt/task inputs. Use `tail -F` on logs for inspection outside Pi; there is no interactive child TUI. Stale tasks whose recorded processes are gone are marked `crashed` on session start.

Durable transcripts live separately under `$PI_SUBAGENT_SESSIONS_DIR/<task_id>/` when set, or `$PI_CODING_AGENT_DIR/subagent-sessions/<task_id>/` by default (`~/.pi/agent/subagent-sessions/<task_id>/`). They contain potentially sensitive messages and tool output, use private permissions, and are not uploaded automatically. Grant sandbox access to this subtree, not the entire agent directory. Transcripts are excluded from normal resume listings but can be opened with `pi --session <path-to-jsonl>`.

`subagent_status` lists active tasks and ten recent completed tasks, including previous sessions. `limit` accepts 0-50; 0 lists active tasks only. Supply `task_id` for the full report. Large results return a marked preview and a path to the complete saved result; storage/retrieval failures are reported explicitly.

Deleting task directories removes report history but not transcripts or their `/total-cost` contributions. Deleting transcripts removes those costs. Older task-local transcripts require explicit migration to the durable directory to contribute; ephemeral runs cannot be reconstructed from bus logs.

## Interpreting results

`status` describes the harness lifecycle, not task fulfillment: `ok` alone does not mean the request was fulfilled. Use `taskOutcome`, `resultDescription`, `remaining`, and `blockers` to understand what was delivered. Only controller-finalized results are authoritative about retention and cleanup; a child's final report is still provisional until then.

Results distinguish child-reported artifacts/checks from harness-observed retention and cleanup. The harness does not independently rerun the child's checks. Inspect `finalReport.data` as well as the summary; it can hold the actual deliverable. See the [skill](../../skills/subagent/SKILL.md#reading-the-report) for report-handling guidance.

Progress stays in the UI and logs; only finalized completion notifies the main model. Summarize the substantive outcome once, not each lifecycle event. Retrieve the full result when needed, not merely to acknowledge an already-handled notification.

## Worktree handling

Isolated tasks start on detached HEAD under `<source-worktree-root>/.agent-worktrees/<task_id>/`. Configure `.agent-worktrees/` in your global Git ignore file; the extension does not edit ignore settings. An empty `git branch --show-current` is expected: do not create or switch branches to "fix" it.

After the child exits, committed output is retained on `subagent/<agent>/<task_id>` before removing the worktree. Existing branches are never overwritten. If the child explicitly reports `completed`, remaining uncommitted changes are committed by the harness; otherwise they are left untouched and the worktree is preserved. Retention or cleanup failures are reported, with preserved paths where available. The main agent decides whether to merge, open a PR, or abandon the retained branch.

## Limitations and tests

- A dropped communication socket terminates the task; reconnection is not supported.
- Children cannot recursively delegate.
- Prompt-only restrictions are not security boundaries, and children share the controller's proxy capabilities.

Run `node pi/extensions/subagent/tests/run.mjs` from the repository root. The suite uses a deterministic provider with no paid calls or real credentials. Its SDK smoke test runs an installed Pi CLI, validates a report, and verifies that SDK shutdown reaps a still-active child.

To also check filesystem denial and proxy inheritance, run `NONO_SDK_INTEGRATION=1 node --test pi/extensions/subagent/tests/sdk-smoke.test.mjs` where nono and loopback sockets are available. It uses nono's built-in default profile, a synthetic denied file, and a local HTTP upstream, not your site config or credentials.
