# Providers and ACP

Codex, Claude Code, Antigravity and OpenCode appear under **Recommended** on the Agents page. The other built-in agents, local servers, API providers and existing connectors stay available in their usual groups.

OpenCode (`opencode acp`) and Antigravity (`agy acp`) are built-in ACP providers using their own logins. Existing OpenCode command line connectors remain usable; they are not rewritten or deleted.

## Add an ACP agent

1. Install and sign in to the agent using its own instructions.
2. In Agents, choose **Add provider**, then **ACP agent**.
3. Enter the executable and the arguments that start its ACP server. For example, `opencode` with `acp`, or `gemini` with `--experimental-acp`. An absolute executable path works too.
4. Choose **Test**, then **Add**.

Test initializes a connection and opens a session to discover models, without sending a prompt. Model choices appear in Lunchbox's existing model picker. Agents bring their own sign-in, model access and tools. Any installed command implementing ACP can be configured; this is a local command integration, not a managed installer or a registry browser.

Automatic negotiation tries ACP v2 preview first and restarts with ACP v1 if initialization cannot negotiate v2. You can force a version in the provider form. The prompt is sent only after initialization succeeds; a failed prompt is never replayed as part of protocol fallback.

Native sessions are resumed when the agent advertises support. Otherwise Lunchbox sends the room context to a fresh session for each turn. A disappeared session follows Lunchbox's existing fresh-session recovery path.

ACP text, plans, file changes, commands and reported usage feed the existing room, Pool and Savings views. ACP v2 acknowledges prompts before work finishes; Lunchbox waits for the session's idle state. Repeated message snapshots replace their prior content. A reported context size is not counted as consumed tokens. Cost is recorded only when reported in USD, and cumulative session cost is counted once. Failed turns retain partial output and reported cost.

Plan refuses mutations. Ask uses the existing permission cards. Auto permits file edits within the room's real folder; unknown or outside changes ask. ACP v1 client file and terminal requests use these rules too. Full access follows the existing full-access behavior. As with the existing command line providers, these permissions depend on the agent honoring ACP; the client is not an operating system sandbox. Stop cancels the turn and cleans up its process tree and client terminals.

## Usage limits and resume

Pool keeps Lunchbox's existing layout. The existing Claude, Codex, Grok and Gemini readers are retained. OpenCode Go limits use the active Go subscription key from the agent's own auth file or read-only OpenCode 2 database. Self-hosted Console credentials are not sent to OpenCode's public usage endpoint. Antigravity limits use `agy usage --json`; the CLI must support that command and the account must expose quotas. API-key sign-ins may have no subscription windows to report.

OpenCode Go windows apply only to `opencode-go/` models. Antigravity's Gemini and Claude/GPT pools are separate. Failed probes preserve the previous snapshot and its timestamp for up to 30 minutes, marked stale. Stale readings do not extend a quota block. Reads respect Settings → Plan limits, and credentials stay in the main process.

When nobody can continue after a quota failure, the room retains its interrupted task and access mode until an agent's reset. It checks again after system sleep and app restart. Stop, a new message, archiving the room, or disabling **Resume after usage resets** cancels the pending retry. An agent that is disabled, missing or over its daily budget will not be started by a retry. Existing handoffs to an available agent continue immediately. Side-by-side slots and borrowed subagent calls do not start detached retries.

A completed checklist stays with its answer and retires from the active plan when the next request arrives. Library, Flows, Browser and Workshop are in the **More** menu in the sidebar, with Pool in the footer above Agents; their keyboard shortcuts and command-palette entries remain available.

## Backend provenance

The backend adaptations are based on [T3 Code](https://github.com/pingdotgg/t3code/tree/8900edf8aec57ebcfd35e770f7738d0a76a0585f), revision `8900edf8aec57ebcfd35e770f7738d0a76a0585f`:

- `packages/provider-acp/src/server/clientPolicy.ts`: changed-path extraction and symlink-aware permission checks.
- `packages/provider-acp/src/server/clientTerminals.ts`: terminal cleanup, output limits and UTF-8 truncation.
- `packages/provider-core/src/server/usageLimits.ts`: bounded preservation of good quota snapshots after a failed probe.
- `packages/provider-opencode/src/server/usageLimits.ts`: active Go credentials, origin checks, endpoint and quota windows.
- `apps/server/src/provider/antigravityUsageLimits.ts` and `packages/shared/src/usageLimits.ts`: CLI quota parsing and model-family scoping.

T3's Effect services are adapted to Lunchbox's Node/Electron services and shared types. The transport uses the official ACP SDK. No T3 frontend components are copied. T3's MIT notice is included in [licenses/t3code.txt](../licenses/t3code.txt).
