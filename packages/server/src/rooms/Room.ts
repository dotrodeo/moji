/**
 * A single game room: authoritative state + the game state machine
 * (phases in `RoomState`, shared/types.ts). All mutations funnel through guarded command methods that
 * validate, mutate, bump `version`, and notify via hooks — there is no other
 * way to change room state, which keeps transitions race-free under the
 * per-room single-threaded event loop.
 *
 * Live game logic intentionally lives here behind clear seams; details (timer
 * lengths, scoring curve, prompt dealing) are config/injected so they can be
 * tuned once designs land without restructuring the flow.
 */
import { nanoid } from 'nanoid';
import {
  DEFAULT_ROOM_CONFIG,
  authorPoints,
  bumpAward,
  guesserPoints,
  planHintReveal,
  renderHint,
  anyHasNumber,
  validateClue,
  type ChatMessage,
  type ClueSolve,
  type ConfigureRoomPayload,
  type GamePhase,
  type GuessResult,
  type HintPlan,
  type Pack,
  type Player,
  type PlayerRole,
  type PublicGuess,
  type RoomConfig,
  type ScoreRow,
  type ScoringConfig,
} from '@moji/shared';
import { isCorrectGuess } from '../game/guessMatching.js';
import { env } from '../env.js';
import type { ContentProvider, PromptForPlay } from '../content/ContentProvider.js';
import { promptKey } from '../content/ContentProvider.js';
import { isBotPlayable } from '../content/solo.js';

const MIN_PLAYERS = 2; // design target is 4–10; relaxed for dev/testing
/**
 * Seats per room. Built for 4–10; 12 leaves room for a big table while keeping
 * every pack (24+ prompts) deeper than one round's deal, and bounding what each
 * state push costs, since every push goes to every player.
 */
export const MAX_PLAYERS = 12;
export const MAX_SPECTATORS = 8;
const ROUND_INTRO_MS = 2000; // category banner
const PROMPT_ASSIGNMENT_MS = 3100; // visible secret prompt + 3-2-1-GO (design)
const CLUE_REVEAL_MS = 1500; // brief "get ready" beat before guessing opens
const CLUE_SCORING_MS = 4000; // per-clue reveal/payoff
const ROUND_RESULTS_MS = 10000; // leaderboard auto-advance (design)
const GUESS_MIN_INTERVAL_MS = 500;
const CHAT_MIN_INTERVAL_MS = 400;
const CHAT_MAX_LENGTH = 200;
const CHAT_HISTORY_LIMIT = 100;

export interface RoomHooks {
  onStateChange(room: Room): void;
  onGuess(room: Room, guess: PublicGuess): void;
  /** One more letter of the active clue's answer became visible. */
  onHint(room: Room, hint: string): void;
  /**
   * A solvers'-channel message. `recipientIds` is the audience the Room has
   * already vetted — deliver to exactly those players and no one else.
   */
  onChat(room: Room, message: ChatMessage, recipientIds: string[]): void;
  onClosed(room: Room): void;
}

export interface RoomDeps {
  content: ContentProvider;
  scoring: ScoringConfig;
  rng: () => number;
  hooks: RoomHooks;
}

interface PlayerState extends Player {
  guesserPointsRound: number;
  authorPointsRound: number;
  /** points charged this round for prompt swaps, as a positive number */
  penaltyPointsRound: number;
  lastGuessAt: number;
  lastChatAt: number;
  guessedThisClue: Set<string>; // normalized guesses, reset per clue
}

interface SolveRecord {
  rank: number;
  ms: number;
  points: number;
}

interface ActiveClue {
  authorId: string;
  revealAt: number;
  solveCounter: number;
  solvers: Map<string, SolveRecord>; // guesserId -> solve record
  authorPoints: number | null; // set at CLUE_SCORING
  /** Players who applauded this clue (one bump each). */
  bumps: Set<string>;
  /** Points those bumps have paid the author so far. */
  bumpPoints: number;
  /** The solvers' side channel for this clue, oldest first. */
  chat: ChatMessage[];
  /** Which letters drop when, planned once at the top of the guess window. */
  hint: HintPlan | null;
  /** How many of `hint.order` have been revealed so far. */
  hintShown: number;
}

