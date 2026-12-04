/**
 * Classement Elo classique (formule FIDE) avec facteur K dégressif.
 *
 *   attendu(A)  = 1 / (1 + 10^((elo(B) − elo(A)) / 400))
 *   delta(A)    = round(K(A) × (résultat(A) − attendu(A)))
 *
 * K dépend du nombre de parties classées du joueur : les premières parties
 * bougent un peu plus (placement), puis le classement se stabilise.
 * Entre deux joueurs de même niveau, une victoire rapporte K / 2 :
 *   - 0 à 9 parties   : K = 40 → ±20
 *   - 10 à 29 parties : K = 32 → ±16
 *   - 30 parties et + : K = 24 → ±12
 *
 * Tous les réglages sont dans les constantes ci-dessous.
 */

export const INITIAL_ELO = 300;
export const MIN_ELO = 100;
/** Écart de classement pour lequel le favori est attendu à ~91 % (10:1). */
export const ELO_SCALE = 400;

export const K_PROVISIONAL = 40;
export const K_INTERMEDIATE = 32;
export const K_ESTABLISHED = 24;
/** En dessous de ce nombre de parties, le classement est « provisoire ». */
export const PROVISIONAL_GAMES = 10;
/** À partir de ce nombre de parties, le joueur est « établi ». */
export const ESTABLISHED_GAMES = 30;

/**
 * Anciennes colonnes Glicko-2 (déviation, volatilité). Elles restent dans le
 * profil et en base pour compatibilité mais n'entrent plus dans le calcul.
 */
const LEGACY_RD = 350;
const LEGACY_VOLATILITY = 0.06;

export interface EloTier {
  id: string;
  label: string;
  min: number;
}

export interface EloProfile {
  rating: number;
  /** Héritage Glicko-2 : stocké mais inutilisé. */
  rd: number;
  /** Héritage Glicko-2 : stocké mais inutilisé. */
  volatility: number;
  gamesPlayed: number;
  wins: number;
  draws: number;
  losses: number;
  peakRating: number;
  streak: number;
  /** Horodatage de la dernière partie classée (ms), null si jamais joué. */
  lastPlayedAt: number | null;
}

export interface EloMatchDelta {
  before: number;
  after: number;
  delta: number;
  tier: string;
  /** Classement encore provisoire après la partie. */
  provisional?: boolean;
  /** false quand la partie a été annulée (aucun effet sur le classement). */
  rated?: boolean;
}

export interface EloStakes {
  winX: number;
  drawX: number;
  lossX: number;
  winO: number;
  drawO: number;
  lossO: number;
  /** Probabilité de victoire attendue pour X, en pourcentage. */
  winProbX: number;
}

/** Ce dont le calcul a besoin pour un joueur. */
export interface RatingInput {
  rating: number;
  /** Parties classées déjà jouées (choisit le facteur K). 0 par défaut. */
  gamesPlayed?: number;
}

export interface RatingState {
  rating: number;
}

export interface RatingUpdateResult {
  nextA: RatingState;
  nextB: RatingState;
  deltaA: number;
  deltaB: number;
  expectedA: number;
  expectedB: number;
}

export const ELO_TIERS: readonly EloTier[] = [
  { id: 'souverain', label: 'Souverain', min: 2000 },
  { id: 'grand_maitre', label: 'Grand Maître', min: 1700 },
  { id: 'maitre', label: 'Maître', min: 1400 },
  { id: 'stratege', label: 'Stratège', min: 1100 },
  { id: 'tacticien', label: 'Tacticien', min: 800 },
  { id: 'apprenti', label: 'Apprenti', min: 500 },
  { id: 'novice', label: 'Novice', min: 0 },
];

export function createDefaultEloProfile(): EloProfile {
  return {
    rating: INITIAL_ELO,
    rd: LEGACY_RD,
    volatility: LEGACY_VOLATILITY,
    gamesPlayed: 0,
    wins: 0,
    draws: 0,
    losses: 0,
    peakRating: INITIAL_ELO,
    streak: 0,
    lastPlayedAt: null,
  };
}

function finiteOr(value: number | undefined | null, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Classement provisoire tant que le joueur a moins de 10 parties classées. */
export function isProvisional(gamesPlayed: number | undefined | null): boolean {
  return finiteOr(gamesPlayed, 0) < PROVISIONAL_GAMES;
}

/** Formate le classement arrondi à l'entier. */
export function formatRating(rating: number): string {
  return `${Math.round(rating)}`;
}

/** Facteur K selon l'expérience du joueur. */
export function kFactor(gamesPlayed: number | undefined | null): number {
  const games = finiteOr(gamesPlayed, 0);
  if (games < PROVISIONAL_GAMES) return K_PROVISIONAL;
  if (games < ESTABLISHED_GAMES) return K_INTERMEDIATE;
  return K_ESTABLISHED;
}

/** Score attendu de A contre B (entre 0 et 1). */
export function expectedScore(ratingA: number, ratingB: number): number {
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / ELO_SCALE));
}

