# Working on Moji

Moji is a real-time multiplayer party game: each player gets a secret prompt, builds an emoji
clue for it, and everyone races to guess each other's clues. Setup, scripts, and stack live in
`README.md` — this file records the things that aren't obvious from reading the code, so any
machine (or any session) starts with the same context.

## Design invariants

Break these only on purpose.

- **Nothing a client sends is trusted, and the event types don't make it so.** The shared event
  types describe what *our* client sends; they vanish at runtime and the socket is open to anyone.
  Every client→server payload goes through a parser in `server/src/realtime/validate.ts` before
  it reaches a command, and every handler goes through `handle()` in `realtime/handlers.ts`, which
  never lets a throw escape (Socket.IO doesn't catch listener errors, and one escaped throw used to
  exit the process). A new event needs both. Whatever a payload stores in room state is sent to
  every player, so an unchecked field is a way to crash their browsers or multiply bandwidth. Hence
  avatars come only from the shared `AVATARS` list, guesses stop at `MAX_GUESS_LENGTH`, and
  messages over 16 KB are dropped by Socket.IO (`maxHttpBufferSize`).
- **Capacity is bounded on purpose.** A room seats 12 players and 8 spectators (`Room.ts`), the
  process holds at most 300 rooms (`RoomManager.MAX_ROOMS`), rooms with no player action for an
  hour are swept, and a client may join 30 times a minute and create 10 rooms per 10 minutes
  (`handlers.ts`). A socket may send 100 in-room commands per 10 seconds, since most of them push
  state to every seat, and `/r/:code` stops revealing whether a room is live after 60 lookups a
  minute, so it can't be used to walk codes around the join limit. Clients are told apart by
  `cf-connecting-ip` (IPv6 by its /64, which is what one client controls), which only works because
  production is reachable solely through the Cloudflare Tunnel. The server logs which key source
  it is using: if production ever logs `socket address`, every visitor shares one limit. One
  socket is one player: joining elsewhere removes the socket's previous seat (after the new join
  succeeds), and leaving drops the socket's broadcast channel. Solo rooms can't be joined by code.
- **A reconnect is a new socket, so the client must rejoin.** The server binds players to
  sockets, and Socket.IO reconnects on a new socket id that has no binding: until it rejoins it
  gets no `room:state` and every command fails. `useGame` re-sends `room:join` with the stored
  code and token on every connect after the first, and if the room is gone it says so and returns
  to the landing page. Server-side, a late `disconnect` from a socket the player has already
  replaced is ignored, and resuming a seat drops the old socket's binding. Early finish
  (everyone built / everyone solved) counts only connected players who haven't solved, and
  re-checks when someone actually leaves, not when they blip: a brief drop must not cost anyone
  their clue or their guess.
- **One seat, newest tab wins.** All tabs of a browser share one session token, so a second tab
  opening the room resumes the same seat. The server moves the seat to the newest socket and sends
  `session:replaced` to the one it took it from. That tab shows "open in another tab" with a
  **Play here** button, and must never rejoin on its own, or two tabs would trade the seat back
  and forth. A tab that leaves while replaced must not clear the shared token. A returning player
  whose seat was already given up (away past the grace period) gets `newSeat: true` on the join
  ack, and the client says so: their old points don't carry over.
- **Countdowns use the server's clock.** `deadlineTs` is server time and devices drift, so every
  `RoomView` carries `serverNow` and the client counts down with `serverNow()` from `clock.ts`.
  Never compare a deadline with `Date.now()`.