/** Read-only projection consumed by the role-filtered serializer. */
export interface RoomSnapshot {
  code: string;
  phase: GamePhase;
  version: number;
  deadlineTs: number | null;
  config: RoomConfig;
  packs: Pack[];
  hostId: string;
  roundNumber: number;
  category: { slug: string; name: string } | null;
  players: Player[];
  /** playerId -> their secret answer this round */
  assignments: Map<string, string>;
  /** playerId -> the pack their prompt came from (public; a pack is a hint) */
  assignmentCategories: Map<string, { slug: string; name: string }>;
  submittedAuthorIds: Set<string>;
  /** playerId -> prompt swaps used this round */
  reshufflesUsed: Map<string, number>;
  active: {
    authorId: string;
    authorName: string;
    authorAvatar: string;
    emojis: string[];
    answer: string;
    solvedCount: number;
    eligibleCount: number;
    solves: ClueSolve[];
    /** The pack the active clue's answer came from. */
    category: { slug: string; name: string } | null;
    authorPoints: number | null;
    bumps: Set<string>;
    bumpPoints: number;
    /** Full chat log; the serializer decides who is allowed to see it. */
    chat: ChatMessage[];
    /** Letter blanks as they stand right now; null outside GUESSING. */
    hint: string | null;
  } | null;
  guessFeed: PublicGuess[];
  roundResults: ScoreRow[] | null;
  gameResults: ScoreRow[] | null;
  /** Correct guesses across the whole game (for persistence, not for clients). */
  cluesGuessed: number;
  /** 1 for the room's first game, 2 for its first rematch… (for persistence, not for clients). */
  gameNumber: number;
}

export class Room {
  readonly code: string;
  config: RoomConfig = { ...DEFAULT_ROOM_CONFIG };
  phase: GamePhase = 'LOBBY';
  version = 0;
  deadlineTs: number | null = null;
  hostId = '';
  roundNumber = 0;
  category: { slug: string; name: string } | null = null;
  lastActivityAt = Date.now();

  private players = new Map<string, PlayerState>();
  private assignments = new Map<string, PromptForPlay>();
  /** playerId -> the pack their prompt came from. Per-player because in 'mixed'
   *  mode there is no single round pack; in 'shared' mode every entry is equal
   *  to `this.category`, which keeps every reader on one code path. */
  private assignmentCategories = new Map<string, { slug: string; name: string }>();
  private clues = new Map<string, string[]>(); // authorId -> emojis
  private usedPromptKeys = new Set<string>();
  private reshufflesUsed = new Map<string, number>(); // playerId -> swaps used this round
  private playOrder: string[] = [];
  private playIndex = 0;
  private active: ActiveClue | null = null;
  private guessFeed: PublicGuess[] = [];
  private roundResults: ScoreRow[] | null = null;
  private gameResults: ScoreRow[] | null = null;
  /** Correct guesses this game — persisted, and the number the landing page shows. */
  private cluesGuessed = 0;
  private gameNumber = 0;
  private timer: NodeJS.Timeout | null = null;
  /** Separate from `timer`: hint ticks run *inside* the guess phase. */
  private hintTimer: NodeJS.Timeout | null = null;

  constructor(code: string, private readonly deps: RoomDeps) {
    this.code = code;
  }

  // ── membership ──────────────────────────────────────────────────────────
  addPlayer(displayName: string, role: PlayerRole, avatar = '😎', isBot = false): Player {
    const seated = [...this.players.values()].filter((p) => p.role === role).length;
    if (role === 'player' && seated >= MAX_PLAYERS) throw new Error('This room is full.');
    if (role === 'spectator' && seated >= MAX_SPECTATORS) {
      throw new Error('This room has all the spectators it can take.');
    }
    const id = nanoid();
    // A bot never hosts: the human who opened the room stays in charge of it.
    const isHost = this.players.size === 0 && role === 'player' && !isBot;
    if (isHost) this.hostId = id;
    const player: PlayerState = {
      id,
      displayName,
      avatar,
      isHost,
      isBot,
      role,
      connection: 'CONNECTED',
      ready: false,
      score: 0,
      joinedAt: Date.now(),
      guesserPointsRound: 0,
      authorPointsRound: 0,
      penaltyPointsRound: 0,
      lastGuessAt: 0,
      lastChatAt: 0,
      guessedThisClue: new Set(),
    };
    this.players.set(id, player);
    this.touch();
    this.changed();
    return player;
  }

  hasPlayer(id: string): boolean {
    return this.players.has(id);
  }

  setConnection(id: string, connection: Player['connection']): void {
    const p = this.players.get(id);
    if (!p) return;
    p.connection = connection;
    this.touch();
    this.changed();
  }

