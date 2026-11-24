# Super Codex

Super Codex is a multi-model coding agent with the same interface on desktop and phone. Its built-in engine connects to GPT, Claude, Gemini, Grok, Kimi, DeepSeek, GLM, and other models through official account authorization, API keys, or compatible endpoints.

[简体中文](../README.md) · [Français](README.fr.md)

## What it does

- **A familiar workbench**: workspaces → sessions → tabs; the transcript shows `Shell`, `Edit`, `Thinking` and other steps live, expandable to command output and diffs; a Files / Changes side panel, a `Commit` button, history, search and scheduled tasks.
- **Its own engine — by default the only thing that runs**
  - **Built-in engine**: speaks four native protocols directly — OpenAI Responses, OpenAI Chat Completions (with the reasoning parameters specific to DeepSeek, Kimi, GLM and Qwen), Anthropic Messages, and Gemini (generateContent, with Interactions as an option). Each model family gets the tool vocabulary it knows (`apply_patch` + `shell_command` for GPT, `Bash/Read/Edit/Write…` for Claude, likewise for Gemini, Kimi and DeepSeek), and reasoning is replayed by each vendor's rules. The agent loop, the tools, approvals, context compaction and sub-agents are all Super Codex's own.
  - **Outside clients (optional, off by default)**. Enable Codex (`codex app-server`), Claude Code (Agent SDK), or individual ACP clients when you want to use their login and runtime.
- **Provider management**: vendor APIs and third-party relays side by side, chosen per session without touching any global configuration; a provider catalogue ported from CC Switch (several hundred presets, more than a hundred vendors) with endpoint speed tests, connectivity checks and deep-link import, plus one-click import of existing CC Switch profiles.
- **Conversations from other agents**: local sessions of Codex, Claude Code, Kimi Code, opencode, DeepSeek Harness, Gemini CLI, Qwen Code and others can be imported with their tool calls, diffs and reasoning, and then simply continued.
- **Switch models without losing the thread**: move a conversation between GPT, Claude, Gemini, Kimi, DeepSeek… or between the built-in engine and an outside client that is switched on; the earlier turns are handed over to the new model.
- **MCP servers**: the built-in engine connects to MCP servers (stdio / HTTP / SSE) and can bring over the ones already configured in Claude Code, Codex, opencode, Gemini CLI and other tools.
- **Sub-agents**: the model can hand a self-contained task to a sub-agent with a fresh context (several in parallel) and get back only the report.
- **File checkpoints**: the workspace is snapshotted around every turn, so going back to an earlier message can also restore the files changed since.
- **Worktrees**: as in Codex, a conversation works in the local checkout or in a Git worktree of its own, can be handed off between them (the conversation and its code move together) and can name its worktree's branch; worktrees are snapshotted before being cleaned up when archived or over the limit, and can be restored.
- **Standing goals (`/goal`)**: as in Codex, the agent works on the goal turn after turn and declares it achieved only after auditing the evidence; time and tokens are counted, and a token budget can be set.
- **Background commands report back**: when a command running in the background (a build, tests, a server) ends, the model is told, and an idle conversation wakes the agent up to deal with the result.
- **Phone control over the local network**: open the computer's LAN address in the phone's browser, scan the QR code or type the pairing code, then follow progress, send messages, stop a task, approve commands.
- **Interface languages**: 简体中文, Français, English, set per device.

## Quick start

Node.js 22.18 or newer is required (24 recommended).

```bash
npm install
```

```bash
npm run build
```

`npm run build` builds both the interface (`web/dist`) and the server (`server-dist`). The server also runs without a build (Node executes the TypeScript sources directly), but the built one starts faster and takes less memory; the launchers rebuild it on their own when the sources changed, and fall back to the sources when building is not possible.

```bash
npm start
```

Then open <http://localhost:4680>. On Windows you can also double-click `start.cmd` or use the **Super Codex** desktop shortcut (created by `npm run shortcut`; it opens the desktop window).

The desktop app is built on Electron; if there is no executable under `node_modules/electron/dist` yet, run `npm run desktop:install` once, then start it with `npm run desktop` or the shortcut.