- **Every command failure reaches the player.** `useGame` routes each command's rejection to the
  app banner (the server's own message, or "didn't answer" after 10 s). A guess the server turns
  away comes back as a result with a `reason`, shown inline. The Create screen runs the shared
  clue rules live, so a clue the server would refuse says why before submit.
- **The database's content is reconciled with the code's on every boot** (`db/seedDatabase.ts`),
  in one transaction under an advisory lock. New prompts are inserted; existing ones get the code's
  difficulty, popularity and aliases; prompts the code no longer has are **retired**, never
  deleted (game history references them), and come back if re-added. Blocklist rows are left
  alone. A boot logs what changed (`inserted / updated / retired / restored`): a large `retired`
  number after a content edit means a pack or answer was renamed, which retires the old row and
  inserts a new one.
- **The server is authoritative.** Everything sent to clients goes through the role-filtered
  serializer in `packages/server/src/realtime/serialize.ts`, so a clue's answer is physically
  absent from the payload of anyone not entitled to it — that is the author, anyone who has
  already solved it, and everyone once the clue resolves. Any new field on a clue/room needs a
  decision in that file.
- **Live room state is in memory, behind a seam.** `packages/server/src/rooms/RoomStore.ts` is where
  rooms are looked up, so keep room access behind it. It stores live `Room` objects, phase timers
  included, so it is *not* a drop-in point for Redis: scaling past one process would mean routing a
  room's players to the process that owns it (sticky routing), not swapping the store.
- **Scoring is pure and config-driven.** `packages/shared/src/scoring.ts` — the state machine
  hard-codes no constants. Guesser points decay linearly 1000 → 150 across the guess window.
  **Author points are time-weighted per solver:** each solve pays `100 + 150 × (howLongItTook /
  window)`, summed. Both dials matter — the author wants everyone to get there, but not instantly.
  This replaced a flat 130-per-solver rate, under which the most literal clue you could build
  (🦁👑) was strictly optimal — the same "type the answer as a picture" failure that
  `docs/content-guidelines.md` rejects whole categories for. It is deliberately monotonic in *both*
  solvers and time, so a solve never costs you anything; that is what the older "Goldilocks" curve
  got wrong when it zeroed out clues after players had done the work.
- **Prompt swaps cost score** (`RoomConfig.reshuffleCost`, default 150, charged in
  `Room.reshufflePrompt`). Free swaps let a player fish for the prompt that is easiest to clue
  literally, which pulls against the author curve above. The charge is *not* floored at zero — a
  floor would make the first swap of a game free, and that is exactly the swap worth taxing.
- **Emoji validation runs on both sides.** `packages/shared/src/emoji-rules.ts` is enforced in the
  client for instant feedback *and* on the server as the authoritative backstop against pasted or
  tampered input. 1–10 emoji; no number emoji when the answer contains a digit; no spelling out
  the answer.
- **Letter hints are computed server-side and pushed one step at a time.**
  `shared/hints.ts` plans which letters drop when; `Room` ticks the schedule and emits `clue:hint`
  with the mask as it currently stands. The plan and the answer never leave the server, and the
  reveal fraction is floored so the mask can never become the answer. The fraction is **0.4**: at
  the original 0.75 a short answer was gutted (`Jaws` finished as `J_ws`) and the back half of
  every clue turned into hangman. Raising it again means re-checking short answers, not long ones.
- **The solvers' side channel ships under the answer's own rule.** Once you solve a clue you get
  its answer, a chat with the other people who know it (`clue:chat` → `chat:new`), and a bump that
  pays the author. `serialize.ts` derives `clueChat` visibility from the same flag as
  `activeClue.answer`, so the two cannot drift: chat is unfiltered player writing that routinely
  contains the answer, and it is fanned out **per-socket** from `RoomManager.onChat`, never
  `toRoom`. If you add a way to see chat, you are adding a way to see the answer.
- **The server rewrites the HTML shell before serving it.** A room link pasted into a group chat
  is this game's only marketing surface, so `/r/:code` stamps live Open Graph tags (including the
  player count) into `index.html` via `server/src/realtime/og.ts`, and `/` gets origin-corrected
  ones. The routes live in `server/src/realtime/clientShell.ts`, and `clientShell.test.ts` checks
  which path gets which card. Three things this depends on, all easy to undo by accident:
  `express.static` is mounted with `index: false` (otherwise `/` is answered by the static file and
  never reaches the handler), the `/r/:code` route is registered *before* the catch-all, and the
  catch-all is Express 5's `/{*splat}`, not `/*splat`, which doesn't match `/` itself. `og:url`/`og:image` are
  built from `PUBLIC_ORIGIN`, so a domain move needs no code change — but the literals in
  `index.html` are the fallback for anything serving that file directly, so keep them on production.
  The room card is sent `Cache-Control: no-store`: a CDN holding "4 players waiting" for a room that
  ended an hour ago is worse than no card at all.