  removePlayer(id: string): void {
    const wasHost = this.hostId === id;
    this.players.delete(id);
    // Bots don't keep a room alive. Without this a solo room whose human left
    // would sit in the store with a bot playing to nobody.
    const humans = [...this.players.values()].filter((p) => !p.isBot).length;
    if (this.players.size === 0 || humans === 0) {
      this.close();
      return;
    }
    if (wasHost) this.migrateHost();
    this.changed();
    // Someone actually left (not a blip: a disconnect keeps the seat for a
    // grace period). A phase waiting on "everyone" may be done now.
    if (this.phase === 'GUESSING' && this.active && this.unsolvedGuessers() === 0) {
      this.endGuessing();
    } else if (this.phase === 'CLUE_CREATION' && !this.anyoneStillBuilding()) {
      this.startReveals();
    }
  }

  private migrateHost(): void {
    // Promote the longest-connected active player, the one most likely to still
    // be at the table. If nobody is
    // connected right now, a disconnected human still takes it: their seat is
    // held for the grace period, and a room left pointing at a departed host
    // could never start or rematch again.
    const humans = [...this.players.values()]
      .filter((p) => p.role === 'player' && !p.isBot)
      .sort((a, b) => a.joinedAt - b.joinedAt);
    const candidate = humans.find((p) => p.connection === 'CONNECTED') ?? humans[0];
    if (!candidate) return;
    for (const p of this.players.values()) p.isHost = false;
    candidate.isHost = true;
    this.hostId = candidate.id;
  }

  isEmpty(): boolean {
    return this.players.size === 0;
  }

  // ── commands ────────────────────────────────────────────────────────────
  configure(byPlayerId: string, payload: ConfigureRoomPayload): void {
    this.assertHost(byPlayerId);
    if (this.phase !== 'LOBBY') throw new Error('Can only configure in the lobby.');
    if (payload.rounds !== undefined) this.config.rounds = clamp(payload.rounds, 1, 10);
    if (payload.clueCreationSeconds !== undefined)
      this.config.clueCreationSeconds = clamp(payload.clueCreationSeconds, 20, 180);
    if (payload.guessingSeconds !== undefined)
      this.config.guessingSeconds = clamp(payload.guessingSeconds, 15, 120);
    if (payload.packSlug !== undefined) {
      // '' is "any pack". Any other slug must be one the content can deal from.
      const known = this.deps.content.packs().some((p) => p.slug === payload.packSlug);
      if (payload.packSlug !== '' && !known) {
        throw new Error('Unknown pack.');
      }
      this.config.packSlug = payload.packSlug;
    }
    if (payload.packMode !== undefined) this.config.packMode = payload.packMode;
    if (payload.reshuffles !== undefined) this.config.reshuffles = clamp(payload.reshuffles, 0, 5);
    if (payload.reshuffleCost !== undefined)
      this.config.reshuffleCost = clamp(payload.reshuffleCost, 0, 500);
    this.changed();
  }

  setReady(playerId: string, ready: boolean): void {
    const p = this.players.get(playerId);
    if (!p) throw new Error('Unknown player.');
    if (this.phase !== 'LOBBY') return; // ready only matters pre-game
    p.ready = ready;
    this.touch();
    this.changed();
  }

  start(byPlayerId: string): void {
    this.assertHost(byPlayerId);
    if (this.phase !== 'LOBBY' && this.phase !== 'GAME_RESULTS')
      throw new Error('Game already in progress.');
    const playerCount = [...this.players.values()].filter((p) => p.role === 'player').length;
    if (playerCount < MIN_PLAYERS) throw new Error(`Need at least ${MIN_PLAYERS} players.`);

    // reset for a fresh game / rematch
    for (const p of this.players.values()) {
      p.score = 0;
      p.guesserPointsRound = 0;
      p.authorPointsRound = 0;
      p.penaltyPointsRound = 0;
      p.ready = false;
    }
    this.usedPromptKeys.clear();
    this.roundNumber = 0;
    this.gameResults = null;
    this.cluesGuessed = 0;
    this.gameNumber += 1;
    this.beginRound();
  }

