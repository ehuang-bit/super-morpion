# Super Morpion — guide for working on the code

Online Ultimate Tic-Tac-Toe (1v1, 2v2, bot, daily puzzle, tournaments).
Live: https://super-morpion.vercel.app/ (the Netlify URL in the README is the old host).

## Commands

```bash
npm install
npm test            # vitest, ~120 tests, all in *.test.ts next to the code
npm run typecheck   # tsc --noEmit
npm run build       # vite build → dist/
npm run dev         # front only; open http://localhost:5173/?demo for a fake in-memory backend
```

Windows: clone with `git -c core.longpaths=true clone ...`; very deep folders break esbuild's install (260-char path limit).

## Architecture in one picture

```
src/ (React SPA)  ──fetch /api/game/*──▶  api/game.ts (Vercel) or netlify/functions/game.mts (legacy)
   │                                            │
   │                                   server/gameHandler.ts  (ONE big router, all routes, SQL)
   │                                            │
   └──────── both import ─────────▶  shared/  (pure logic, no I/O, fully tested)
                                               └─ Postgres (Neon) via server/db.ts
```

- **Hosting**: Vercel Functions + Neon Postgres. `vercel.json` rewrites `/api/game/:path*` to `api/game.ts?__subpath=…`. `netlify.toml` + `netlify/functions/game.mts` are leftovers that call the same handler.
- **No websockets**: the client polls `GET /rooms/:code/state?version=N` (adaptive delay in `useOnlineGame.ts`). Every room write bumps a `version`; rooms are stored as one JSONB blob (`rooms.state_json`) and updated in a transaction with `SELECT … FOR UPDATE`.
- **Server-authoritative but optimistic**: the client applies a move locally with the same `shared/gameEngine.ts`, then the server validates and returns the canonical snapshot.

## Where things live

| To change… | Edit |
| --- | --- |
| Game rules (81 cells, send-to board, free move, wins) | `shared/gameEngine.ts` |
| Room lifecycle: join, moves, clocks, 25 s/move timeout, abandon, rematch, 2v2 seats, emotes, rating applied at end | `shared/onlineRoomLogic.ts` |
| Rating system (Elo, K-factor, tiers, pre-match stakes) | `shared/elo.ts` — tunables are the constants at the top |
| Shared API types (RoomSnapshot, LeaderboardEntry…) and constants (time controls, move limit) | `shared/protocol.ts` |
| Bot AI (levels 1–10, adaptive progression) | `shared/botEngine.ts` |
| Tournaments (4/8/16 bracket) | `shared/tournamentLogic.ts` + `/tournaments` routes in the handler |
| Daily login streak | `shared/streak.ts` |
| HTTP routes, SQL, auth (scrypt passwords, Firebase ID-token check via `jose`) | `server/gameHandler.ts` (find `subPath ===` / `roomMatch`) |
| Client ↔ server sync, matchmaking, sounds on events | `src/hooks/useOnlineGame.ts` (rooms), `useTournament.ts`, `useAuth.ts` |
| Top-level screens / tab routing | `src/App.tsx` (`activeTab` switch) + `src/components/Sidebar.tsx` (`NavTab`) |
| Board rendering | `GlobalBoard.tsx` → `SubBoard.tsx` → `Symbols.tsx`, FX in `BoardFx.tsx` |
| In-game screen | `src/components/PlayWorkspace.tsx`, `PlayerBar.tsx`, `TurnTimer.tsx` |
| Themes (colour palettes) | `src/types/theme.ts` (list) + `src/index.css` (`:root[data-theme='…']` CSS variables) |
| Board prefs (piece style, material, corners) | `src/types/boardPrefs.ts`, `CustomizeView.tsx` |
| Local persistence | `src/utils/storage.ts` (localStorage keys prefixed `sm_`) |
| Dev fake server | `src/dev/demoBackend.ts` (mirrors the handler's routes; no tournaments) |

## Conventions

- Code comments and most UI text are **French**. User-visible strings are partly translated:
  `src/i18n/fr.ts` is the source dictionary; every key must exist in all 11 locales
  (`localesA.ts`: en zh de es it, `localesB.ts`: hu ar hi pl pt) or `translations.test.ts` fails.
  Many components still hardcode French strings; only ~11 of 33 use `useI18n()`.
- `shared/` must stay pure (no DOM, no DB). Import it as `@shared/...` from `src/`, and with relative `../shared/x.js` paths from `server/`.
- Put new game logic in `shared/` with a test, then call it from the handler and the demo backend.
- Styling: Tailwind + CSS variables (`var(--text-primary)`, `var(--bg-surface)`…), Framer Motion for animation.

## Database

- Tables: `rooms`, `elo_profiles`, `match_history`, `users`, `auth_sessions`, `matchmaking_queue`, `tournaments`.
- The SQL files in `netlify/database/migrations/` only ran automatically on Netlify. On Vercel/Neon they are **not** applied automatically: run new SQL by hand on Neon. Created at runtime instead (`ensure…` in the handler): `tournaments`, an email index, and the per-mode rating columns (`ensureRatingSchema`). Prefer that pattern for new columns.
- `elo_profiles.rd` / `volatility` are leftover Glicko-2 columns: still written, no longer used.

## Rating system (current)

Classic Elo: `delta = round(K × (score − expected))`, `expected = 1 / (1 + 10^((opp − me)/400))`.
K = 40 for games 0–9 (provisional), 32 for games 10–29, 24 after that. Start 300, floor 100.
Two new players at 300 → ±20.

Every player has a **global Elo** (columns of `elo_profiles`; it sets the title/tier, leaderboard and chart) and one **Elo per time control** (`EloProfile.modes.unlimited|rapid|blitz`, stored in `elo_profiles.mode_ratings` JSONB). A rated game updates both, each with its own K. In a room, `RoomPlayer.modeElo` and `eloStakes` use the room's time-control Elo; `RoomPlayer.elo`/`tier` are global. `EloMatchDelta` top-level fields are global, `.mode` holds the time-control change. Matchmaking pairs by the time-control Elo.
 Tiers: Novice <400, Apprenti 400, Tacticien 500 (average), Stratège 650, Maître 800 (very good), Grand Maître 950, Souverain 1100. Bot levels 1–10 use the same scale (250 → 1100). Only 1v1 games count; 2v2 games are unrated; games where a player never moved are aborted (no change).
