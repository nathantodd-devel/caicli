# caicli

Unofficial terminal client for character.ai: a full-screen TUI plus scriptable commands.

```sh
npm install && npm run build
npm link              # optional: puts `cai` on your PATH

cai browser           # opens Chrome with DevTools on :9222; log in to character.ai there
cai login --from-chrome
cai                   # full-screen app
```

## TUI

Sidebar of recent chats, streaming replies, roleplay formatting (`*actions*`, `**bold**`,
"dialogue"), swipes between alternative replies, infinite scroll-back, character search.

| Key | Action |
| --- | --- |
| Enter / Alt+Enter | send / new line |
| ← → (empty input), Alt+← → | swipe between replies (→ past the last generates a new one) |
| Ctrl+R | regenerate latest reply |
| Ctrl+G, or Enter on empty input | let the character continue (it takes another turn) |
| Esc | stop a reply being written |
| Ctrl+X | undo: your last message and every reply after it |
| Ctrl+E (empty input) | edit the latest message; ↑↓ picks another, Enter saves, Esc cancels |
| Ctrl+N | new chat |
| Ctrl+K | search characters (empty = trending) |
| Ctrl+O | character info (`c` there lists all your chats with them) |
| Tab | chat list ↔ composer |
| PgUp/PgDn, Alt+↑↓ | scroll (loads older history) |
| Ctrl+H, or `/help` | help overlay with all shortcuts |

Slash commands: `/new /regen /continue /undo /edit [mine] /chats /export [file] /info /search <q> /reconnect /quit`.

If the chat connection drops, the app reconnects on its own (after 1s, 2s, 5s … up to every 30s) and
reloads the open chat; `/reconnect` retries immediately.

When character.ai is busy it puts visitors in a waiting room. The app shows this in the header with the
estimated wait, checks every 15s, and connects when it's your turn. Keep the waiting room tab open in
Chrome: it holds your place in line.

A reply can be several turns in a row; they stream in under one name header, and the
composer stays locked (Esc stops it) until every turn is finished.

`npm run preview` renders the TUI with mock data (no network) for layout work.
`npm test` runs the protocol tests against a local fake websocket server.

## Commands

```
cai whoami | search <q> | trending | info <id> | recent
cai history <characterId> [--chat <id>] [-n 20]
cai export <characterId> [--chat <id>] [-o chat.md]   # whole chat as Markdown
cai send <characterId> <message> [--chat <id>] [--new]
cai chat <characterId>            # line-based REPL
```

## How it talks to character.ai

Recovered from the web app's bundle and confirmed against its live traffic:

- REST: `https://neo.character.ai/` with `Authorization: Token <token>`. This works from Node.
- Chat: websocket `wss://neo.character.ai/ws/`. Frames are `{command, request_id, payload, origin_id}`:
  `create_chat`, `create_and_generate_turn`, `generate_turn_candidate`, `update_primary_candidate`,
  `generate_turn` (character speaks again, no user message), `abort_generation` (request_id only). Replies are `create_chat_response`, `add_turn`,
  `update_turn` (the full text so far, `is_final` on the last), and `neo_error`, all matched by `request_id`.

Cloudflare rejects websocket upgrades that don't come from a real browser (HTTP 403). So by default
(`--transport auto`) the socket is opened inside a character.ai tab of your own logged-in Chrome over
the DevTools protocol, and frames are relayed. `--transport direct` forces a plain Node socket.
`CAI_DEBUG_WS=1` dumps frames.

The token is stored in `~/.config/caitools/config.json` (mode 600). `CAI_TOKEN` overrides it.