  /**
   * Swap a player's prompt for a different one in the same category.
   *
   * Swaps cost score (`config.reshuffleCost`). Free swaps let a player fish for
   * whichever prompt is easiest to clue literally, which is the same incentive
   * the author-points curve exists to remove — so the two need to agree.
   */
  reshufflePrompt(playerId: string): void {
    if (this.phase !== 'CLUE_CREATION') throw new Error('Not the clue-building phase.');
    const player = this.players.get(playerId);
    if (!player) throw new Error('Unknown player.');
    if (!this.assignments.has(playerId)) throw new Error('You have no prompt this round.');
    if (this.clues.has(playerId)) throw new Error('You already submitted your clue.');
    const used = this.reshufflesUsed.get(playerId) ?? 0;
    if (used >= this.config.reshuffles) {
      throw new Error(
        this.config.reshuffles === 0
          ? 'Prompt swaps are turned off for this game.'
          : `You've used all ${this.config.reshuffles} prompt swaps this round.`,
      );
    }
    // The player's own pack, not the round's: in 'mixed' mode they differ, and
    // a swap must never move you to a pack your guessers weren't told about.
    const ownCategory = this.assignmentCategories.get(playerId);
    if (!ownCategory) throw new Error('No category this round.');

    const replacement = this.deps.content.drawOne(
      ownCategory.slug,
      this.usedPromptKeys, // excludes current assignments + everything used this game
      this.deps.rng,
      // Same restriction as the deal: a swap must not land the player on a
      // prompt the bot has no clue for and cannot recognise.
      this.config.mode === 'solo' ? isBotPlayable : undefined,
    );
    if (!replacement) throw new Error('No more prompts to shuffle to.');

    this.assignments.set(playerId, replacement);
    this.usedPromptKeys.add(promptKey(replacement));
    this.reshufflesUsed.set(playerId, used + 1);
    // Charged even if it takes the player negative: a floor would make the
    // first swap of a game free, which is exactly the swap worth taxing.
    const cost = this.config.reshuffleCost;
    player.score -= cost;
    player.penaltyPointsRound += cost;
    this.touch();
    this.changed();
  }

  submitClue(playerId: string, emojis: string[]): void {
    if (this.phase !== 'CLUE_CREATION') throw new Error('Not accepting clues right now.');
    const prompt = this.assignments.get(playerId);
    if (!prompt) throw new Error('You have no prompt this round.');
    const result = validateClue(emojis, {
      promptHasNumber: anyHasNumber([prompt.answer, ...prompt.accepted]),
      forbiddenTokens: [prompt.answer, ...prompt.accepted],
    });
    if (!result.ok) throw new Error(result.errors.join(' '));
    this.clues.set(playerId, emojis);
    this.touch();
    this.changed();
    // Early-finish: advance as soon as every CONNECTED player has submitted, so a
    // disconnected/absent player can't stall the round for everyone.
    if (!this.anyoneStillBuilding()) this.startReveals();
  }

  private anyoneStillBuilding(): boolean {
    return [...this.assignments.keys()].some((id) => {
      const player = this.players.get(id);
      return player?.connection === 'CONNECTED' && !this.clues.has(id);
    });
  }

  submitGuess(playerId: string, text: string): GuessResult {
    const reject = (reason: string): GuessResult => ({
      accepted: false,
      isCorrect: false,
      duplicate: false,
      solveRank: null,
      reason,
    });
    if (this.phase !== 'GUESSING' || !this.active) return reject('No clue is being guessed.');
    const player = this.players.get(playerId);
    if (!player) return reject('Unknown player.');
    if (player.role === 'spectator') return reject('Spectators cannot guess.');
    if (playerId === this.active.authorId) return reject('You authored this clue.');
    if (this.active.solvers.has(playerId)) return reject('You already solved this clue.');

    const now = Date.now();
    if (now - player.lastGuessAt < GUESS_MIN_INTERVAL_MS) return reject('Slow down a little.');
    player.lastGuessAt = now;

    const norm = text.trim().toLowerCase();
    if (!norm) return reject('Empty guess.');
    if (player.guessedThisClue.has(norm)) {
      return { accepted: true, isCorrect: false, duplicate: true, solveRank: null };
    }
    player.guessedThisClue.add(norm);

    const prompt = this.assignments.get(this.active.authorId)!;
    const correct = isCorrectGuess(text, {
      accepted: prompt.accepted,
      blocklist: prompt.blocklist,
    });

    let solveRank: number | null = null;
    let points: number | null = null;
    if (correct) {
      solveRank = ++this.active.solveCounter;
      const elapsedMs = now - this.active.revealAt;
      points = guesserPoints(elapsedMs, this.config.guessingSeconds * 1000, this.deps.scoring);
      this.active.solvers.set(playerId, { rank: solveRank, ms: elapsedMs, points });
      player.guesserPointsRound += points;
      player.score += points;
      // Counts PEOPLE solving clues: this number is summed into the public
      // landing-page counter (see stats.ts), and a bot padding it would make
      // that number exactly the kind of fiction it was written to replace.
      if (!player.isBot) this.cluesGuessed += 1;
    } else if (env.logGuessMisses) {
      // Tuning data: review these for near-misses the matcher should accept.
      console.log(`[guess-miss] ${this.code} "${text}" != "${prompt.answer}"`);
    }

    // Broadcast the guess. Correct guesses are blanked so the answer doesn't
    // leak to players who are still guessing.
    const guess: PublicGuess = {
      id: nanoid(),
      guesserId: playerId,
      guesserName: player.displayName,
      text: correct ? '' : text,
      isCorrect: correct,
      solveRank,
      points,
      at: now,
    };
    this.guessFeed.push(guess);
    if (this.guessFeed.length > 100) this.guessFeed.shift();
    this.touch();
    this.deps.hooks.onGuess(this, guess);

    if (correct) {
      this.changed(); // refresh solved counts / scoreboard
      if (this.unsolvedGuessers() === 0) this.endGuessing();
    }
    return {
      accepted: true,
      isCorrect: correct,
      duplicate: false,
      solveRank,
    };
  }