- **Numbers shown to the public must be real, and must be optional.** The landing page counter reads
  `GET /api/stats` (`server/src/stats.ts`), which is derived from `games.clues_guessed` — written in
  the same fire-and-forget insert as the rest of the game record. Every field is nullable and the
  query never throws: a database that is down yields nulls and the client renders nothing. It
  renders nothing at zero, too. That slot previously held a hardcoded `128,402`, and a fake number
  on a public site is the kind of detail that turns a launch thread into a thread about the author.
- **A pack is a hint, not a boundary.** The pack name is on screen while people race, so it is the
  one free hint every guesser gets, and its job is to *narrow scope* — nothing more. Packs are
  therefore the leaf `category` (17 of them, registry in `PACKS`), not the four umbrellas, which are
  now just lobby headings: "Stories" spanning nursery rhymes to *Crime and Punishment* narrowed
  nothing. A title being reachable from two packs is fine and expected — *Twister* is a disaster
  film and a party game, *Bohemian Rhapsody* is a song and a biopic. Do **not** add rules to keep
  packs disjoint. The single thing that actually breaks a round is the same answer being dealt
  twice *within one round*, so `seedData.ts` dedupes each pack by answer and `content/packs.test.ts`
  asserts the result. Reject a pack for being uselessly wide, not for overlapping its neighbour.
- **Pack labels are per-clue, never per-round.** `RoomConfig.packMode` is `'shared'` (one pack for
  the round) or `'mixed'` (every player draws from a *different* pack — 3 rounds × 4 players touches
  12 packs instead of 3; `packSlug` is ignored there). Under `'mixed'` there is no round pack, so
  `RoomView.category` is **null** and reading it is a bug: use `yourCategory` (the pack YOUR prompt
  came from — Prompt/Create screens) and `activeClue.category` (the pack THAT CLUE came from — the
  Guess screen). Both are also correct under `'shared'`, where they equal the round pack, so there
  is one code path and no mode branch — write new pack-facing UI against them and it works in both.
  The failure this prevents is quiet: `view.category` on the Guess screen renders fine, and shows a
  guesser their *own* pack as the hint for someone else's clue. Same rule server-side —
  `Room.reshufflePrompt` draws from `assignmentCategories.get(playerId)`, not `this.category`, or a
  swap moves you into a pack your guessers were never told about.