Useful options: `--port 4700`, `--no-lan` (listen on this computer only), `--require-auth` (require pairing even locally), `--cert x.pem --key y.pem` (HTTPS), `--data-dir <folder>`.

## Setting up models

Open **Settings → Providers** for official access, API key configuration, and CC Switch import.

### Official access

Open **Settings → Providers → Official access** on the computer running Super Codex. Browser-authorized accounts appear in the model picker after you connect. Return to the same settings to refresh models or disconnect an account.

| Channel | Credentials and billing |
|---|---|
| ChatGPT | Select **Continue with ChatGPT** and grant plan usage in your browser. The available models depend on your account and workspace. [OpenAI Docs](https://developers.openai.com/siwc/token-sharing-open-source) |
| Kimi Code | Create a Kimi Code Key for personal interactive use and choose the region that issued it. This uses the available Code allowance. [Kimi Code Docs](https://www.kimi.com/code/docs/) |
| Gemini Google Cloud | Enable the Gemini API for your project. Create a Google **Desktop app** OAuth client and enter its ID, client secret, and project ID or number. Authorize with a Google account permitted to use that project. [Gemini OAuth Docs](https://aistudio.google.com/docs/oauth) |
| Claude Console | Configure a Claude Platform OAuth app, user profile, and workload identity. A Claude organization administrator or billing member can link their organization for API billing. [Claude Linked billing Docs](https://platform.claude.com/docs/en/manage-claude/oauth-apps/organization-billing-connections) |
| Official API keys | OpenAI, Claude, Gemini, Grok, Kimi, DeepSeek, GLM, Qwen, MiniMax, Doubao, and Mistral use the billing on their developer platforms. |

For Claude Console, register `http://127.0.0.1:*/auth/callback` as a local development callback. Set `SUPER_CODEX_CLAUDE_OAUTH_CLIENT_ID`, `SUPER_CODEX_CLAUDE_OAUTH_USER_PROFILE_ID`, and `ANTHROPIC_IDENTITY_TOKEN_FILE` before starting Super Codex. The last variable points to the rotating JWT file from your identity provider. [Claude OAuth Reference](https://platform.claude.com/docs/en/manage-claude/oauth-apps/oauth-reference)

### API keys and third-party relays

Under "Providers", choose **Add provider** and pick a vendor first (searchable, including Chinese names and aliases); the editions of one vendor (protocol / plan / mainland or international site) are switched at the top of the form. "Custom configuration" starts from an empty form. This flow and the preset catalogue are ported from [CC Switch](https://github.com/farion1231/cc-switch) (MIT License, see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)).

- **API key**: a "Get API key" link goes straight to the vendor's key page.
- **Endpoint**: "Manage & speed test" times the preset's addresses together with any you add, and selects the fastest.
- **Fetch models**: works before saving; enter the address and key, fetch, and tick the models to use.
- **Test**: sends one very short real request and shows whether it works, the total time and the time to the first token.
- **Import from a link**: paste a `ccswitch://v1/import?...` link, review the preview, import.
- Template values (such as a Cloudflare account id), custom request headers, a custom User-Agent, full-URL mode and a JSON view are all in the form.

- Four protocols: **OpenAI Responses** (Codex-style relays), **OpenAI Chat Completions**, **Anthropic Messages** (Claude Code-style relays), **Gemini**.
- The base URL may end in `/v1` or not.
- The model list can be fetched from the provider or entered by hand; each model has its own reasoning-effort levels (for example `low, medium, high, xhigh, max, ultra`), context window and so on.
- When an endpoint rejects a parameter it does not know, the parameter is dropped and the request retried; this is remembered for the rest of the run.
- **Runs with**: Responses and Anthropic providers are spoken to by the built-in engine by default. They can instead be handed to Codex or Claude Code (what CC Switch does, but for the current session only) — which needs that outside client switched on, and saving switches it on for you; while the client is off, the provider keeps running in the built-in engine.

### Importing from CC Switch

"Providers → Import from CC Switch" reads the profiles in `~/.cc-switch` (the Claude, Codex, Kimi, DeepSeek Harness, opencode… apps) plus well-known environment variables; tick the ones to import. Keys are read only by the local server and are never sent to the browser.

Imported entries keep their names and the models their profiles name, and all of them run in the built-in engine; for more models, open the provider and choose "Fetch Models". One relay often carries the same name under several CC Switch apps (one profile for Responses, one for Chat Completions, say): each becomes an entry of its own, and the model picker and the drop-down lists add the protocol and the host to entries that share a name (and, when those are the same too, the tool the entry came from), so they can be told apart.

An import takes what the CC Switch profile says: the protocol the endpoint really speaks (a Codex profile whose endpoint CC Switch translates for — Chat Completions or Anthropic — is imported with that protocol), the context size and reasoning level you set for the model (1M, `ultra`…), the name you gave a model. Until a model has been chosen here, new conversations start with the profile in use in CC Switch. When a profile is changed in CC Switch later, the import dialog marks the entry "Differs from CC Switch"; tick it to bring it in line (conversations keep pointing at the same provider). Providers added by hand are never changed by an import.

### Outside clients (optional)

Settings → Outside clients has one switch per client, **all off by default**. Existing client sessions can be resumed through the corresponding client.

- **Off**: the code that drives it is not loaded, the computer is not searched for it, no process is started; entries in the model list that depend on it are marked "Client off" and do not appear in the model picker.
- **On**: Super Codex checks whether it is installed and signed in (the client is started once for that only when you flip the switch or press Refresh), and once signed in its models appear in the picker.
- **Stopped when not in use**: a client runs only while a conversation uses it. A process no conversation is using stops soon (Codex after about a minute, ACP clients after about 45 seconds); one that holds conversations but has been idle for 10 minutes stops too, and the next message starts it again and reopens the session. A client that cannot reopen a session is kept until the conversation ends.
- **Switching off a client that is in use**: the conversation is not lost. The next message is taken over by the built-in engine (with the record of the conversation so far), and the transcript says that the model changed.

| Client | Notes |
|---|---|
| Codex | Sign in with a ChatGPT account (browser or device code — the latter also works from a phone); shows the 5-hour and weekly limits, which is where the sidebar's `% wk` comes from |
| Claude Code | Uses Claude Code's own login |
| Kimi Code CLI | Driven over ACP, signed in with your Kimi account (`npm i -g @moonshot-ai/kimi-code`; it shares the login of the Kimi Code desktop app) |
| opencode | Driven over ACP with opencode's own login and model configuration; the CLI bundled with the OpenCode desktop app is used when present |
| Gemini CLI | Driven over ACP; **Sign in** starts Gemini CLI's own Google login (it opens the browser). It can also run on an API key set in the provider (add an endpoint to go through a Gemini-compatible gateway) |
| Qwen Code | Driven over ACP; current Qwen Code signs in with an API key only: enter the key, an OpenAI-compatible endpoint and the default model in the provider |
| Custom agents (ACP) | ACP-capable programs you added yourself under Providers; the entry only appears once there is one, and a single switch covers them all |

A client that is not installed shows its install command once switched on. Codex and the Claude Agent SDK are installed as optional dependencies by `npm install`.

The clients report their tool calls in different ways; Super Codex shows them alike: a shell row shows the command itself, a file row the file name with `+added −removed`, and when a client sends no diff (opencode's `write`) one is worked out. Kimi's approval card already shows what is about to be written.

### Native support per vendor

The built-in engine does not treat every model as "OpenAI-compatible". It uses each vendor's own documented parameters: how thinking is switched and sized, how reasoning must be sent back, tool-calling differences, cache and usage fields, built-in web search. This covers GPT, Claude, Gemini, Grok, Kimi, GLM, MiMo, DeepSeek, MiniMax, Hunyuan (HY), Qwen, Doubao and more; models without specific rules work the generic way, and a parameter an endpoint rejects is dropped and the request retried.

Each model family also gets the tool names and arguments of its own vendor's agent, because that is what the models were trained and tuned on:

| Models | Tool vocabulary from |
|---|---|
| GPT | Codex (`shell_command`, `apply_patch`, `update_plan`…) |
| Claude, Doubao | Claude Code (`Bash`, `Read`, `Edit`, `Write`, `TodoWrite`…) |
| Gemini | Gemini CLI (`run_shell_command`, `replace`, `write_todos`…) |
| Kimi | Kimi Code 2.x |
| DeepSeek | DeepSeek Harness (dsh) |
| GLM | ZCode |
| Grok | Grok Build |
| MiMo | MiMo Code |
| MiniMax | MiniMax Code |
| Hunyuan | CodeBuddy |
| Qwen | Qwen Code |

What has been checked against real services:

| Models | How |
|---|---|
| GPT, Claude, DeepSeek, Kimi | Text and tool calls on real endpoints (Responses, Chat Completions and Anthropic protocols) |
| GLM, MiniMax, MiMo, Hunyuan, Qwen | Text and tool calls on the real models (through an aggregating relay's OpenAI-compatible interface) |
| Gemini, Grok | Requests: shapes validated by the vendors' live APIs (`check-live-schema`, see Development; no account needed). Responses: replayed from **recordings of the vendors' own APIs** — the ones Google's Gemini CLI keeps (text, thoughts, signed tool calls, parallel calls, empty answers, a malformed call, usage) and the AI SDK's captures of Gemini 3 and Grok streams (see `tests/fixtures/recorded`); whole recorded sessions are run through with the tools really executed. Not done yet: one live generation with a Gemini or Grok key of your own — none of the 20 endpoints on this machine serves those models |

Replaying that real output turned up three defects, now fixed: a Gemini 3 tool call whose arguments arrive in pieces was split into several broken calls; Grok counts thinking tokens apart on Chat Completions (and bills them as output), so usage and cost were under-reported; xAI's own web search showed as "web search" instead of its query. Two situations are now handled by Gemini CLI's own rules: a quota error is told apart as a per-minute limit (wait the seconds the service states) or a daily one (say so at once instead of waiting for nothing); an empty or thinking-only answer is asked for again with a note saying why, up to three more times for Gemini (once for other models).

When you add a provider, the edition selected by default among a vendor's several is the protocol that vendor's own endpoints suit best for agent work (Responses for xAI and Volcengine Ark, Anthropic for MiniMax, Chat Completions for GLM, MiMo, Hunyuan, Qwen and DeepSeek).

## Importing conversations from other agents

"History → Import conversations" (or the menu next to the Workspaces heading in the sidebar) lists the sessions of other agents on this computer:

| Source | Where |
|---|---|
| Codex | `~/.codex/sessions` (including zstd-compressed logs and archived sessions) |
| Claude Code | `~/.claude/projects` |
| Kimi Code | `~/.kimi-code` |
| opencode | `~/.local/share/opencode/opencode.db` |
| DeepSeek Harness | `~/.dsh` |
| Gemini CLI, Qwen Code, Copilot CLI, Pi, Grok Build | their own data folders |

- Search, filter by project folder and preview before importing; by default each conversation goes to the workspace of its original folder.
- A single file can be dropped in as well: a Codex or Claude Code session file, or a ChatGPT / Claude.ai data export (`conversations.json`).
- **Continuing**: a conversation imported from Codex and continued with the official Codex CLI forks the original session, so Codex keeps its full native context and the original is untouched; the same goes for Claude Code (in the original folder). Continued with any other model, the earlier turns are handed over as context.
- Everything is parsed on this computer; nothing is uploaded and the other agents' data is never modified.

## Standing goals and background commands

Type `/goal make every test pass` to set a standing goal; it works as in Codex. While the goal is active, the agent is sent back to it after every turn, rather than being asked again and again whether it is done. It marks the goal achieved only once current evidence (files, command output, test results) proves every requirement, and blocked only when the same obstacle has come back three goal turns running. The goal pill above the input box shows its status, time and tokens; pressing it shows the whole objective and lets you pause, resume, edit or clear it (or type `/goal pause`, `/goal resume`, `/goal edit`, `/goal clear`). Setting a new goal while one is unfinished asks before replacing it. `/goal --budget 500k …` gives the goal a token budget: once it is spent the agent wraps up and stops. Stopping the agent yourself, a failed turn, or two goal turns that do nothing pause the goal. In the built-in engine the model uses Codex's own `get_goal`, `create_goal` and `update_goal` tools; outside clients report with `GOAL COMPLETE` or `GOAL BLOCKED` in their final message.

The built-in engine lets the model run long commands in the background. When one ends, the model is told (exit code and the last output) instead of having to poll; if the conversation is idle at that moment, the agent is woken up to deal with the result, with a note in the transcript saying the turn started by itself. A command stopped by the agent or by you does not wake anything.

In long conversations, once about 60% of the context window is used, the large outputs of older tool calls are cleared first (the calls and their first lines stay); summarising the whole conversation only happens if that is not enough.

## MCP servers

Under "Settings → MCP servers", add a local command (stdio) or a remote address (HTTP / SSE). Once connected, the server's tools appear in every conversation as `mcp__server__tool`; individual tools can be switched off.

- "Import…" finds the MCP servers you already configured in Claude Code, Claude Desktop, Codex, Gemini CLI, Qwen Code, opencode, Cursor, VS Code and CC Switch.
- Keys in environment variables and headers stay on this computer and are not shown again; write `${NAME}` to read a value from the environment.
- Permissions: tools a server marks as read-only run directly; any other tool asks the first time, with "allow for this session" and "always allow".
- Servers configured here are also passed to Claude Code and to ACP-based outside clients that are switched on.

## Worktrees (Local / Worktree)

As in Codex, a conversation can work in a Git worktree of its project, so several agents change one repository without touching each other's files — or yours.

- New conversations: above the start page's message box choose Local or Worktree, and the branch to start from. Worktrees are made in `worktrees` in the data folder (Settings → General can move them), on a detached HEAD; starting from the current branch copies the local uncommitted changes over. Ignored files are not copied unless `.worktreeinclude` at the repository's top lists them (gitignore patterns, `.env` say).
- The Local / Worktree chip next to the conversation's title: hand off to a worktree or to local (the conversation and its code move together: into the worktree the local checkout keeps a `git stash` backup; back to local the worktree's changes are applied there, and if they clash nothing changes on either side), create a branch here, open the folder, delete the worktree.
- `/worktree` continues the conversation in a new worktree; `/worktree <task>` starts a new conversation in one.
- When the conversation is archived, or there are more worktrees than kept (15 by default, pinned and running ones aside), a snapshot is taken (`refs/super-codex/worktrees/…`) before the folder is deleted; the conversation can restore it in one click. Deleting a conversation deletes its worktree; a branch made there stays in the repository.

## Going back to a message, and file checkpoints

Every message you sent has a "go back" button: a new tab opens with the conversation as it was before that message, and the message returns to the input box to be edited and resent. If files changed since then, tick "also restore files" to put them back as they were (files created later are removed).

Checkpoints live in Super Codex's own data folder (a private shadow git repository per workspace) and never touch your project's `.git`; they cover every engine and changes made by shell commands. Very large workspaces (a snapshot taking more than about ten seconds) switch them off automatically. They can be turned off under Settings → General.

## Phone control

1. The computer and the phone must be on the same local network.
2. On the computer open **Settings → Remote access** (the server icon at the bottom of the sidebar); scan the QR code with the phone, or open the address shown in its browser and type the 6-digit pairing code.
3. A paired device stays paired; revoke it on the same page.

Notes:

- The first time the server listens on the network, Windows Firewall may ask whether to allow Node.js: allow it for private networks.
- Traffic on the local network is plain HTTP by default, so use it on networks you trust; start with `--cert/--key` to encrypt. Over plain HTTP browsers do not expose the microphone, so dictation is unavailable.
- To keep the server off the network, start with `--no-lan` or switch it off on the Remote access page.

## Permission modes

| Mode | Behaviour |
|---|---|
| Read only | Reading only; file changes are refused, other commands ask first |
| Ask | Asks before every file change and every command that is not read-only |
| Auto | Edits files inside the workspace on its own; asks before other commands |
| Full access | Does not ask (plainly destructive commands are still confirmed) |

Approval requests appear on every connected device, and any of them can answer.

## Commands, skills and project instructions

- `AGENTS.md` at the workspace root (or `CLAUDE.md` / `GEMINI.md`) is given to the model as project instructions; global instructions go in `~/.super-codex/AGENTS.md`.
- In the message box, `@` mentions a file and `/` runs a command or skill. Custom commands live in `.agents/commands/*.md`, `.claude/commands/*.md` or `~/.super-codex/commands/`; skills in `.agents/skills/<name>/SKILL.md`, `.claude/skills/`, `~/.super-codex/skills/` and similar folders.
- Built-in commands (after Codex): `/new`, `/clear`, `/compact`, `/plan`, `/goal`, `/model`, `/permissions`, `/fast`, `/status` (setup and token usage), `/diff`, `/init`, `/review`, `/recap` (sum up the conversation), `/rename`, `/fork`, `/worktree` (continue or start a conversation in a new worktree), `/side` (a side question in a fork, without steering the main work), `/copy` (the last answer), `/export` (as Markdown; `/export copy` copies it), `/mention`, `/resume` (history), `/delete`, `/pwd`, `/usage`, `/mcp`, `/import`, `/settings`.
- Type `@` to reference another conversation: the agent reads its prompts and answers (the built-in engine through a `read_thread` tool that works with every model; outside clients get them inline). Select text in an answer to reply to it; `Ctrl+F` finds text in the conversation; ↑ in an empty box brings back earlier messages.

## Scheduled tasks

The "Scheduled" page creates timed tasks (every N minutes, daily, weekly, once at a given time). Each run opens a new session in the chosen workspace and sends the saved prompt. Super Codex has to be running.

## Desktop app and font rendering

The desktop app is a frameless Electron window; see [desktop.md](desktop.md). The interface uses only fonts installed on the system (no bundled web fonts) and by default enables the Chromium setting MacType needs to render the text; you can also choose your own fonts under Settings → General.

## Network proxy

Settings → General → **Outbound proxy** defaults to "System": `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` are followed when they are set; when they are not (an app started from a desktop shortcut does not get a terminal's variables), the proxy configured in the operating system is used (Windows system proxy, macOS network proxy). The built-in engine's requests and the outside clients that are switched on take the same route, and the settings page shows the address in use. The system setting is not polled on a timer: it is read again whenever something is about to go out (a message, a provider test) and the last look is more than half a minute old, so an idle app does nothing in the background. Each provider can still be set to connect directly or through a proxy of its own.

## Footprint

By default Super Codex runs nothing but itself: the desktop window (Electron's four processes) and one server process. The figures below are from a Windows 10 machine with a 4K display at 200% scaling, window open and idle on a conversation (`npm run footprint` measures it on your computer):

| State | Processes | Working set | Private memory |
|---|---|---|---|
| Before, after pressing Refresh on the "Official login" page (every CLI left running) | 21 | 1864 MB | 2090 MB |
| Before, just started (every start launched the Codex CLI) | 8 | 677 MB | 397 MB |
| Now, window open | 6 | about 560 MB | about 311 MB |
| Now, one minute after closing to the tray | 5 | about 439 MB | about 266 MB |

The first row is what was actually found running: one press on Refresh, and the processes of Codex, Gemini CLI, Kimi Code, opencode and Qwen Code stayed for good — about 1.27 GB of working set for them alone. None of them is started by default any more.

What was done:

- **No outside client is started by default**, and one that is switched on runs only while it is used (see "Outside clients" above).
- **The server is built ahead of time** into JavaScript (`server-dist`) instead of converting two hundred TypeScript files at every start; packages only some people need — the Anthropic SDK, the MCP protocol library, the QR-code drawing — are loaded the first time they are used. The server process went from about 118 MB to about 73 MB of private memory.
- **The window is released in the tray**: with "Close to tray" on, a window that has been hidden for a minute is let go (the server keeps running, phones stay connected) and rebuilt when you open it again, with your drafts and current session.
- **Nothing happens in the background while idle**: no program is started every minute to ask for the system proxy any more, and an idle window has no animation running.

What remains is mostly Electron / Chromium itself (the window, graphics and network processes; on a 4K display the graphics process alone is about 100 MB). To go lower, skip the desktop window: run `npm start` and open <http://localhost:4680> in a browser you already have open — that adds a single server process.

## Data and security

- Everything is kept in `~/.super-codex` (sessions, settings, providers, usage records). API keys are stored in plain text in `providers.json` on this machine.
- There is no operating-system sandbox: permission modes intercept and confirm at the harness level. Keep **Full access** for tasks you trust.
- Any non-local access requires pairing; every request checks `Host` and `Origin` to block DNS rebinding and cross-site requests.
- With Anthropic's official endpoint, recent Claude models use server-side refusal fallbacks (`fallbacks`) by default; turn that off in the provider's advanced options.

## Development

```bash
npm run dev
```

Starts the server (restarting on change) and the Vite dev server.

Build only the server (`server-dist`), or look at what the desktop app costs right now (it opens a desktop window, measures, and closes it again; `--home <dir>` uses a data folder of its own):

```bash
npm run build:server
```

```bash
npm run footprint
```

```bash
npm test
```

```bash
npm run typecheck
```

Without an API key, a scripted mock provider lets you try the whole flow:

```bash
node scripts/mock-provider.ts --port 4999
```

Then add a provider pointing at `http://127.0.0.1:4999/v1` (any key).

Google's generateContent endpoint and xAI's API validate a request's body before its key, so the request shapes the built-in engine produces can be checked against them without an account (nothing is generated or billed):

```bash
node scripts/check-live-schema.ts
```

The phone flow (pairing, reading the conversation, sending a message, stopping) can be run automatically in the browser engines phones really use — WebKit (every browser on an iPhone) and Gecko (Firefox for Android); the head of the script says how:

```bash
node scripts/phone-check.mjs --url http://<this computer's LAN address>:4680 --code <pairing code> --engine webkit
```

To work out a compatibility problem with a relay or a CLI, the raw traffic can be written to a file (request headers and keys are never written):

| Environment variable | What is recorded |
|---|---|
| `SUPER_CODEX_API_TRACE=<file>` | The built-in engine's requests to providers (URL and a shortened body) and every stream event received |
| `SUPER_CODEX_RPC_TRACE=<file>` | Every JSON-RPC message exchanged with the outside clients (Codex and the ACP ones) |
| `SUPER_CODEX_SERVER=sources` | Run the TypeScript sources even when a build is there (`built` does the opposite) |

## Known limitations

- Direct ChatGPT plan usage follows the Responses API preview, including streaming and local tools. Account access and usage limits are set by ChatGPT. [Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- Outside clients depend on each CLI's own protocol; CLI updates may need a follow-up here. Versions they have actually been run against: Codex 0.170, Claude Code 2.1, Kimi Code 2.7, opencode 2.2, Gemini CLI 0.70, Qwen Code 0.28.
- Gemini CLI refuses to switch to its auto-approving modes in a folder it does not trust; it then keeps asking before each step, and under "Full access" / "Auto" Super Codex answers for you, with the same result.
- When a conversation continues with another agent and cannot be resumed natively (across vendors, or when the original session is gone), the new model receives a text record of the earlier turns rather than its own memory of them; for very long conversations only the most recent part is kept.
- Remote MCP servers are authenticated with request headers only; OAuth sign-in flows are not supported yet.
- Dictation needs a secure context (localhost or HTTPS). The browser's speech recognition is used where it exists; where it does not (the desktop app, for one), the recording is transcribed by a configured OpenAI-compatible provider (`/audio/transcriptions`), which you can pick in Settings.
- The Shell tool is not a full interactive terminal: commands run with standard input closed; ask the agent to start long-running programs in the background.