/** Probabilité de victoire de A contre B. */
export function winProbability(playerA: RatingInput, playerB: RatingInput): number {
  return expectedScore(
    finiteOr(playerA.rating, INITIAL_ELO),
    finiteOr(playerB.rating, INITIAL_ELO),
  );
}

function ratingDelta(player: RatingInput, expected: number, score: number): number {
  const rating = finiteOr(player.rating, INITIAL_ELO);
  const raw = Math.round(kFactor(player.gamesPlayed) * (score - expected));
  // Plancher : on ne descend jamais sous MIN_ELO
  return Math.max(MIN_ELO, rating + raw) - rating;
}

/** Calcule la mise à jour Elo d'une partie entre A et B. */
export function calculateRatingUpdate(
  playerA: RatingInput,
  playerB: RatingInput,
  outcomeA: 1 | 0.5 | 0,
): RatingUpdateResult {
  const ratingA = Math.round(finiteOr(playerA.rating, INITIAL_ELO));
  const ratingB = Math.round(finiteOr(playerB.rating, INITIAL_ELO));
  const expectedA = expectedScore(ratingA, ratingB);
  const expectedB = 1 - expectedA;
  const outcomeB = 1 - outcomeA;

  const deltaA = ratingDelta({ ...playerA, rating: ratingA }, expectedA, outcomeA);
  const deltaB = ratingDelta({ ...playerB, rating: ratingB }, expectedB, outcomeB);

  return {
    nextA: { rating: ratingA + deltaA },
    nextB: { rating: ratingB + deltaB },
    deltaA,
    deltaB,
    expectedA,
    expectedB,
  };
}

/** Gains / pertes possibles avant la partie, vus de chaque côté. */
export function getEloStakes(playerX: RatingInput, playerO: RatingInput): EloStakes {
  const onWinX = calculateRatingUpdate(playerX, playerO, 1);
  const onDraw = calculateRatingUpdate(playerX, playerO, 0.5);
  const onLossX = calculateRatingUpdate(playerX, playerO, 0);

  return {
    winX: onWinX.deltaA,
    drawX: onDraw.deltaA,
    lossX: onLossX.deltaA,
    winO: onLossX.deltaB,
    drawO: onDraw.deltaB,
    lossO: onWinX.deltaB,
    winProbX: Math.round(onWinX.expectedA * 100),
  };
}

export function getEloTier(rating: number): EloTier {
  for (const tier of ELO_TIERS) {
    if (rating >= tier.min) {
      return tier;
    }
  }
  return ELO_TIERS[ELO_TIERS.length - 1];
}

export function getNextEloTier(rating: number): EloTier | null {
  for (let i = ELO_TIERS.length - 1; i >= 0; i--) {
    if (ELO_TIERS[i].min > rating) {
      return ELO_TIERS[i];
    }
  }
  return null;
}

/** Applique le résultat d'une partie classée au profil complet. */
export function applyOutcomeToProfile(
  profile: EloProfile,
  next: RatingState,
  outcome: 1 | 0.5 | 0,
  now: number,
): EloProfile {
  let nextStreak = 0;
  if (outcome === 1) {
    nextStreak = profile.streak >= 0 ? profile.streak + 1 : 1;
  } else if (outcome === 0) {
    nextStreak = profile.streak <= 0 ? profile.streak - 1 : -1;
  }

  return {
    ...profile,
    rating: next.rating,
    gamesPlayed: profile.gamesPlayed + 1,
    wins: profile.wins + (outcome === 1 ? 1 : 0),
    draws: profile.draws + (outcome === 0.5 ? 1 : 0),
    losses: profile.losses + (outcome === 0 ? 1 : 0),
    peakRating: Math.max(profile.peakRating, next.rating),
    streak: nextStreak,
    lastPlayedAt: now,
  };
}

/** Normalise un profil partiel (ancienne version, JSON stocké…). */
export function normalizeEloProfile(
  raw: Partial<EloProfile> | null | undefined,
): EloProfile {
  const def = createDefaultEloProfile();
  if (!raw) return def;
  const rating = Math.max(MIN_ELO, Math.round(finiteOr(raw.rating, def.rating)));
  return {
    rating,
    rd: finiteOr(raw.rd, def.rd),
    volatility: finiteOr(raw.volatility, def.volatility),
    gamesPlayed: finiteOr(raw.gamesPlayed, 0),
    wins: finiteOr(raw.wins, 0),
    draws: finiteOr(raw.draws, 0),
    losses: finiteOr(raw.losses, 0),
    peakRating: finiteOr(raw.peakRating, rating),
    streak: finiteOr(raw.streak, 0),
    lastPlayedAt:
      typeof raw.lastPlayedAt === 'number' && raw.lastPlayedAt > 0
        ? raw.lastPlayedAt
        : null,
  };
}
