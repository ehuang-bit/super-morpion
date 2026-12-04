import { describe, expect, it } from 'vitest';
import { createDefaultEloProfile } from './elo.js';
import {
  DISCONNECT_FORFEIT_MS,
  applyEloOutcomeToRoom,
  applyMoveToStoredRoom,
  confirmReadyStoredRoom,
  createStoredRoom,
  joinStoredRoom,
  leaveStoredRoom,
  resignStoredRoom,
  sendEmoteStoredRoom,
  settleTimeoutsAndAbandonment,
  switchSeatStoredRoom,
  toRoomPeekInfo,
  toRoomSnapshot,
  voteRematchStoredRoom,
  type StoredRoom,
} from './onlineRoomLogic.js';
import {
  MATCH_INTRO_MS,
  MOVE_TIMEOUT_GRACE_MS,
  MOVE_TIME_LIMIT_MS,
  ROOM_READY_COUNTDOWN_MS,
  type TimeControl,
} from './protocol.js';

describe('onlineRoomLogic', () => {
  it('Elo par cadence : le global et la cadence évoluent chacun avec leur propre K', () => {
    const t0 = 5_000_000;
    // X : vétéran en global (50 parties) mais nouveau en Blitz ; O : nouveau partout
    const profX = {
      ...createDefaultEloProfile(),
      rating: 600,
      gamesPlayed: 50,
      peakRating: 600,
    };
    const profO = createDefaultEloProfile();
    const room0 = createStoredRoom({
      code: 'BLZ234',
      playerId: 'a',
      profileKey: 'prof:a',
      pseudo: 'Alix',
      timeControl: 'blitz',
      eloProfile: profX,
      now: t0,
    });
    // Dans le salon, on voit l'Elo Blitz (300) ; le palier vient du global (600)
    expect(room0.players.X?.modeElo).toBe(300);
    expect(room0.players.X?.elo).toBe(600);
    expect(room0.players.X?.tier).toBe('Tacticien');
    const joined = joinStoredRoom(room0, {
      playerId: 'b',
      profileKey: 'prof:b',
      pseudo: 'Béa',
      eloProfile: profO,
      now: t0 + 10,
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok) return;
    // Enjeux pré-match calculés sur l'Elo Blitz : 300 contre 300 → ±20
    const snap = toRoomSnapshot(joined.room, t0 + 20);
    expect(snap.eloStakes).toMatchObject({ winX: 20, lossX: -20 });

    const ended = { ...joined.room, phase: 'finished' as const, matchWinner: 'X' as const, endReason: 'resign' as const };
    const out = applyEloOutcomeToRoom(ended, profX, profO, t0 + 30);
    expect(out.rated).toBe(true);
    // Global : 600 (K=24) contre 300 (K=40), victoire attendue (85 %) → petits écarts
    expect(out.room.eloResult?.X).toMatchObject({ before: 600, after: 604, delta: 4 });
    expect(out.room.eloResult?.O).toMatchObject({ before: 300, after: 294, delta: -6 });
    // Blitz : 300 contre 300, tous deux nouveaux → ±20
    expect(out.room.eloResult?.X.mode).toMatchObject({ timeControl: 'blitz', delta: 20, after: 320 });
    expect(out.room.eloResult?.O.mode).toMatchObject({ delta: -20, after: 280 });
    expect(out.nextProfileX.modes.blitz.gamesPlayed).toBe(1);
    expect(out.nextProfileX.gamesPlayed).toBe(51);
  });

  it('gère création, jonction, reconnexion et validation autoritaire des coups', () => {
    const t0 = 1_000_000;
    const profX = createDefaultEloProfile();
    const profO = createDefaultEloProfile();

    const room0 = createStoredRoom({
      code: 'abc123',
      playerId: 'p1',
      profileKey: 'prof1:camille',
      pseudo: 'Camille',
      timeControl: 'rapid',
      eloProfile: profX,
      now: t0,
    });
    expect(room0.code).toBe('ABC123');
    expect(room0.phase).toBe('waiting');

    const joined = joinStoredRoom(room0, {
      playerId: 'p2',
      profileKey: 'prof2:theo',
      pseudo: 'Théo',
      eloProfile: profO,
      now: t0 + 500,
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok) return;
    expect(joined.room.phase).toBe('playing');
    // Le premier chrono ne démarre qu'après la présentation des joueurs
    expect(joined.room.turnStartedAt).toBe(t0 + 500 + MATCH_INTRO_MS);

    // O essaie de jouer hors tour -> rejeté
    const wrongTurn = applyMoveToStoredRoom(joined.room, {
      playerId: 'p2',
      move: { boardIndex: 0, cellIndex: 0 },
      now: t0 + 1000,
    });
    expect(wrongTurn.ok).toBe(false);

    // X joue un coup légal 1 s après le démarrage de son chrono
    const moved = applyMoveToStoredRoom(joined.room, {
      playerId: 'p1',
      move: { boardIndex: 4, cellIndex: 2 },
      now: t0 + 500 + MATCH_INTRO_MS + 1000,
    });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.room.clocks?.X).toBe(179_000);
    expect(moved.room.gameState.activeBoard).toBe(2);

    // Reconnexion de p2
    const reconn = joinStoredRoom(moved.room, {
      playerId: 'p2',
      profileKey: 'prof2:theo',
      pseudo: 'Théo',
      eloProfile: profO,
      now: t0 + 6000,
    });
    expect(reconn.ok).toBe(true);
    if (!reconn.ok) return;
    expect(reconn.reconnected).toBe(true);
    const snap = toRoomSnapshot(reconn.room, t0 + 6000);
    expect(snap.players.O?.connected).toBe(true);
  });

  it('détecte les expirations de pendule et l’abandon par déconnexion', () => {
    const t0 = 2_000_000;
    const room0 = createStoredRoom({
      code: 'XYZ789',
      playerId: 'p1',
      profileKey: 'k1',
      pseudo: 'Jade',
      timeControl: 'blitz',
      eloProfile: createDefaultEloProfile(),
      now: t0,
    });
    const j = joinStoredRoom(room0, {
      playerId: 'p2',
      profileKey: 'k2',
      pseudo: 'Sacha',
      eloProfile: createDefaultEloProfile(),
      now: t0,
    });
    if (!j.ok) throw new Error('join failed');

    // X ne joue jamais son premier coup : partie annulée, pas de vainqueur
    const aborted = settleTimeoutsAndAbandonment(j.room, t0 + 91_000);
    expect(aborted.changed).toBe(true);
    expect(aborted.endReason).toBe('aborted');
    expect(aborted.endedWinner).toBeNull();
    expect(aborted.room.players.O?.score).toBe(0);

    // Après deux coups, une pendule globale épuisée fait perdre au temps
    const m1 = applyMoveToStoredRoom(j.room, {
      playerId: 'p1',
      move: { boardIndex: 4, cellIndex: 0 },
      now: t0 + 1_000,
    });
    if (!m1.ok) throw new Error('move failed');
    const m2 = applyMoveToStoredRoom(m1.room, {
      playerId: 'p2',
      move: { boardIndex: 0, cellIndex: 4 },
      now: t0 + 2_000,
    });
    if (!m2.ok) throw new Error('move failed');
    const lowClock: StoredRoom = { ...m2.room, clocks: { X: 10_000, O: 89_000 } };
    const notYet = settleTimeoutsAndAbandonment(lowClock, t0 + 2_000 + 9_999);
    expect(notYet.changed).toBe(false);
    const timedOut = settleTimeoutsAndAbandonment(lowClock, t0 + 2_000 + 10_000);
    expect(timedOut.changed).toBe(true);
    expect(timedOut.endReason).toBe('timeout');
    expect(timedOut.endedWinner).toBe('O');
    expect(timedOut.room.clocks?.X).toBe(0);
    // Aucun coup n'a été joué d'office : la pendule a expiré avant la limite par coup
    expect(timedOut.room.gameState.moveHistory).toHaveLength(2);

    // Scénario illimité : p2 disparaît >= 60s tandis que p1 reste actif
    const unlim0 = createStoredRoom({
      code: 'UNL111',
      playerId: 'p1',
      profileKey: 'k1',
      pseudo: 'Jade',
      timeControl: 'unlimited',
      eloProfile: createDefaultEloProfile(),
      now: t0,
    });
    const unlim1 = joinStoredRoom(unlim0, {
      playerId: 'p2',
      profileKey: 'k2',
      pseudo: 'Sacha',
      eloProfile: createDefaultEloProfile(),
      now: t0,
    });
    if (!unlim1.ok) throw new Error('join failed');

    const u1 = applyMoveToStoredRoom(unlim1.room, {
      playerId: 'p1',
      move: { boardIndex: 4, cellIndex: 4 },
      now: t0 + 100,
    });
    if (!u1.ok) throw new Error('move failed');
    const u2 = applyMoveToStoredRoom(u1.room, {
      playerId: 'p2',
      move: { boardIndex: 4, cellIndex: 0 },
      now: t0 + 200,
    });
    if (!u2.ok) throw new Error('move failed');

    const later = t0 + DISCONNECT_FORFEIT_MS + 1000;
    u2.room.players.X!.lastSeenAt = later - 1000;
    const abandoned = settleTimeoutsAndAbandonment(u2.room, later);
    expect(abandoned.changed).toBe(true);
    expect(abandoned.endReason).toBe('abandoned');
    expect(abandoned.endedWinner).toBe('X');
  });

  it('calcule l’Elo à la fin et inverse les symboles sur revanche', () => {
    const t0 = 3_000_000;
    const profX = createDefaultEloProfile();
    const profO = createDefaultEloProfile();

    const room0 = createStoredRoom({
      code: 'ELO111',
      playerId: 'p1',
      profileKey: 'k1',
      pseudo: 'Nora',
      timeControl: 'unlimited',
      eloProfile: profX,
      now: t0,
    });
    const joined = joinStoredRoom(room0, {
      playerId: 'p2',
      profileKey: 'k2',
      pseudo: 'Hugo',
      eloProfile: profO,
      now: t0,
    });
    if (!joined.ok) throw new Error('join failed');

    // Abandon immédiat (0 coup) : annulé, aucun effet sur le classement
    const earlyResign = resignStoredRoom(joined.room, { playerId: 'p2', now: t0 + 500 });
    if (!earlyResign.ok) throw new Error('resign failed');
    expect(earlyResign.endReason).toBe('aborted');
    const unrated = applyEloOutcomeToRoom(earlyResign.room, profX, profO, t0 + 500);
    expect(unrated.rated).toBe(false);
    expect(unrated.room.eloResult?.X).toMatchObject({ delta: 0, rated: false });
    expect(unrated.nextProfileX).toBe(profX);

    const m1 = applyMoveToStoredRoom(joined.room, {
      playerId: 'p1',
      move: { boardIndex: 4, cellIndex: 4 },
      now: t0 + 1000,
    });
    if (!m1.ok) throw new Error('move failed');
    const m2 = applyMoveToStoredRoom(m1.room, {
      playerId: 'p2',
      move: { boardIndex: 4, cellIndex: 1 },
      now: t0 + 1500,
    });
    if (!m2.ok) throw new Error('move failed');

    const resigned = resignStoredRoom(m2.room, {
      playerId: 'p2',
      now: t0 + 2000,
    });
    expect(resigned.ok).toBe(true);
    if (!resigned.ok) return;
    expect(resigned.endReason).toBe('resign');

    const withElo = applyEloOutcomeToRoom(resigned.room, profX, profO, t0 + 2000);
    expect(withElo.rated).toBe(true);
    // Deux nouveaux joueurs à 300 : K = 40, donc ±20 exactement
    const gain = withElo.nextProfileX.rating - 300;
    expect(gain).toBe(20);
    expect(withElo.nextProfileO.rating).toBe(280);
    expect(withElo.nextProfileX.lastPlayedAt).toBe(t0 + 2000);
    // Elo de la cadence (Classique) mis à jour, les autres cadences intactes
    expect(withElo.nextProfileX.modes.unlimited).toMatchObject({ rating: 320, gamesPlayed: 1, wins: 1 });
    expect(withElo.nextProfileO.modes.unlimited).toMatchObject({ rating: 280, gamesPlayed: 1, losses: 1 });
    expect(withElo.nextProfileX.modes.blitz).toMatchObject({ rating: 300, gamesPlayed: 0 });
    expect(withElo.nextProfileX.modes.rapid).toMatchObject({ rating: 300, gamesPlayed: 0 });
    expect(withElo.room.eloResult?.X.mode).toEqual({
      timeControl: 'unlimited',
      before: 300,
      after: 320,
      delta: 20,
      provisional: true,
    });
    expect(withElo.room.players.X?.modeElo).toBe(320);
    expect(withElo.room.eloResult?.X).toMatchObject({
      before: 300,
      after: 300 + gain,
      delta: gain,
      rated: true,
      provisional: true,
    });
    expect(withElo.room.players.X?.elo).toBe(320);

    const v1 = voteRematchStoredRoom(withElo.room, {
      playerId: 'p1',
      now: t0 + 3000,
    });
    expect(v1.ok && !v1.restarted).toBe(true);
    if (!v1.ok) return;

    const v2 = voteRematchStoredRoom(v1.room, {
      playerId: 'p2',
      now: t0 + 4000,
    });
    expect(v2.ok && v2.restarted).toBe(true);
    if (!v2.ok) return;

    expect(v2.room.players.X?.id).toBe('p2');
    expect(v2.room.players.X?.elo).toBe(Math.max(100, 300 - gain));
    expect(v2.room.players.O?.id).toBe('p1');
    expect(v2.room.players.O?.elo).toBe(300 + gain);
    expect(v2.room.eloResult).toBeNull();

    // Quitter avant d'avoir joué : annulation
    const leftEarly = leaveStoredRoom(v2.room, { playerId: 'p2', now: t0 + 5000 });
    expect(leftEarly.endReason).toBe('aborted');
    expect(leftEarly.endedWinner).toBeNull();

    // Quitter en pleine partie déclenche un abandon
    const r1 = applyMoveToStoredRoom(v2.room, {
      playerId: 'p2',
      move: { boardIndex: 0, cellIndex: 0 },
      now: t0 + 5000,
    });
    if (!r1.ok) throw new Error('move failed');
    const r2 = applyMoveToStoredRoom(r1.room, {
      playerId: 'p1',
      move: { boardIndex: 0, cellIndex: 1 },
      now: t0 + 5500,
    });
    if (!r2.ok) throw new Error('move failed');
    const left = leaveStoredRoom(r2.room, {
      playerId: 'p2',
      now: t0 + 6000,
    });
    expect(left.deleted).toBe(false);
    expect(left.endedWinner).toBe('O');
    expect(left.endReason).toBe('abandoned');
  });
});

describe('limite de 25 s par coup', () => {
  const LIMIT = MOVE_TIME_LIMIT_MS;
  const GRACE = MOVE_TIMEOUT_GRACE_MS;

  /** Salon lancé à t0 : le chrono de X démarre à `start`. */
  function startRoom(timeControl: TimeControl, t0 = 5_000_000) {
    const room0 = createStoredRoom({
      code: 'TIM001',
      playerId: 'p1',
      profileKey: 'k1',
      pseudo: 'Lina',
      timeControl,
      eloProfile: createDefaultEloProfile(),
      now: t0,
    });
    const joined = joinStoredRoom(room0, {
      playerId: 'p2',
      profileKey: 'k2',
      pseudo: 'Marc',
      eloProfile: createDefaultEloProfile(),
      now: t0,
    });
    if (!joined.ok) throw new Error('join failed');
    return { room: joined.room, start: t0 + MATCH_INTRO_MS };
  }

  function play(
    room: StoredRoom,
    playerId: string,
    boardIndex: number,
    cellIndex: number,
    now: number,
  ): StoredRoom {
    const res = applyMoveToStoredRoom(room, {
      playerId,
      move: { boardIndex, cellIndex },
      now,
    });
    if (!res.ok) throw new Error(`move failed: ${res.error}`);
    return res.room;
  }

  it('s’applique aussi à la cadence sans pendule globale', () => {
    const { room, start } = startRoom('unlimited');
    expect(room.clocks).toBeNull();
    expect(room.turnStartedAt).toBe(start);

    const snap = toRoomSnapshot(room, start);
    expect(snap.moveTimeLimitMs).toBe(25_000);
    expect(snap.moveTimeouts).toEqual({ X: 0, O: 0 });

    // Pendant la présentation et jusqu'à la limite : rien ne bouge
    expect(settleTimeoutsAndAbandonment(room, start - 1).changed).toBe(false);
    expect(settleTimeoutsAndAbandonment(room, start + LIMIT + GRACE - 1).changed).toBe(false);
  });

  it('joue un coup aléatoire d’office quand la limite est dépassée', () => {
    const { room, start } = startRoom('rapid');
    const settled = settleTimeoutsAndAbandonment(room, start + LIMIT + GRACE, () => 0);

    expect(settled.changed).toBe(true);
    expect(settled.endReason).toBeNull();
    expect(settled.room.phase).toBe('playing');

    const history = settled.room.gameState.moveHistory;
    expect(history).toHaveLength(1);
    // rng() = 0 : premier coup légal
    expect(history[0]).toMatchObject({ player: 'X', boardIndex: 0, cellIndex: 0, auto: true });
    expect(settled.room.gameState.currentPlayer).toBe('O');
    expect(settled.room.moveTimeouts).toEqual({ X: 1, O: 0 });
    // Le chrono suivant démarre à l'échéance, pas au moment du contrôle
    expect(settled.room.turnStartedAt).toBe(start + LIMIT);
    // La pendule globale est débitée des 25 s
    expect(settled.room.clocks).toEqual({ X: 180_000 - LIMIT, O: 180_000 });
    // Le salon d'origine n'est pas modifié
    expect(room.gameState.moveHistory).toHaveLength(0);
  });

  it('choisit toujours un coup légal, y compris dans une zone imposée', () => {
    const { room, start } = startRoom('unlimited');
    const afterX = play(room, 'p1', 4, 2, start + 1_000); // envoie O en zone 2
    for (const r of [0, 0.37, 0.5, 0.999]) {
      const settled = settleTimeoutsAndAbandonment(afterX, start + 1_000 + LIMIT + GRACE, () => r);
      const last = settled.room.gameState.moveHistory.at(-1);
      expect(last).toMatchObject({ player: 'O', boardIndex: 2, auto: true });
    }
  });

  it('accepte un coup arrivé dans la tolérance réseau, refuse au-delà', () => {
    const { room, start } = startRoom('unlimited');

    const inGrace = applyMoveToStoredRoom(room, {
      playerId: 'p1',
      move: { boardIndex: 4, cellIndex: 4 },
      now: start + LIMIT + GRACE - 1,
    });
    expect(inGrace.ok).toBe(true);

    const tooLate = applyMoveToStoredRoom(room, {
      playerId: 'p1',
      move: { boardIndex: 4, cellIndex: 4 },
      now: start + LIMIT + GRACE + 100,
      rng: () => 0,
    });
    expect(tooLate.ok).toBe(false);
    if (tooLate.ok) return;
    expect(tooLate.error).toContain('joué à votre place');
    // L'état avec le coup d'office est renvoyé pour être enregistré
    expect(tooLate.settledRoom?.phase).toBe('playing');
    expect(tooLate.settledRoom?.gameState.moveHistory).toHaveLength(1);
    expect(tooLate.settledRoom?.gameState.moveHistory[0].auto).toBe(true);
    expect(tooLate.settledRoom?.gameState.currentPlayer).toBe('O');
  });

  it('remet le compteur à zéro dès que le joueur joue lui-même', () => {
    const { room, start } = startRoom('unlimited');
    let t = start + 1_000;
    let r = play(room, 'p1', 4, 4, t); // X joue, O envoyé en zone 4
    t += 1_000;
    r = play(r, 'p2', 4, 0, t); // O joue, X envoyé en zone 0

    // X dépasse une première fois
    t += LIMIT + GRACE;
    const first = settleTimeoutsAndAbandonment(r, t, () => 0);
    expect(first.room.moveTimeouts).toEqual({ X: 1, O: 0 });
    expect(first.room.phase).toBe('playing');
    r = first.room;

    // O joue, puis X joue lui-même : son compteur repart de zéro
    const xAuto = r.gameState.moveHistory.at(-1)!;
    const oBoard = xAuto.cellIndex;
    const oCell = r.gameState.boards[oBoard].cells.findIndex((c) => c === null);
    t = r.turnStartedAt! + 1_000;
    r = play(r, 'p2', oBoard, oCell, t);
    const xBoard = r.gameState.activeBoard!;
    const xCell = r.gameState.boards[xBoard].cells.findIndex((c) => c === null);
    t += 1_000;
    r = play(r, 'p1', xBoard, xCell, t);
    expect(r.moveTimeouts).toEqual({ X: 0, O: 0 });
  });

  it('fait perdre au temps au 2e dépassement d’affilée', () => {
    const { room, start } = startRoom('unlimited');
    let t = start + 1_000;
    let r = play(room, 'p1', 4, 4, t);
    t += 1_000;
    r = play(r, 'p2', 4, 0, t);

    // 1er dépassement de X : coup d'office
    t += LIMIT + GRACE;
    r = settleTimeoutsAndAbandonment(r, t, () => 0).room;
    expect(r.moveTimeouts?.X).toBe(1);

    // O joue normalement
    const oBoard = r.gameState.activeBoard!;
    const oCell = r.gameState.boards[oBoard].cells.findIndex((c) => c === null);
    t = r.turnStartedAt! + 2_000;
    r = play(r, 'p2', oBoard, oCell, t);
    const movesBefore = r.gameState.moveHistory.length;

    // 2e dépassement d'affilée de X : défaite au temps, classée
    const lost = settleTimeoutsAndAbandonment(r, t + LIMIT + GRACE, () => 0);
    expect(lost.changed).toBe(true);
    expect(lost.endReason).toBe('timeout');
    expect(lost.endedWinner).toBe('O');
    expect(lost.room.phase).toBe('finished');
    expect(lost.room.matchWinner).toBe('O');
    expect(lost.room.players.O?.score).toBe(1);
    // Pas de second coup d'office
    expect(lost.room.gameState.moveHistory).toHaveLength(movesBefore);
  });

  it('annule la partie si un joueur n’a jamais joué lui-même', () => {
    const { room, start } = startRoom('unlimited');
    // X absent : coup d'office, O joue, X dépasse encore
    let r = settleTimeoutsAndAbandonment(room, start + LIMIT + GRACE, () => 0).room;
    const oBoard = r.gameState.activeBoard!;
    const oCell = r.gameState.boards[oBoard].cells.findIndex((c) => c === null);
    const t = r.turnStartedAt! + 1_000;
    r = play(r, 'p2', oBoard, oCell, t);

    const ended = settleTimeoutsAndAbandonment(r, t + LIMIT + GRACE, () => 0);
    expect(ended.endReason).toBe('aborted');
    expect(ended.endedWinner).toBeNull();
    expect(ended.room.players.O?.score).toBe(0);
  });

  it('rejoue toute la chronologie après une longue absence des deux joueurs', () => {
    const { room, start } = startRoom('unlimited');
    let t = start + 1_000;
    let r = play(room, 'p1', 4, 4, t);
    t += 1_000;
    r = play(r, 'p2', 4, 0, t);

    // Personne ne revient pendant une heure : X d'office, O d'office, puis
    // 2e dépassement de X
    const settled = settleTimeoutsAndAbandonment(r, t + 3_600_000, () => 0);
    expect(settled.endReason).toBe('timeout');
    expect(settled.endedWinner).toBe('O');
    const history = settled.room.gameState.moveHistory;
    expect(history).toHaveLength(4);
    expect(history[2]).toMatchObject({ player: 'X', auto: true });
    expect(history[3]).toMatchObject({ player: 'O', auto: true });
    expect(settled.room.moveTimeouts).toEqual({ X: 2, O: 1 });
  });

  it('laisse la pendule globale décider quand il reste moins de 25 s', () => {
    const { room, start } = startRoom('blitz');
    let t = start + 1_000;
    let r = play(room, 'p1', 4, 4, t);
    t += 1_000;
    r = play(r, 'p2', 4, 0, t);
    r = { ...r, clocks: { X: 8_000, O: 60_000 } };

    expect(settleTimeoutsAndAbandonment(r, t + 7_999).changed).toBe(false);
    const flagged = settleTimeoutsAndAbandonment(r, t + 8_000);
    expect(flagged.endReason).toBe('timeout');
    expect(flagged.endedWinner).toBe('O');
    expect(flagged.room.clocks?.X).toBe(0);
    expect(flagged.room.gameState.moveHistory).toHaveLength(2);
  });

  it('repart de zéro à la revanche', () => {
    const { room, start } = startRoom('unlimited');
    let t = start + 1_000;
    let r = play(room, 'p1', 4, 4, t);
    t += 1_000;
    r = play(r, 'p2', 4, 0, t);
    t += LIMIT + GRACE;
    r = settleTimeoutsAndAbandonment(r, t, () => 0).room;
    expect(r.moveTimeouts?.X).toBe(1);

    const resigned = resignStoredRoom(r, { playerId: 'p2', now: t + 1_000 });
    if (!resigned.ok) throw new Error('resign failed');
    const v1 = voteRematchStoredRoom(resigned.room, { playerId: 'p1', now: t + 2_000 });
    if (!v1.ok) throw new Error('vote failed');
    const v2 = voteRematchStoredRoom(v1.room, { playerId: 'p2', now: t + 3_000 });
    if (!v2.ok) throw new Error('vote failed');
    expect(v2.restarted).toBe(true);
    expect(v2.room.moveTimeouts).toEqual({ X: 0, O: 0 });
    expect(v2.room.turnStartedAt).toBe(t + 3_000 + MATCH_INTRO_MS);
  });

  it('n’impose rien aux salons créés avant la règle tant qu’aucun coup n’est joué', () => {
    const { room, start } = startRoom('unlimited');
    const legacy: StoredRoom = { ...room, turnStartedAt: null };
    delete legacy.moveTimeouts;

    const settled = settleTimeoutsAndAbandonment(legacy, start + 10 * LIMIT);
    expect(settled.changed).toBe(false);
    expect(toRoomSnapshot(legacy, start).moveTimeouts).toEqual({ X: 0, O: 0 });

    // Dès le coup suivant, le chrono par coup s'enclenche
    const next = play(legacy, 'p1', 4, 4, start + 10 * LIMIT);
    expect(next.turnStartedAt).toBe(start + 10 * LIMIT);
    expect(next.moveTimeouts).toEqual({ X: 0, O: 0 });
  });
});

describe('mode 2v2 (AB vs CD, ordre A → C → B → D), spectateurs et emotes', () => {
  it('enchaîne les tours exactement dans l’ordre A → C → B → D → A et gère le changement de siège', () => {
    const t0 = 9_000_000;
    const elo = createDefaultEloProfile();

    const r0 = createStoredRoom({
      code: 'DUO2V2',
      playerId: 'pA',
      profileKey: 'kA',
      pseudo: 'Alice',
      timeControl: 'unlimited',
      mode: '2v2',
      eloProfile: elo,
      now: t0,
    });
    expect(r0.mode).toBe('2v2');
    expect(r0.seats?.A?.pseudo).toBe('Alice');
    expect(toRoomPeekInfo(r0, t0)).toMatchObject({ mode: '2v2', playerCount: 1, maxPlayers: 4, isFull: false });

    // pC rejoint -> remplit C (équipe O) pour équilibrer
    const j1 = joinStoredRoom(r0, { playerId: 'pC', profileKey: 'kC', pseudo: 'Chloé', eloProfile: elo, now: t0 + 100 });
    expect(j1.ok && j1.role === 'player').toBe(true);
    if (!j1.ok) return;
    expect(j1.room.seats?.C?.id).toBe('pC');

    // Chloé change de siège C -> D en salle d'attente
    const sw = switchSeatStoredRoom(j1.room, { playerId: 'pC', targetSeat: 'D', now: t0 + 150 });
    expect(sw.ok).toBe(true);
    if (!sw.ok) return;
    expect(sw.room.seats?.D?.id).toBe('pC');
    expect(sw.room.seats?.C).toBeNull();
    // Chloé revient en C
    const sw2 = switchSeatStoredRoom(sw.room, { playerId: 'pC', targetSeat: 'C', now: t0 + 200 });
    if (!sw2.ok) throw new Error('switch failed');

    // pB rejoint -> B, puis pD -> D (démarre la partie)
    const j2 = joinStoredRoom(sw2.room, { playerId: 'pB', profileKey: 'kB', pseudo: 'Bob', eloProfile: elo, now: t0 + 300 });
    if (!j2.ok) throw new Error('j2 failed');
    expect(j2.room.seats?.B?.id).toBe('pB');
    expect(j2.room.phase).toBe('waiting');

    const j3 = joinStoredRoom(j2.room, { playerId: 'pD', profileKey: 'kD', pseudo: 'David', eloProfile: elo, now: t0 + 400 });
    if (!j3.ok) throw new Error('j3 failed');
    expect(j3.room.seats?.D?.id).toBe('pD');
    expect(j3.room.phase).toBe('playing');

    let room = j3.room;
    expect(toRoomSnapshot(room, t0 + 500).activeSeat).toBe('A');
    expect(toRoomSnapshot(room, t0 + 500).eloStakes).toBeNull();

    // B (coéquipier X) ne peut pas jouer à la place de A
    const wrongMate = applyMoveToStoredRoom(room, { playerId: 'pB', move: { boardIndex: 4, cellIndex: 4 }, now: t0 + 4000 });
    expect(wrongMate.ok).toBe(false);
    if (!wrongMate.ok) expect(wrongMate.error).toContain('coéquipier');

    // Tour 1 : A joue
    const m1 = applyMoveToStoredRoom(room, { playerId: 'pA', move: { boardIndex: 4, cellIndex: 0 }, now: t0 + 4100 });
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    room = m1.room;
    expect(room.gameState.moveHistory[0].seat).toBe('A');
    expect(toRoomSnapshot(room, t0 + 4200).activeSeat).toBe('C');

    // Tour 2 : D (coéquipier O) bloqué, C joue
    const wrongD = applyMoveToStoredRoom(room, { playerId: 'pD', move: { boardIndex: 0, cellIndex: 4 }, now: t0 + 4300 });
    expect(wrongD.ok).toBe(false);
    const m2 = applyMoveToStoredRoom(room, { playerId: 'pC', move: { boardIndex: 0, cellIndex: 4 }, now: t0 + 4400 });
    if (!m2.ok) throw new Error('m2 failed');
    room = m2.room;
    expect(room.gameState.moveHistory[1].seat).toBe('C');
    expect(toRoomSnapshot(room, t0 + 4500).activeSeat).toBe('B');

    // Tour 3 : B joue
    const m3 = applyMoveToStoredRoom(room, { playerId: 'pB', move: { boardIndex: 4, cellIndex: 8 }, now: t0 + 4600 });
    if (!m3.ok) throw new Error('m3 failed');
    room = m3.room;
    expect(room.gameState.moveHistory[2].seat).toBe('B');
    expect(toRoomSnapshot(room, t0 + 4700).activeSeat).toBe('D');

    // Tour 4 : D joue -> retour à A
    const m4 = applyMoveToStoredRoom(room, { playerId: 'pD', move: { boardIndex: 8, cellIndex: 4 }, now: t0 + 4800 });
    if (!m4.ok) throw new Error('m4 failed');
    room = m4.room;
    expect(room.gameState.moveHistory[3].seat).toBe('D');
    expect(toRoomSnapshot(room, t0 + 4900).activeSeat).toBe('A');

    // Un 5e arrivant passe spectateur
    const spec = joinStoredRoom(room, { playerId: 'pSpec', profileKey: 'kSpec', pseudo: 'Zoé', eloProfile: elo, now: t0 + 5000 });
    expect(spec.ok && spec.role === 'spectator').toBe(true);
    if (!spec.ok) return;
    expect(toRoomSnapshot(spec.room, t0 + 5100).spectatorCount).toBe(1);

    // Le 2v2 reste amical (non classé) et la revanche inverse les équipes après 4 votes
    const res = resignStoredRoom(spec.room, { playerId: 'pD', now: t0 + 5500 });
    if (!res.ok) throw new Error('resign failed');
    expect(res.endedWinner).toBe('X');
    expect(res.room.seats?.A?.score).toBe(1);
    expect(res.room.seats?.B?.score).toBe(1);
    const eloCheck = applyEloOutcomeToRoom(res.room, elo, elo, t0 + 5500);
    expect(eloCheck.rated).toBe(false);

    let rRem = res.room;
    for (const [idx, pid] of (['pA', 'pB', 'pC', 'pD'] as const).entries()) {
      const v = voteRematchStoredRoom(rRem, { playerId: pid, now: t0 + 6000 + idx * 100 });
      if (!v.ok) throw new Error('rematch vote failed');
      expect(v.restarted).toBe(idx === 3);
      rRem = v.room;
    }
    expect(rRem.seats?.A?.id).toBe('pC');
    expect(rRem.seats?.B?.id).toBe('pD');
    expect(rRem.seats?.C?.id).toBe('pA');
    expect(rRem.seats?.D?.id).toBe('pB');
  });

  it('passe une 3e personne en mode spectateur sur un 1v1 et gère les emotes avec anti-spam', () => {
    const t0 = 10_000_000;
    const elo = createDefaultEloProfile();
    const r0 = createStoredRoom({ code: 'SPEC01', playerId: 'p1', profileKey: 'k1', pseudo: 'Léo', timeControl: 'unlimited', eloProfile: elo, now: t0 });
    const j1 = joinStoredRoom(r0, { playerId: 'p2', profileKey: 'k2', pseudo: 'Mia', eloProfile: elo, now: t0 + 100 });
    if (!j1.ok) throw new Error('j1 failed');

    // 3e personne rejoint via le code -> spectateur
    const j3 = joinStoredRoom(j1.room, { playerId: 'p3', profileKey: 'k3', pseudo: 'Noé', eloProfile: elo, now: t0 + 200 });
    expect(j3.ok && j3.role === 'spectator').toBe(true);
    if (!j3.ok) return;
    expect(toRoomSnapshot(j3.room, t0 + 300).spectatorCount).toBe(1);

    // Spectateur ne peut pas jouer ni envoyer d'emote
    const badMove = applyMoveToStoredRoom(j3.room, { playerId: 'p3', move: { boardIndex: 0, cellIndex: 0 }, now: t0 + 400 });
    expect(badMove.ok).toBe(false);
    const badEmote = sendEmoteStoredRoom(j3.room, { playerId: 'p3', emote: 'fire', now: t0 + 400 });
    expect(badEmote.ok).toBe(false);

    // Joueur envoie un emote -> visible puis bloqué pendant le cooldown
    const em1 = sendEmoteStoredRoom(j3.room, { playerId: 'p1', emote: 'fire', now: t0 + 500 });
    expect(em1.ok).toBe(true);
    if (!em1.ok) return;
    expect(toRoomSnapshot(em1.room, t0 + 600).lastEmote).toMatchObject({ emote: 'fire', senderSymbol: 'X' });

    const spam = sendEmoteStoredRoom(em1.room, { playerId: 'p1', emote: 'gg', now: t0 + 900 });
    expect(spam.ok).toBe(false);

    // Départ du spectateur : ne termine pas la partie
    const left = leaveStoredRoom(em1.room, { playerId: 'p3', now: t0 + 1000 });
    expect(left.deleted).toBe(false);
    expect(left.room.phase).toBe('playing');
    expect(toRoomSnapshot(left.room, t0 + 1100).spectatorCount).toBe(0);
  });

  it('attend que tous les joueurs confirment puis lance le match après le décompte (1v1 & 2v2)', () => {
    const t0 = 11_000_000;
    const elo = createDefaultEloProfile();

    // 1) Salon privé 1v1 : reste en attente même quand p2 rejoint
    const r0 = createStoredRoom({
      code: 'CONF11',
      playerId: 'p1',
      profileKey: 'k1',
      pseudo: 'Jonathan',
      timeControl: 'rapid',
      requireConfirm: true,
      eloProfile: elo,
      now: t0,
    });
    const j1 = joinStoredRoom(r0, {
      playerId: 'p2',
      profileKey: 'k2',
      pseudo: 'Théo',
      eloProfile: elo,
      now: t0 + 100,
    });
    expect(j1.ok).toBe(true);
    if (!j1.ok) return;
    expect(j1.room.phase).toBe('waiting');
    expect(j1.room.countdownEndsAt).toBeNull();

    // p1 confirme seul -> pas encore de compte à rebours
    const c1 = confirmReadyStoredRoom(j1.room, { playerId: 'p1', ready: true, now: t0 + 200 });
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    expect(c1.room.readyPlayerIds).toEqual(['p1']);
    expect(c1.room.countdownEndsAt).toBeNull();

    // p2 confirme -> compte à rebours de 3,5 s déclenché
    const c2 = confirmReadyStoredRoom(c1.room, { playerId: 'p2', ready: true, now: t0 + 300 });
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    expect(c2.room.readyPlayerIds).toEqual(['p1', 'p2']);
    expect(c2.room.countdownEndsAt).toBe(t0 + 300 + ROOM_READY_COUNTDOWN_MS);
    expect(c2.room.phase).toBe('waiting');

    // Si p1 annule, le compte à rebours s'arrête proprement
    const cancel1 = confirmReadyStoredRoom(c2.room, { playerId: 'p1', ready: false, now: t0 + 500 });
    expect(cancel1.ok).toBe(true);
    if (!cancel1.ok) return;
    expect(cancel1.room.countdownEndsAt).toBeNull();

    // Reconfirmation -> avant l'échéance reste waiting, à l'échéance passe playing
    const re1 = confirmReadyStoredRoom(cancel1.room, { playerId: 'p1', ready: true, now: t0 + 600 });
    if (!re1.ok) throw new Error('reconfirm failed');
    const targetEnd = t0 + 600 + ROOM_READY_COUNTDOWN_MS;
    expect(re1.room.countdownEndsAt).toBe(targetEnd);

    const tooEarly = settleTimeoutsAndAbandonment(re1.room, targetEnd - 1);
    expect(tooEarly.changed).toBe(false);
    expect(tooEarly.room.phase).toBe('waiting');

    const started = settleTimeoutsAndAbandonment(re1.room, targetEnd);
    expect(started.changed).toBe(true);
    expect(started.room.phase).toBe('playing');
    expect(started.room.countdownEndsAt).toBeNull();
    expect(started.room.turnStartedAt).toBe(targetEnd);

    // Si p2 quitte un salon 1v1 en waiting, le salon reste ouvert pour p1
    const leftO = leaveStoredRoom(re1.room, { playerId: 'p2', now: t0 + 700 });
    expect(leftO.deleted).toBe(false);
    expect(leftO.room.players.X?.id).toBe('p1');
    expect(leftO.room.players.O).toBeNull();
    expect(leftO.room.countdownEndsAt).toBeNull();

    // 2) Salon privé 2v2 : les 4 places doivent confirmer, changer de siège annule son prêt
    let r2 = createStoredRoom({
      code: 'CONF22',
      playerId: 'pA',
      profileKey: 'kA',
      pseudo: 'Alice',
      timeControl: 'unlimited',
      mode: '2v2',
      requireConfirm: true,
      eloProfile: elo,
      now: t0,
    });
    for (const [idx, pid] of (['pC', 'pB'] as const).entries()) {
      const jr = joinStoredRoom(r2, {
        playerId: pid,
        profileKey: `k${pid}`,
        pseudo: `J${idx}`,
        eloProfile: elo,
        now: t0 + 100 * (idx + 1),
      });
      if (!jr.ok) throw new Error('2v2 join failed');
      r2 = jr.room;
    }
    const readyC = confirmReadyStoredRoom(r2, { playerId: 'pC', ready: true, now: t0 + 350 });
    if (!readyC.ok) throw new Error('readyC failed');
    // Changer de siège retire sa confirmation
    const sw = switchSeatStoredRoom(readyC.room, { playerId: 'pC', targetSeat: 'D', now: t0 + 380 });
    if (!sw.ok) throw new Error('switch failed');
    expect(sw.room.readyPlayerIds).toEqual([]);

    const jD = joinStoredRoom(sw.room, {
      playerId: 'pD',
      profileKey: 'kD',
      pseudo: 'David',
      eloProfile: elo,
      now: t0 + 400,
    });
    if (!jD.ok) throw new Error('jD failed');
    let lobby2v2 = jD.room;
    expect(lobby2v2.phase).toBe('waiting');

    for (const [idx, pid] of (['pA', 'pB', 'pC', 'pD'] as const).entries()) {
      const cf = confirmReadyStoredRoom(lobby2v2, { playerId: pid, ready: true, now: t0 + 500 + idx * 50 });
      if (!cf.ok) throw new Error('2v2 confirm failed');
      lobby2v2 = cf.room;
    }
    expect(lobby2v2.countdownEndsAt).toBe(t0 + 650 + ROOM_READY_COUNTDOWN_MS);
    const blockedSwitch = switchSeatStoredRoom(lobby2v2, { playerId: 'pA', targetSeat: 'C', now: t0 + 700 });
    expect(blockedSwitch.ok).toBe(false);

    const launched2v2 = settleTimeoutsAndAbandonment(lobby2v2, t0 + 650 + ROOM_READY_COUNTDOWN_MS);
    expect(launched2v2.changed).toBe(true);
    expect(launched2v2.room.phase).toBe('playing');
  });
});
