# CLAUDE.md — Perudo (Liar's Dice) Project Guide

## Project overview

Browser-based Perudo (Liar's Dice) for 2–6 players. Node.js/WebSocket backend, vanilla JS frontend, deployed on Azure (Static Web App + App Service). Cosmos DB for persistence.

- Frontend (Static Web App): `https://icy-hill-04922421e.6.azurestaticapps.net`
- Backend (App Service): `https://dicegame-backend-brgpdrdyh8b9fka2.westus3-01.azurewebsites.net`

## Key files

| File | Purpose |
|---|---|
| `server.js` | HTTP + WebSocket server, static file serving, auth routes |
| `script.js` | All frontend logic (state, rendering, audio, animations) |
| `index.html` | Single-page app shell |
| `styles.css` | All styles including dark mode, mobile, animations |
| `config.js` | Shared config (Cosmos DB, Key Vault, env) |
| `game/PerudoGame.js` | Core game rules and round state |
| `game/GameManager.js` | Room/player management, WebSocket message routing |
| `game/RuleValidator.js` | Bid validation logic |
| `game/RoundState.js` | Per-round state model |
| `game/BotStrategy.js` | Computer-player decision logic (bid/dudo/calza) |
| `game/BotController.js` | Server-side scheduler for every turn the computer plays: computer players, turns that ran out of time, disconnected players |
| `client/invite.js` | Invite-link helpers (ES module): room code in URL, share/copy, saved name |
| `client/reconnect.js` | Retry schedule for dropped connections (ES module) |
| `game/Bid.js` | Bid value object (quantity/face/playerId) |
| `tests/turnTimeouts.test.js` | Unit tests for turn timeouts and disconnected players' turns |
| `tests/perudoGame.test.js` | Unit tests for game logic |
| `tests/gameManager.test.js` | Unit tests for room/player management |
| `tests/websocket.integration.test.js` | Integration tests over live WebSocket |

## Architecture principles

- **Server-authoritative**: All game state lives on the server. The client only renders what the server sends.
- **WebSocket-first**: All gameplay events are WebSocket messages. REST is only used for auth.
- **Room-scoped**: All state (game, chat, players) is scoped to a room code.
- **In-memory rooms**: Room state is held in memory on the backend; Cosmos DB is for persistence (match history, user accounts, chat logs, win/loss stats).

## WebSocket message types (inbound)

| Type | Description |
|---|---|
| `create_room` | Create a new room and join it as host |
| `join` | Join a room (with optional reconnect token or account JWT). `takeOver`: also claim a seat that still looks connected. `resume`: automatic reconnect; same, but replies `resume_failed` instead of joining as a new player |
| `ping` | Client liveness check, answered with `pong` |
| `start_game` | Start the game from the waiting room |
| `bid` | Place a bid |
| `dudo` | Challenge the current bid |
| `calza` | Exact-count call |
| `chat_message` | Send a chat message to the room |
| `join_game` | Spectator explicitly joins as a player |
| `end_game` | End the current game, reset room to waiting state |
| `set_turn_timer` | Switch the 30 s turn timer on or off (`TURN_TIMER_MS`). The server enforces it: at zero the computer plays the turn. State messages carry `turnRemainingMs`, `null` when no timer is running |
| `rematch` | Start a new game in a fresh room with the same players |
| `add_bot` | Add a computer player (waiting room, before the game starts, max 6 seats) |
| `remove_bot` | Remove a computer player (`playerId`; same restrictions as `add_bot`) |
| `reveal_done` | Client closed the reveal modal (`eventId`); bots wait for this before playing on |
| `leave` | Player leaves the room |

## Engineering practices

- **Implement end-to-end** — backend route + broadcast + frontend render + tests, all in one pass.
- **Surgical changes** — touch only what is needed for the requested behavior.
- **Validate immediately** after every edit:
  - `node --check server.js`
  - `node --check script.js` (requires Node >= 22.7 because `script.js` is an ES module; otherwise `node --input-type=module --check < script.js`)
  - `node --check client/invite.js`
  - `node --check client/reconnect.js`
  - `node --check game/PerudoGame.js`
  - `node --check game/GameManager.js`
  - `npm test` → expect **112 passing, 0 failing**
- **Restart backend** after any change to `server.js` or `game/*`, then verify: `Invoke-WebRequest http://localhost:8080/health`
- **Preserve reveal sequencing** — Dudo/Calza next-round visuals are deferred until the reveal modal closes. Do not break this pattern.
- **Preserve reconnect/spectator logic** — reconnect tokens, grace window, and spectator-to-player promotion must remain intact.

## UI/UX conventions

- Clear, non-redundant messaging — no duplicate status text.
- Strong event sequencing consistency (toast → modal → next round).
- Readability/hierarchy over information density.
- Animations: expressive but smooth, no jarring transitions.
- Dark mode supported — always check both themes when touching styles.
- Mobile-first responsive layout — test narrow-phone breakpoints.

## Mobile & responsive

- Viewport meta uses `viewport-fit=cover` — required for `env(safe-area-inset-*)` on iOS.
- Floating buttons (`.room-chat`, `.mobile-play`) use `max(Xpx, calc(Xpx + env(safe-area-inset-*)))` for safe area offsets on all sides.
- Bottom sheet action console padding-bottom accounts for home indicator via `env(safe-area-inset-bottom)`.
- CSS breakpoints: `1160px` (single-column), `840px` (mobile bottom-sheet), `430px` (narrow phone), plus `(max-width: 900px) and (orientation: landscape) and (max-height: 500px)` for landscape.
- Haptic feedback via `haptic(type)` in `script.js` — types: `'selection'` (8ms), `'action'` (20ms), `'critical'` (35-25-35ms), `'open'` (6ms). Uses `navigator.vibrate()` — works on Android, silently ignored on iOS.

## Sound system

- All tones use `playTone(frequency, durationMs, volume, waveType)` via Web Audio API.
- Keep interaction volumes at 0.015–0.025; event cues (dudo, victory) at 0.09–0.22.
- **Square and sawtooth waves are perceptually much louder than triangle/sine at the same gain** — use `triangle` or `sine` for most cues to avoid jarring sounds.

## Testing conventions

- Integration tests use a real in-process WebSocket server (no mocks for the server).
- Unit tests use direct class instantiation.
- New WebSocket message types get an integration test.
- Chat features get moderation/validation test coverage.

## Deployment

- Backend changes deploy via GitHub Actions to Azure App Service.
- Frontend changes deploy via GitHub Actions to Azure Static Web App.
- Do not push to `main` without passing tests.