- **The solo bot is a headless client, not a privileged one.** `RoomConfig.mode: 'solo'` puts one
  bot in the room (`RoomManager.createSoloRoom`, started on join — no lobby). `BotDriver` is fed
  `serializeRoomFor(snapshot, botId)` — the *same* payload a browser gets — and acts only through
  `Room`'s guarded commands. It therefore cannot see the answer to a human's clue and has to
  actually guess (`bots/brain.ts`: IDF-weighted emoji overlap against its own clue library, scoped
  to the clue's pack). Two consequences to preserve. **One:** never hand the driver a snapshot, a
  `Room` reference for reading, or an answer — the moment you do, the bot cheats and the mode stops
  being a live test of the serializer. **Two:** its confidence sets its *solve time*, not just its
  answer, which is what makes it enforce the author curve — a literal clue is cracked early and pays
  little. A bot that knew the answer and waited a random interval would score the same and prove
  nothing. Its driver only ever acts on a timer, so `onStateChange` can't re-enter mid-mutation.
- **Solo content is a closed set, both ways.** The bot needs a hand-written clue to author for its
  own prompt *and* the human's prompt in its index to have a chance of guessing, so solo rounds deal
  only `isBotPlayable` prompts from `soloPackSlugs()` (`content/solo.ts`), and a prompt swap is
  filtered the same way. Adding a solo pack means authoring ~24+ clues for it, not flipping a flag;
  `content/bot-clues.test.ts` holds the floor. Bot solves are **excluded from `cluesGuessed`** — that
  number is summed into the public landing-page counter, and a bot padding it makes it the fiction
  the counter was written to replace.
- **Game phases:** LOBBY → ROUND_INTRO → PROMPT_ASSIGNMENT → CLUE_CREATION → CLUE_REVEAL →
  GUESSING → CLUE_SCORING → ROUND_RESULTS → GAME_RESULTS → ROOM_CLOSED (`packages/shared/src/types.ts`).
- **Defaults:** 3 rounds, 60s clue creation, 30s guessing, 3 prompt swaps at 150 points each,
  `packMode: 'shared'`, `mode: 'party'` (`DEFAULT_ROOM_CONFIG`). Three rounds is a playtest-tuned
  choice for snappier first games; the host can raise it. Solo overrides to 2 rounds and 45s clue
  creation (`SOLO_ROOM_CONFIG`) — about four minutes, because it exists to be played once by
  somebody deciding in the first thirty seconds whether to keep going.

## Design system

The UI follows `docs/design-system.md` (reconstructed from the code in November 2026; the original
design handoff is lost). Use its tokens and components rather than raw hex or one-off values, and
pick an accent by its role (lime go, pink you/selection, cyan prompts/info, gold score, mint
success, coral error, orange warning). Its **Known drift** list is the code not yet following it.

## Content

Prompts and packs are documented in [`docs/content-guidelines.md`](docs/content-guidelines.md).
Read that before adding prompts or proposing a new category — the bar for what makes a *good*
prompt is the whole game, and it is not obvious from the data file.

## Status

The first playtest went well (August 2026). Current work: fixing bugs surfaced in play, and
adding content.

**Solo mode shipped (September 2026)** — one human vs `Mojibot`, reachable from the landing page or
directly at `/solo`, built so the game is playable by someone who has nobody to play with (a
portfolio reader, a first-time visitor). See the two bot invariants above. It ships with 102
hand-written clue sets across three packs (Disney, Fairy Tales & Rhymes, Children's Movies), two
variants each; the variants are not decoration, they widen the vocabulary the bot can recognise a
human reaching for.

The pack split (August 2026) went from 4 umbrellas to 17 packs, and added **Songs** (77) and
**Toys & Board Games** (57) to broaden Pop Culture past Disney + superheroes. The two thinnest
packs were topped up in December 2026: **Stage & Musicals** 26 → 56 (Shakespeare, the big musicals,
classic plays) and **Best Picture** 30 → 52, mostly winners already in Drama/Action Movies. Every
pack now clears a full 8-player, 3-round table (24 distinct prompts) with room to spare;
`content/packs.test.ts` fails if any pack drops under 24, so the fix when it trips is content, not a
lower threshold.

**Bands was sampled and rejected**, by the same logic as FOOD in the content guidelines: band names
split into the trivially literal (Guns N' Roses 🔫🌹, Red Hot Chili Peppers 🌶️, Queen 👑, Coldplay)
and bare proper nouns with no imagery at all. Both halves fail, in opposite directions.

**A prompt can live in more than one pack (since November 2026).** The seeder keys a prompt by
(pack, answer), so the same title in two packs is two rows, one per pack, with no join table. The
four titles dropped in August for want of this (*Twister*, *Bohemian Rhapsody*, *My Little Pony*,
*Care Bears*) were added to their second pack (Toys & Board Games, Songs) in December 2026.

**Mixed pack mode is built** (`packMode`, see the pack-label invariant above). It solves *variety*
— how much of the library a game touches — and leaves the serial playback loop untouched, so it is
orthogonal to Blitz below, which is about *pacing*. The two compose; neither is a substitute for
the other.

A design review after that playtest drove the incentive pass above (time-weighted author points,
paid prompt swaps, the 0.4 hint fraction, the solved state / chat / bump). Two of its larger ideas
are **not** built and are still open: a **Blitz mode** that plays every clue in one shared window
instead of serially, and a **same-prompt voting round** where the whole room clues one prompt and
votes on the best clue. Both are pacing/format changes rather than tuning — the serial playback
loop is ~35s per player per round, so an 8-player game runs about 18 minutes.

## Known gap

The original design doc (`i-want-to-build-dazzling-lemon.md`) and the original design handoff are
**lost** (checked November 2026); there is no copy to recover. This file, `docs/design-system.md`
and the code are the authority. Code comments used to cite the doc's sections (`§3`, `§7`…); those
were replaced with the reasoning itself in v1.3.0 (December 2026). Don't add new citations to
either lost document.

## Public exposure

The repo is **public**, and the live site is linked from the author's résumé, so a stranger reading
the code or opening `/solo` cold is a real audience, not a hypothetical one. Keep secrets out of
the repo, and treat a broken landing page or solo game as more urgent than a rough edge in a room
of friends.

## Shipping changes

- **`main` takes merges only, and only green ones.** Branch protection requires the CI job
  `Typecheck, test, build` and applies to admins, so a direct push to `main` is rejected. Work on a
  branch and merge through a PR. The job name is deliberately free of the Node version; if you
  rename it, change the branch protection rule in the same breath, or every PR waits forever on a
  check that no longer runs.
- **One Node version, in two places.** `.nvmrc` drives CI (`node-version-file`) and local `nvm use`;
  the Dockerfile's `node:<major>-alpine` can't read it. Bump them together. Production moved
  20 → 24 in November 2026, when 20 was past end of life.
- **TypeScript is 7, the native compiler** (since v1.4.0). `tsc` is a Go binary from a
  per-platform optional dependency, statically linked, so it runs on the Alpine build stage too.
  7.0 has no programmatic API, so a tool that imports `typescript` (typescript-eslint, a webpack
  loader) won't work with it yet; nothing in the tree does today. Editors need the TypeScript
  native-preview extension to check with the same compiler as CI.
- **Dependency install scripts are off.** npm on current Node 24 skips them unless
  `package.json` → `allowScripts` approves the package. The only ones in the tree are esbuild's
  postinstall (three copies), which just verifies a binary that already arrives through esbuild's
  platform-specific optional dependency, so they are explicitly denied (`"esbuild": false`). When
  you add a dependency, read the end of `npm install` output: npm lists any script it skipped, and
  only warns. If the package needs it (native builds, binary downloads), approve it by name with
  `npm install-scripts approve <pkg>` and say why in the commit.
- **CI is the test bed for dependency changes.** Lockfile-only updates (`npm install
  --package-lock-only`, `npm audit fix --package-lock-only`) plus a CI run avoid a local
  `node_modules` entirely.
- **Known, accepted audit findings:** four moderate advisories in drizzle-kit's deprecated
  `@esbuild-kit/*` → `esbuild` chain. The esbuild advisory covers its dev server, which drizzle-kit
  never starts, and drizzle-kit is a dev-only tool run by hand. npm's suggested "fix" is a downgrade
  to drizzle-kit 0.18. Revisit when drizzle-kit 1.0 is stable. `npm audit --omit=dev` must stay at 0.
- **Every production deploy is a release.**
  1. Bump `version` in the root `package.json` in the PR (semver), using `npm version X.Y.Z
     --no-git-tag-version --workspaces=false` so the lockfile follows.
  2. After merging, tag the merge commit `vX.Y.Z` and run `gh release create vX.Y.Z
     --generate-notes`.
  3. After the production build, `docker tag moji-moji moji-moji:X.Y.Z`. Compose runs the
     untagged `moji-moji` (that is, `:latest`), so a rollback is `docker tag moji-moji:<prev>
     moji-moji:latest && docker compose up -d --no-deps moji`. Keep the last three version images.

  Nothing reads the version at runtime, so a bump alone doesn't need a rebuild.
- **Deploying** is a rebuild of the one image (see `README.md`). Build with `--pull`: without it
  Docker reuses the cached `node:24-alpine`, and Node security releases never reach production.
  Live room state is in memory, so recreating the `moji` container ends games in progress: check
  nobody is playing first.