  /**
   * Applaud the active clue. Pays its author, once per player per clue.
   *
   * Gated on being entitled to the answer, which is the same predicate the
   * serializer uses: while the clock runs only solvers can bump (they have
   * seen what the clue was worth), and once it resolves the whole room can.
   */
  bumpClue(playerId: string): void {
    const clue = this.active;
    if (!clue) throw new Error('No clue to bump.');
    const player = this.players.get(playerId);
    if (!player) throw new Error('Unknown player.');
    if (player.role === 'spectator') throw new Error('Spectators cannot bump.');
    if (playerId === clue.authorId) throw new Error('You cannot bump your own clue.');
    if (clue.bumps.has(playerId)) throw new Error('You already bumped this clue.');
    if (!this.canSeeAnswer(playerId)) throw new Error('Solve it first.');

    clue.bumps.add(playerId);
    const award = bumpAward(1, this.deps.scoring);
    clue.bumpPoints += award;
    const author = this.players.get(clue.authorId);
    if (author) {
      author.authorPointsRound += award;
      author.score += award;
    }
    this.touch();
    this.changed();
  }

  /**
   * Post to the solvers' side channel for the active clue.
   *
   * The audience is computed here rather than at the transport, so the rule
   * that this text never reaches a player who is still guessing lives next to
   * the state it depends on. See `canSeeAnswer`.
   */
  sendClueChat(playerId: string, text: string): void {
    const clue = this.active;
    if (!clue) throw new Error('No clue to talk about.');
    if (this.phase !== 'GUESSING' && this.phase !== 'CLUE_SCORING')
      throw new Error('Chat is closed right now.');
    const player = this.players.get(playerId);
    if (!player) throw new Error('Unknown player.');
    if (!this.canSeeAnswer(playerId)) throw new Error('Solve it first.');

    const body = text.trim().slice(0, CHAT_MAX_LENGTH);
    if (!body) throw new Error('Empty message.');
    const now = Date.now();
    if (now - player.lastChatAt < CHAT_MIN_INTERVAL_MS) throw new Error('Slow down a little.');
    player.lastChatAt = now;

    const message: ChatMessage = {
      id: nanoid(),
      playerId,
      playerName: player.displayName,
      avatar: player.avatar,
      text: body,
      at: now,
    };
    clue.chat.push(message);
    if (clue.chat.length > CHAT_HISTORY_LIMIT) clue.chat.shift();
    this.touch();
    this.deps.hooks.onChat(this, message, this.answerAudience());
  }

  hostSkip(byPlayerId: string): void {
    this.assertHost(byPlayerId);
    if (this.phase === 'GUESSING') this.endGuessing();
    else if (this.phase === 'CLUE_CREATION') this.startReveals();
  }

  hostNext(byPlayerId: string): void {
    this.assertHost(byPlayerId);
    if (this.phase === 'ROUND_RESULTS') this.nextRoundOrEnd();
  }

