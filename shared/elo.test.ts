import { describe, expect, it } from 'vitest';
import {
  ESTABLISHED_GAMES,
  INITIAL_ELO,
  K_ESTABLISHED,
  K_INTERMEDIATE,
  K_PROVISIONAL,
  MIN_ELO,
  PROVISIONAL_GAMES,
  applyOutcomeToProfile,
  calculateRatingUpdate,
  createDefaultEloProfile,
  expectedScore,
  formatRating,
  getEloStakes,
  getEloTier,
  getNextEloTier,
  isProvisional,
  kFactor,
  normalizeEloProfile,
  winProbability,
} from './elo.js';

const NOW = 1_800_000_000_000;

describe('Elo', () => {
  it('crée un profil initial à 300 (Novice)', () => {
    const profile = createDefaultEloProfile();
    expect(profile.rating).toBe(INITIAL_ELO);
    expect(profile.rating).toBe(300);
    expect(profile.gamesPlayed).toBe(0);
    expect(isProvisional(profile.gamesPlayed)).toBe(true);
    expect(getEloTier(profile.rating).label).toBe('Novice');
    expect(formatRating(300.4)).toBe('300');
  });

  it('deux nouveaux joueurs à 300 : ±20, pas ±160', () => {
    const win = calculateRatingUpdate({ rating: 300 }, { rating: 300 }, 1);
    expect(win.deltaA).toBe(20);
    expect(win.deltaB).toBe(-20);
    expect(win.nextA.rating).toBe(320);
    expect(win.nextB.rating).toBe(280);
    expect(win.expectedA).toBeCloseTo(0.5, 6);

    const draw = calculateRatingUpdate({ rating: 300 }, { rating: 300 }, 0.5);
    expect(draw.deltaA).toBe(0);
    expect(draw.deltaB).toBe(0);
  });

  it('K diminue avec l’expérience : 40 → 32 → 24', () => {
    expect(kFactor(0)).toBe(K_PROVISIONAL);
    expect(kFactor(PROVISIONAL_GAMES - 1)).toBe(40);
    expect(kFactor(PROVISIONAL_GAMES)).toBe(K_INTERMEDIATE);
    expect(kFactor(ESTABLISHED_GAMES - 1)).toBe(32);
    expect(kFactor(ESTABLISHED_GAMES)).toBe(K_ESTABLISHED);
    expect(kFactor(500)).toBe(24);

    const established = calculateRatingUpdate(
      { rating: 600, gamesPlayed: 50 },
      { rating: 600, gamesPlayed: 50 },
      1,
    );
    expect(established.deltaA).toBe(12);
    expect(established.deltaB).toBe(-12);
  });

  it('chaque joueur utilise son propre K', () => {
    const r = calculateRatingUpdate(
      { rating: 500, gamesPlayed: 0 },
      { rating: 500, gamesPlayed: 100 },
      1,
    );
    expect(r.deltaA).toBe(20);
    expect(r.deltaB).toBe(-12);
  });

  it('battre un plus fort rapporte plus, battre un plus faible rapporte moins', () => {
    const upset = calculateRatingUpdate({ rating: 300 }, { rating: 700 }, 1);
    const expected = calculateRatingUpdate({ rating: 700 }, { rating: 300 }, 1);
    // 400 points d'écart : le favori est attendu à 10 contre 1
    expect(upset.expectedA).toBeCloseTo(1 / 11, 6);
    expect(upset.deltaA).toBe(36);
    expect(expected.deltaA).toBe(4);
    expect(upset.deltaA + expected.deltaA).toBe(K_PROVISIONAL);
  });

  it('les variations restent bornées par K', () => {
    for (const gap of [0, 50, 200, 800, 3000]) {
      for (const outcome of [1, 0.5, 0] as const) {
        const r = calculateRatingUpdate(
          { rating: 1000 + gap },
          { rating: 1000 },
          outcome,
        );
        expect(Math.abs(r.deltaA)).toBeLessThanOrEqual(K_PROVISIONAL);
        expect(Math.abs(r.deltaB)).toBeLessThanOrEqual(K_PROVISIONAL);
      }
    }
  });

  it('ne descend jamais sous le plancher', () => {
    const r = calculateRatingUpdate({ rating: MIN_ELO + 5 }, { rating: MIN_ELO + 5 }, 0);
    expect(r.nextA.rating).toBe(MIN_ELO);
    expect(r.deltaA).toBe(-5);
    const atFloor = calculateRatingUpdate({ rating: MIN_ELO }, { rating: 400 }, 0);
    expect(atFloor.nextA.rating).toBe(MIN_ELO);
    expect(atFloor.deltaA).toBe(0);
  });

  it('probabilité de victoire symétrique', () => {
    expect(expectedScore(300, 300)).toBeCloseTo(0.5, 6);
    expect(winProbability({ rating: 500 }, { rating: 300 })).toBeCloseTo(
      1 - winProbability({ rating: 300 }, { rating: 500 }),
      9,
    );
    expect(winProbability({ rating: 700 }, { rating: 300 })).toBeCloseTo(10 / 11, 6);
  });

  it('calcule les enjeux pré-match des deux côtés', () => {
    const stakes = getEloStakes({ rating: 300 }, { rating: 300 });
    expect(stakes).toEqual({
      winX: 20,
      drawX: 0,
      lossX: -20,
      winO: 20,
      drawO: 0,
      lossO: -20,
      winProbX: 50,
    });

    const uneven = getEloStakes({ rating: 500 }, { rating: 300 });
    expect(uneven.winX).toBeLessThan(20);
    expect(uneven.lossX).toBeLessThan(-20);
    expect(uneven.winO).toBeGreaterThan(20);
    expect(uneven.winProbX).toBe(76);
  });

  it('classement provisoire sous 10 parties', () => {
    expect(isProvisional(0)).toBe(true);
    expect(isProvisional(9)).toBe(true);
    expect(isProvisional(10)).toBe(false);
    expect(isProvisional(undefined)).toBe(true);
  });

  it('gère les paliers', () => {
    expect(getEloTier(300).label).toBe('Novice');
    expect(getEloTier(400).label).toBe('Apprenti');
    expect(getEloTier(500).label).toBe('Tacticien');
    expect(getEloTier(650).label).toBe('Stratège');
    expect(getEloTier(800).label).toBe('Maître');
    expect(getEloTier(950).label).toBe('Grand Maître');
    expect(getEloTier(1100).label).toBe('Souverain');
    expect(getNextEloTier(300)).toMatchObject({ label: 'Apprenti', min: 400 });
    expect(getNextEloTier(1000)).toMatchObject({ label: 'Souverain', min: 1100 });
    expect(getNextEloTier(1100)).toBeNull();
  });

  it('met à jour statistiques, séries et date de dernière partie', () => {
    let p = createDefaultEloProfile();
    p = applyOutcomeToProfile(p, { rating: 320 }, 1, NOW);
    p = applyOutcomeToProfile(p, { rating: 338 }, 1, NOW + 1);
    expect(p).toMatchObject({
      rating: 338,
      gamesPlayed: 2,
      wins: 2,
      peakRating: 338,
      streak: 2,
      lastPlayedAt: NOW + 1,
    });
    p = applyOutcomeToProfile(p, { rating: 318 }, 0, NOW + 2);
    expect(p.streak).toBe(-1);
    expect(p.peakRating).toBe(338);
    p = applyOutcomeToProfile(p, { rating: 318 }, 0.5, NOW + 3);
    expect(p.streak).toBe(0);
    expect(p.draws).toBe(1);
  });

  it('normalise un ancien profil (y compris les champs Glicko hérités)', () => {
    const legacy = normalizeEloProfile({ rating: 1310.6, gamesPlayed: 12 } as never);
    expect(legacy.rating).toBe(1311);
    expect(legacy.gamesPlayed).toBe(12);
    expect(legacy.lastPlayedAt).toBeNull();
    expect(legacy.peakRating).toBe(1311);
    expect(normalizeEloProfile({ rating: 20 }).rating).toBe(MIN_ELO);
    // Profil d'avant l'Elo par cadence : chaque cadence démarre à 300
    expect(legacy.modes.blitz).toMatchObject({ rating: 300, gamesPlayed: 0 });
    const withModes = normalizeEloProfile({
      rating: 500,
      modes: { rapid: { rating: 455.4, gamesPlayed: 3 } },
    } as never);
    expect(withModes.modes.rapid).toMatchObject({ rating: 455, gamesPlayed: 3, peakRating: 455 });
    expect(withModes.modes.unlimited.rating).toBe(300);
  });
});
