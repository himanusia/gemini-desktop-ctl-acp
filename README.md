# gemini-desktop-ctl-acp

Standalone **Agent Client Protocol (ACP)** JSON-RPC 2.0 stdio plugin for `gemini-desktop-ctl`, with **persistent session resume** across restarts.

Connects the macOS Gemini Desktop app to ACP-compatible clients such as **Orca Native Chat UI**.

## Features

- Standard ACP JSON-RPC 2.0 over stdio: `initialize`, `authenticate`, `session/new`, `session/list`, `session/load`, `session/prompt`, `session/cancel`, and `session/update` notifications.
- **Persistent session resume:** Saves `sessionId -> Gemini Desktop chatTitle` mappings in `~/.config/gemini-desktop-ctl/acp-sessions.json` so sessions survive Orca or process restarts.
- `session/load` automatically switches Gemini Desktop to the saved tab and replays the latest assistant reply back to the ACP client.
- `session/list` merges saved ACP sessions with live Gemini Desktop sidebar sessions so you can resume existing desktop chats too.

## Install

```bash
git clone https://github.com/himanusia/gemini-desktop-ctl-acp.git
ln -sf "$(pwd)/gemini-desktop-ctl-acp/bin/gemini-desktop-ctl-acp.mjs" ~/.local/bin/gemini-desktop-ctl-acp
```

Verify discovery and connectivity:

```bash
gemini-desktop-ctl plugins
gemini-desktop-ctl acp --check
```

## Using in Orca Native Chat UI

Open **Settings → Agents** in Orca, select an ACP-backed agent slot (such as **Hermes**), and set **Command** to:

```text
~/.local/bin/gemini-desktop-ctl-acp
```

## Test

```bash
npm test
```

## License

MIT