  // ── state machine ─────────────────────────────────────────────────────────
  private beginRound(): void {
    this.roundNumber += 1;
    this.clues.clear();
    this.assignments.clear();
    this.assignmentCategories.clear();
    this.reshufflesUsed.clear();
    this.roundResults = null;
    this.guessFeed = []; // also cleared per clue in playNext()

    const playerIds = [...this.players.values()]
      .filter((p) => p.role === 'player')
      .map((p) => p.id);
    // Solo rounds may only deal prompts the bot has clues for, and only from
    // the packs those clues cover — it has to author for its own prompt and
    // recognise the human's. 'mixed' is meaningless with one pack-limited
    // opponent, so solo always deals a shared round pack.
    const solo = this.config.mode === 'solo';
    if (this.config.packMode === 'mixed' && !solo) {
      // Every player draws from a different pack. No round-level pack exists,
      // so `this.category` stays null and readers use the per-player map.
      const dealt = this.deps.content.dealMixedRound(
        playerIds.length,
        this.usedPromptKeys,
        this.deps.rng,
      );
      if (!dealt) {
        this.deps.hooks.onStateChange(this);
        throw new Error('No prompt content available.');
      }
      this.category = null;
      playerIds.forEach((id, i) => {
        const { prompt, category } = dealt[i % dealt.length]!;
        this.assignments.set(id, prompt);
        this.assignmentCategories.set(id, category);
        this.usedPromptKeys.add(promptKey(prompt));
      });
    } else {
      const dealt = this.deps.content.dealRound(
        solo
          ? this.deps.content.soloPackSlugs(this.config.packSlug)
          : this.deps.content.categorySlugsForPack(this.config.packSlug),
        playerIds.length,
        this.usedPromptKeys,
        this.deps.rng,
        solo ? isBotPlayable : undefined,
      );
      if (!dealt) {
        this.deps.hooks.onStateChange(this);
        throw new Error('No prompt content available.');
      }
      this.category = dealt.category;
      playerIds.forEach((id, i) => {
        const prompt = dealt.assignments[i % dealt.assignments.length]!;
        this.assignments.set(id, prompt);
        this.assignmentCategories.set(id, dealt.category);
        this.usedPromptKeys.add(promptKey(prompt));
      });
    }

    this.transition('ROUND_INTRO', ROUND_INTRO_MS, () => this.startPromptAssignment());
  }

  private startPromptAssignment(): void {
    // Visible "secret prompt + 3-2-1-GO" beat before building (design screen 4).
    this.transition('PROMPT_ASSIGNMENT', PROMPT_ASSIGNMENT_MS, () => this.startClueCreation());
  }

  private startClueCreation(): void {
    this.transition('CLUE_CREATION', this.config.clueCreationSeconds * 1000, () =>
      this.startReveals(),
    );
  }

  private startReveals(): void {
    // Only players who submitted a (non-empty) clue get played.
    this.playOrder = [...this.assignments.keys()].filter((id) => (this.clues.get(id)?.length ?? 0) > 0);
    this.playIndex = 0;
    this.playNext();
  }

  private playNext(): void {
    if (this.playIndex >= this.playOrder.length) {
      this.endRound();
      return;
    }
    const authorId = this.playOrder[this.playIndex]!;
    this.active = {
      authorId,
      revealAt: 0,
      solveCounter: 0,
      solvers: new Map(),
      authorPoints: null,
      bumps: new Set(),
      bumpPoints: 0,
      chat: [],
      hint: null,
      hintShown: 0,
    };
    for (const p of this.players.values()) p.guessedThisClue = new Set();
    // Per CLUE, not per round: the feed is scoped to the clue being played, and
    // clients seed from it on join/reconnect. Left per-round it would hand a
    // late joiner the previous clue's guesses.
    this.guessFeed = [];
    this.transition('CLUE_REVEAL', CLUE_REVEAL_MS, () => this.startGuessing());
  }

  private startGuessing(): void {
    // No one can guess this clue (e.g. the only other player dropped) — resolve
    // it immediately instead of sitting on a dead timer.
    if (this.eligibleGuessers() === 0) {
      this.endGuessing();
      return;
    }
    if (this.active) this.active.revealAt = Date.now();
    this.transition('GUESSING', this.config.guessingSeconds * 1000, () => this.endGuessing());
    this.startHintReveal(); // after transition(), which clears any previous ticks
  }

  // ── letter hints ──────────────────────────────────────────────────────────

  /**
   * Plan the reveal for this clue and start ticking. The plan stays server-side;
   * clients only ever receive the mask as it currently stands.
   */
  private startHintReveal(): void {
    const clue = this.active;
    if (!clue) return;
    const answer = this.assignments.get(clue.authorId)?.answer ?? '';
    clue.hint = planHintReveal(answer, this.config.guessingSeconds * 1000, this.deps.rng);
    clue.hintShown = 0;
    this.scheduleHintTick();
  }

