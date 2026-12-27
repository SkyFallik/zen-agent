# Zen Agent

Native Zendia-inspired AI agent side panel and universal **ACP (Agent Client Protocol)** bridge for **Zen Browser**.

No browser fork, no third-party browser extensions, no terminal windows, and no manual auth-token workarounds.

<p align="center">
  <img src="./docs/preview.webp" alt="Zen Agent preview" width="840" />
</p>

## Highlights

- **Native Zen Dock (`Split` / `Slide` / `Float`)**: Resizable glass panel mounted directly in Zen's chrome, with right-edge hover auto-hide in `Slide` mode, detached glass card in `Float` mode, toolbar toggle button, and `Alt+E` shortcut.
- **Zero-Console Lifecycle**: Zen silently launches the local bridge in the background on startup (no CMD window on Windows) and shuts it down automatically 20 seconds after Zen closes.
- **Universal ACP CLI Support**: Auto-detects locally installed ACP agents and connects over standard stdio JSON-RPC, with connected account detection, model/mode pickers, and 1-click account switching.
- **Built-in Browser MCP Server**: Exposes 11 native Zen tools (`browser_list_tabs`, `browser_snapshot`, `browser_read_page`, `browser_click`, `browser_type`, `browser_scroll`, `browser_navigate`, `browser_open_tab`, `browser_close_tab`, `browser_focus_tab`, `browser_go_back`) via Zen's `JSWindowActor` (`safeForUntrustedWebProcess: true`), with zero external browser extensions required.
- **Ghost Background Tabs**: Agent-opened pages run as hidden, muted tabs inside your Zen session (keeping your cookies, logins, proxy, and extensions without cluttering your sidebar). A compact bar above the composer lets you inspect (`Show`) or close them in one click.
- **Context & Steering**: Type `@` to mention open tabs, drag tabs onto the dock, right-click any tab (`Mention in Zen Agent`), or right-click selected text on any page (`Ask Zen Agent about selection`). Type while the agent is busy to steer it mid-turn.
- **Persistent Chats & Rich Markdown**: Conversations persist in `~/.zen-agent/sessions.json`. Responses render GFM tables, collapsible tool steps, reasoning blocks, and code blocks with a copy button.

## Supported ACP Agents

| Agent | CLI Command | Auto-Detected |
| --- | --- | --- |
| **Antigravity CLI** | `agy acp --stdio` | Yes |
| **Gemini CLI** | `gemini --acp` | Yes |
| **OpenCode** | `opencode acp` | Yes |
| **Claude Code (ACP)** | `claude-code-acp` | Yes |
| **Codex (ACP)** | `codex-acp` | Yes |

## Architecture

```
Zen Browser (zen-mod)  <-- WebSocket (127.0.0.1 + token) -->  Local Bridge (bridge/)
  ├─ Native Dock (Split / Slide / Float)                         ├─ Serves Panel UI (ui/)
  ├─ Tab & Selection Context Menus + Drag-Drop                   ├─ Universal ACP Client
  ├─ Ghost Background Tabs + Live Busy Badges                    ├─ Persistent Session Store
  └─ JSWindowActor (DOM snapshot, click, type, scroll)           └─ Built-in Browser MCP Server
```

## Quick Start

Requires **Node.js 22.12+**, **Zen Browser**, and at least one ACP-compatible CLI agent (such as `agy` or `gemini`).

### Windows

```powershell
git clone https://github.com/SkyFallik/zen-agent.git
cd zen-agent
npm install
npm run build
npm run install:zen
```

Restart Zen Browser and press **`Alt+E`** (or click the **Zen Agent** toolbar button). Zen starts the local bridge silently in the background with no CMD window.

For live bridge logs during development, run `npm start` manually.

### macOS & Linux

```bash
git clone https://github.com/SkyFallik/zen-agent.git
cd zen-agent
npm install
npm run build
chmod +x scripts/install-zen.sh scripts/uninstall-zen.sh
./scripts/install-zen.sh
```

Restart Zen Browser and press **`Alt+E`**. Pass `--autostart` to `./scripts/install-zen.sh` if you also want a macOS LaunchAgent or Linux `systemd --user` service.

> **Linux note:** Use the native `.tar.xz` or system package build of Zen Browser rather than Flatpak, since Flatpak sandboxing blocks Firefox autoconfig files.

## Installing with Sine (Optional)

`zen-agent` works completely standalone without Sine. If you already use [Sine](https://github.com/CosmoCreeper/Sine), this repository includes a root `theme.json` manifest so you can add `SkyFallik/zen-agent` directly in Sine and run the local bridge (`npm run build && npm start`).

## Security Model

- **Role-Separated Secrets & Bridge Verification**: The bridge binds strictly to `127.0.0.1`, validates `Host` and `Origin` headers, and uses separate secrets for Zen chrome (`token`), the panel UI (`uiToken`), and ephemeral per-session MCP calls (`ZEN_AGENT_MCP_TOKEN`). Before opening connections, Zen checks the local server via an HMAC-SHA256 challenge (`/api/auth/verify`) against `token` to guard against an unexpected local listener on port `47123`.
- **Browser Isolation**: Private browsing windows are excluded completely at bootstrap and filtered at the broker. Navigation (`browser_navigate`, `browser_open_tab`) strictly allows `http://` and `https://` URLs with an unprivileged null principal. DOM snapshots never read `input.value` (protecting passwords and autofilled secrets), and `browser_type` refuses password and payment fields.
- **Prompt-Injection Guardrails**: Web page outputs from `zen-browser` are wrapped in explicit `<untrusted_web_content>` boundaries. Only verified `zen-browser` MCP tools are auto-approved with `allow_once` (never blanket `kind: read` or `allow_always`), while `browser_type` with `submit: true` and all local filesystem/terminal actions prompt for confirmation.

## Uninstall

- **Windows:** `npm run uninstall:zen`
- **macOS / Linux:** `./scripts/uninstall-zen.sh`

## License

MIT — see [LICENSE](./LICENSE).