  private scheduleHintTick(): void {
    const clue = this.active;
    const at = clue?.hint?.times[clue.hintShown];
    if (!clue || at === undefined) return;
    const delay = Math.max(0, clue.revealAt + at - Date.now());
    this.hintTimer = setTimeout(() => {
      this.hintTimer = null;
      // The clue may have resolved early (everyone solved it, host skipped).
      if (this.phase !== 'GUESSING' || this.active !== clue) return;
      clue.hintShown += 1;
      const hint = this.currentHint();
      if (hint) this.deps.hooks.onHint(this, hint);
      this.scheduleHintTick();
    }, delay);
  }

  /** The mask as it stands right now — blanks plus whatever has been revealed. */
  private currentHint(): string | null {
    if (!this.active || this.phase !== 'GUESSING') return null;
    const answer = this.assignments.get(this.active.authorId)?.answer ?? '';
    if (!answer) return null;
    return renderHint(answer, this.active.hint?.order.slice(0, this.active.hintShown) ?? []);
  }

  private clearHintTimer(): void {
    if (this.hintTimer) {
      clearTimeout(this.hintTimer);
      this.hintTimer = null;
    }
  }

  private endGuessing(): void {
    if (!this.active) return;
    const author = this.players.get(this.active.authorId);
    // Each solve is worth more the longer it took, so a clue that made the room
    // work outscores one everybody read off at a glance. Bumps are paid as they
    // arrive and are tracked separately (`bumpPoints`).
    const pts = authorPoints(
      this.active.solvers.values(),
      this.config.guessingSeconds * 1000,
      this.deps.scoring,
    );
    this.active.authorPoints = pts; // record on the clue for the Reveal screen
    if (author) {
      author.authorPointsRound += pts;
      author.score += pts;
    }
    this.transition('CLUE_SCORING', CLUE_SCORING_MS, () => {
      this.playIndex += 1;
      this.active = null;
      this.playNext();
    });
  }

  private endRound(): void {
    this.roundResults = this.buildScoreRows();
    this.transition('ROUND_RESULTS', ROUND_RESULTS_MS, () => this.nextRoundOrEnd());
  }

  private nextRoundOrEnd(): void {
    // reset per-round tallies
    for (const p of this.players.values()) {
      p.guesserPointsRound = 0;
      p.authorPointsRound = 0;
      p.penaltyPointsRound = 0;
    }
    if (this.roundNumber >= this.config.rounds) this.endGame();
    else this.beginRound();
  }

  private endGame(): void {
    this.gameResults = this.buildScoreRows();
    this.category = null;
    this.assignmentCategories.clear();
    this.active = null;
    this.transition('GAME_RESULTS', null, null);
    // RoomManager persists the completed game from onStateChange.
  }

  /** Close an abandoned room from outside (RoomManager.sweepIdleRooms). */
  expire(): void {
    if (this.phase !== 'ROOM_CLOSED') this.close();
  }

  private close(): void {
    this.clearTimer();
    this.clearHintTimer();
    this.phase = 'ROOM_CLOSED';
    this.deps.hooks.onClosed(this);
  }

  // ── helpers ───────────────────────────────────────────────────────────────
  private transition(
    phase: GamePhase,
    durationMs: number | null,
    onExpire: (() => void) | null,
  ): void {
    this.clearTimer();
    this.clearHintTimer();
    this.phase = phase;
    this.version += 1;
    this.deadlineTs = durationMs ? Date.now() + durationMs : null;
    if (durationMs && onExpire) {
      this.timer = setTimeout(() => {
        this.timer = null;
        try {
          onExpire();
        } catch (err) {
          console.error(`[room ${this.code}] transition error:`, err);
        }
      }, durationMs);
    }
    this.deps.hooks.onStateChange(this);
  }

  private changed(): void {
    this.version += 1;
    this.deps.hooks.onStateChange(this);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Is this player entitled to the active clue's answer right now? Authors
   * always are, solvers are from the moment they solve, and everyone is once
   * the clue resolves. The serializer applies the same rule to `answer` and
   * `clueChat`, so the two can never disagree.
   */
  private canSeeAnswer(playerId: string): boolean {
    if (!this.active) return false;
    if (this.phase === 'CLUE_SCORING') return true;
    return playerId === this.active.authorId || this.active.solvers.has(playerId);
  }

  /** Every player currently entitled to the answer — the chat's audience. */
  private answerAudience(): string[] {
    return [...this.players.values()].filter((p) => this.canSeeAnswer(p.id)).map((p) => p.id);
  }

  /**
   * Connected players who could still solve the active clue. Guessing is over
   * when this hits zero. Comparing solvers.size with eligibleGuessers() instead
   * gets it wrong: solvers who have since left still count as solves, so the
   * window could close on someone who was mid-guess.
   */
  private unsolvedGuessers(): number {
    let n = 0;
    for (const p of this.players.values()) {
      if (
        p.role === 'player' &&
        p.id !== this.active?.authorId &&
        p.connection === 'CONNECTED' &&
        !this.active?.solvers.has(p.id)
      ) {
        n++;
      }
    }
    return n;
  }

  private eligibleGuessers(): number {
    let n = 0;
    for (const p of this.players.values()) {
      if (p.role === 'player' && p.id !== this.active?.authorId && p.connection === 'CONNECTED') n++;
    }
    return n;
  }

  private buildScoreRows(): ScoreRow[] {
    const rows = [...this.players.values()]
      .filter((p) => p.role === 'player')
      .map((p) => ({
        playerId: p.id,
        displayName: p.displayName,
        avatar: p.avatar,
        totalScore: p.score,
        guesserPoints: p.guesserPointsRound,
        authorPoints: p.authorPointsRound,
        penaltyPoints: p.penaltyPointsRound,
        rank: 0,
      }))
      .sort((a, b) => b.totalScore - a.totalScore);
    // Competition ranking: equal scores share a rank (1, 1, 3). Join order used
    // to break ties, which handed the crown and the saved rank to whoever
    // happened to join first.
    rows.forEach((r, i) => {
      const prev = rows[i - 1];
      r.rank = prev && prev.totalScore === r.totalScore ? prev.rank : i + 1;
    });
    return rows;
  }

  /** Build the per-clue solve list (finish order) for the Reveal screen. */
  private buildSolves(active: ActiveClue): ClueSolve[] {
    return [...active.solvers.entries()]
      .map(([playerId, rec]) => {
        const p = this.players.get(playerId);
        return {
          playerId,
          displayName: p?.displayName ?? '???',
          avatar: p?.avatar ?? '❓',
          rank: rec.rank,
          ms: rec.ms,
          points: rec.points,
        };
      })
      .sort((a, b) => a.rank - b.rank);
  }

  private assertHost(playerId: string): void {
    if (playerId !== this.hostId) throw new Error('Only the host can do that.');
  }

  private touch(): void {
    this.lastActivityAt = Date.now();
  }

  // ── snapshot for the serializer ────────────────────────────────────────────
  getSnapshot(): RoomSnapshot {
    const assignments = new Map<string, string>();
    for (const [pid, prompt] of this.assignments) assignments.set(pid, prompt.answer);

    let active: RoomSnapshot['active'] = null;
    if (this.active) {
      const author = this.players.get(this.active.authorId);
      active = {
        authorId: this.active.authorId,
        authorName: author?.displayName ?? '???',
        authorAvatar: author?.avatar ?? '❓',
        emojis: this.clues.get(this.active.authorId) ?? [],
        answer: this.assignments.get(this.active.authorId)?.answer ?? '',
        category: this.assignmentCategories.get(this.active.authorId) ?? null,
        solvedCount: this.active.solvers.size,
        eligibleCount: this.eligibleGuessers(),
        solves: this.buildSolves(this.active),
        authorPoints: this.active.authorPoints,
        bumps: new Set(this.active.bumps),
        bumpPoints: this.active.bumpPoints,
        chat: this.active.chat,
        hint: this.currentHint(),
      };
    }

    return {
      code: this.code,
      phase: this.phase,
      version: this.version,
      deadlineTs: this.deadlineTs,
      config: this.config,
      hostId: this.hostId,
      roundNumber: this.roundNumber,
      category: this.category,
      packs: this.deps.content.packs(),
      players: [...this.players.values()].map(toPublicPlayer),
      assignments,
      assignmentCategories: new Map(this.assignmentCategories),
      submittedAuthorIds: new Set(this.clues.keys()),
      reshufflesUsed: new Map(this.reshufflesUsed),
      active,
      guessFeed: this.guessFeed,
      roundResults: this.roundResults,
      gameResults: this.gameResults,
      cluesGuessed: this.cluesGuessed,
      gameNumber: this.gameNumber,
    };
  }
}

function toPublicPlayer(p: PlayerState): Player {
  return {
    id: p.id,
    displayName: p.displayName,
    avatar: p.avatar,
    isHost: p.isHost,
    isBot: p.isBot,
    role: p.role,
    connection: p.connection,
    ready: p.ready,
    score: p.score,
    joinedAt: p.joinedAt,
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(n)));
}
