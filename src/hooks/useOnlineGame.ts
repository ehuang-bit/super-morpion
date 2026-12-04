import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createDefaultEloProfile,
  getEloTier,
  type EloProfile,
  normalizeEloProfile,
} from '@shared/elo';
import { applyMove, type Move, type Player } from '@shared/gameEngine';
import {
  MOVE_TIMEOUT_GRACE_MS,
  MOVE_TIME_LIMIT_MS,
  TEAM_SEAT_SYMBOL,
  type EmoteId,
  type LeaderboardPayload,
  type LobbyStats,
  type PlayerStatsPayload,
  type RoomMode,
  type RoomPeekInfo,
  type RoomSnapshot,
  type TeamSeat,
  type TimeControl,
} from '@shared/protocol';
import { DEMO_MODE } from '../dev/demoMode';
import { getBoardTension } from '../utils/boardTension';
import { haptics } from '../utils/haptics';
import { soundEngine } from '../utils/soundEngine';

export type ConnectionStatus = 'connecting' | 'connected' | 'offline';

export interface MatchmakingState {
  searching: boolean;
  timeControl: TimeControl | null;
  queueSize: number;
}

interface ApiResponse<T = undefined> {
  ok: boolean;
  data?: T;
  error?: string;
}

async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  authToken?: string | null,
): Promise<ApiResponse<T>> {
  if (import.meta.env.DEV && DEMO_MODE) {
    // Développement uniquement : faux serveur en mémoire (voir src/dev)
    const { demoApiRequest } = await import('../dev/demoBackend');
    const authHeaders: Record<string, string> = authToken
      ? { Authorization: `Bearer ${authToken}` }
      : {};
    return (await demoApiRequest(path, {
      ...options,
      headers: {
        ...authHeaders,
        ...(options.headers ?? {}),
      },
    })) as ApiResponse<T>;
  }
  try {
    const authHeaders: Record<string, string> = authToken
      ? { Authorization: `Bearer ${authToken}` }
      : {};
    const res = await fetch(`/api/game${path}`, {
      cache: 'no-store',
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
        ...(options.headers ?? {}),
      },
    });
    const json = (await res.json()) as ApiResponse<T>;
    return json;
  } catch {
    return { ok: false, error: 'Connexion au serveur impossible.' };
  }
}

export function getLocalSeat(
  snap: RoomSnapshot | null,
  playerId: string,
): TeamSeat | null {
  if (!snap || snap.mode !== '2v2' || !snap.seats) return null;
  for (const seat of ['A', 'B', 'C', 'D'] as const) {
    if (snap.seats[seat]?.id === playerId) return seat;
  }
  return null;
}

export function getLocalSymbol(
  snap: RoomSnapshot | null,
  playerId: string,
): Player | null {
  if (!snap) return null;
  const seat = getLocalSeat(snap, playerId);
  if (seat) return TEAM_SEAT_SYMBOL[seat];
  if (snap.players.X?.id === playerId) return 'X';
  if (snap.players.O?.id === playerId) return 'O';
  return null;
}

function isLocalTurn(snap: RoomSnapshot, playerId: string): boolean {
  if (snap.phase !== 'playing') return false;
  if (snap.mode === '2v2') {
    const seat = getLocalSeat(snap, playerId);
    return seat !== null && snap.activeSeat === seat;
  }
  const local = getLocalSymbol(snap, playerId);
  return local !== null && snap.gameState.currentPlayer === local;
}

/**
 * Rythme de synchronisation : rapide quand on attend le coup adverse (ou en spectateur),
 * plus lent quand c'est à nous (on ne fait qu'entretenir la présence),
 * très lent onglet masqué (juste assez pour ne pas être compté absent).
 */
function nextPollDelay(
  snap: RoomSnapshot | null,
  playerId: string,
  clockOffsetMs: number,
): number {
  if (typeof document !== 'undefined' && document.hidden) return 4000;
  if (!snap) return 1000;
  if (snap.phase === 'waiting') {
    if (snap.countdownEndsAt) {
      const remaining = snap.countdownEndsAt - (Date.now() + clockOffsetMs);
      if (remaining <= 0) return 180;
      return Math.min(400, Math.max(120, remaining + 60));
    }
    return 650;
  }
  if (snap.phase === 'finished') return 1400;
  const base = isLocalTurn(snap, playerId) ? 1300 : 420;

  // À l'approche de la limite par coup, on interroge le serveur juste après
  // l'échéance pour afficher sans attendre le coup joué d'office.
  if (snap.turnStartedAt !== null) {
    const limit = snap.moveTimeLimitMs ?? MOVE_TIME_LIMIT_MS;
    const deadline = snap.turnStartedAt + limit + MOVE_TIMEOUT_GRACE_MS + 120;
    const untilDeadline = deadline - (Date.now() + clockOffsetMs);
    if (untilDeadline <= 0) return 350;
    return Math.min(base, Math.max(200, untilDeadline));
  }
  return base;
}

export function useOnlineGame(
  playerId: string,
  profileId: string,
  authToken: string | null = null,
) {
  const prevSnapshotRef = useRef<RoomSnapshot | null>(null);
  const versionRef = useRef<number>(0);
  const lastPseudoRef = useRef<string>('Joueur 1');
  const moveInFlightRef = useRef(false);
  const clockOffsetRef = useRef(0);
  const authTokenRef = useRef<string | null>(authToken);
  authTokenRef.current = authToken;

  const [connected, setConnected] = useState(false);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>('connecting');
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [peekInfo, setPeekInfo] = useState<RoomPeekInfo | null>(null);
  const [peekError, setPeekError] = useState<string | null>(null);
  const [matchmaking, setMatchmaking] = useState<MatchmakingState>({
    searching: false,
    timeControl: null,
    queueSize: 0,
  });
  const [playerElo, setPlayerElo] = useState<{
    profile: EloProfile;
    tier: string;
  }>(() => {
    const def = createDefaultEloProfile();
    return { profile: def, tier: getEloTier(def.rating).label };
  });
  const [stats, setStats] = useState<PlayerStatsPayload | null>(null);
  const [statsLoading, setStatsLoading] = useState<boolean>(false);
  const [lobby, setLobby] = useState<LobbyStats | null>(null);
  const [leaderboard, setLeaderboard] = useState<LeaderboardPayload | null>(null);
  const [leaderboardLoading, setLeaderboardLoading] = useState(false);

  const fetchLeaderboard = useCallback(async () => {
    setLeaderboardLoading(true);
    const res = await apiRequest<LeaderboardPayload>(
      '/leaderboard',
      { method: 'GET' },
      authTokenRef.current,
    );
    setLeaderboardLoading(false);
    if (res.ok && res.data) {
      setLeaderboard(res.data);
    }
  }, []);

  const fetchProfile = useCallback(
    async (pseudo: string) => {
      const clean = pseudo.trim() || 'Joueur 1';
      lastPseudoRef.current = clean;
      const res = await apiRequest<{ profile: EloProfile; tier: string }>(
        `/profile?profileId=${encodeURIComponent(profileId)}&pseudo=${encodeURIComponent(clean)}`,
        { method: 'GET' },
        authTokenRef.current,
      );
      if (res.ok && res.data) {
        setPlayerElo({ ...res.data, profile: normalizeEloProfile(res.data.profile) });
      }
    },
    [profileId],
  );

  const fetchStats = useCallback(
    async (pseudo: string) => {
      const clean = pseudo.trim() || lastPseudoRef.current || 'Joueur 1';
      lastPseudoRef.current = clean;
      setStatsLoading(true);
      const res = await apiRequest<PlayerStatsPayload>(
        `/stats?profileId=${encodeURIComponent(profileId)}&pseudo=${encodeURIComponent(clean)}`,
        { method: 'GET' },
        authTokenRef.current,
      );
      setStatsLoading(false);
      if (res.ok && res.data) {
        const profile = normalizeEloProfile(res.data.profile);
        setStats({ ...res.data, profile });
        setPlayerElo({
          profile,
          tier: res.data.tier,
        });
      }
    },
    [profileId],
  );

  const handleIncomingSnapshot = useCallback(
    (next: RoomSnapshot, version?: number) => {
      const prev = prevSnapshotRef.current;
      if (typeof version === 'number') {
        versionRef.current = version;
      }

      if (
        prev &&
        prev.code === next.code &&
        prev.gameNumber === next.gameNumber
      ) {
        const localSymbol = getLocalSymbol(next, playerId);
        const localSeat = getLocalSeat(next, playerId);
        const tension = getBoardTension(next.gameState);

        // Emote reçu d'un autre joueur
        if (
          next.lastEmote &&
          next.lastEmote.id !== prev.lastEmote?.id &&
          next.lastEmote.senderId !== playerId
        ) {
          soundEngine.playEmote(next.lastEmote.emote);
        }

        if (prev.phase === 'playing' && next.phase === 'finished') {
          // Le dernier coup garde son propre son
          const finalRecord =
            next.gameState.moveHistory.length > prev.gameState.moveHistory.length
              ? next.gameState.moveHistory[next.gameState.moveHistory.length - 1]
              : null;
          if (finalRecord?.capturedBoard) {
            soundEngine.playCapture(finalRecord.player, true);
          }

          // Le son de fin accompagne l'arrivée de l'encre (voir MatchOutcome)
          if (next.endReason === 'aborted' || !next.matchWinner) {
            window.setTimeout(() => soundEngine.playDraw(), 350);
            haptics.draw();
          } else if (localSymbol === null || localSymbol === next.matchWinner) {
            window.setTimeout(() => soundEngine.playVictory(), 850);
            haptics.victory();
          } else {
            window.setTimeout(() => soundEngine.playDefeat(), 350);
            haptics.defeat();
          }
          void fetchProfile(lastPseudoRef.current);
          void fetchStats(lastPseudoRef.current);
        } else if (
          next.gameState.moveHistory.length > prev.gameState.moveHistory.length
        ) {
          const lastRecord =
            next.gameState.moveHistory[next.gameState.moveHistory.length - 1];
          if (lastRecord) {
            if (lastRecord.auto) {
              soundEngine.playAutoMove();
              haptics.freeMove();
            } else if (lastRecord.capturedBoard) {
              soundEngine.playCapture(lastRecord.player, tension === 'match-point');
              haptics.capture();
            } else {
              soundEngine.playMove(lastRecord.player, tension);
              if (lastRecord.triggeredFreeMove) {
                haptics.freeMove();
              } else if (lastRecord.player === localSymbol) {
                haptics.move();
              } else {
                haptics.opponentMove();
              }
            }
            if (lastRecord.triggeredFreeMove && next.phase === 'playing') {
              soundEngine.playFreeMove();
            }
            // En 2v2, petit double-toc quand le relais arrive sur notre siège
            if (
              next.mode === '2v2' &&
              next.phase === 'playing' &&
              localSeat !== null &&
              next.activeSeat === localSeat &&
              prev.activeSeat !== localSeat
            ) {
              window.setTimeout(() => soundEngine.playTurnRelay(), 180);
            }
          }
        }
      }

      prevSnapshotRef.current = next;
      clockOffsetRef.current = next.serverNow - Date.now();
      setClockOffsetMs(clockOffsetRef.current);
      setSnapshot(next);
      setConnected(true);
      setConnectionStatus('connected');
      setError(null);
    },
    [playerId, fetchProfile, fetchStats],
  );

  // Initial health check
  useEffect(() => {
    let active = true;
    const checkHealth = async () => {
      const res = await apiRequest<{ serverNow: number }>('/health', {
        method: 'GET',
      });
      if (!active) return;
      if (res.ok) {
        setConnected(true);
        setConnectionStatus('connected');
      } else {
        setConnected(false);
        setConnectionStatus('offline');
      }
    };
    void checkHealth();
    return () => {
      active = false;
    };
  }, []);

  // Synchronisation du salon, à rythme adaptatif
  const activeRoomCode = snapshot?.code ?? null;
  useEffect(() => {
    if (!activeRoomCode) return;

    let cancelled = false;
    let inFlight = false;
    let timer: number | undefined;

    const pollRoom = async () => {
      if (cancelled || inFlight || moveInFlightRef.current) return;
      inFlight = true;
      const requestedVersion = versionRef.current;
      try {
        const res = await apiRequest<{
          unchanged?: boolean;
          serverNow?: number;
          snapshot?: RoomSnapshot;
          version?: number;
        }>(
          `/rooms/${encodeURIComponent(activeRoomCode)}/state?playerId=${encodeURIComponent(playerId)}&version=${requestedVersion}`,
          { method: 'GET' },
        );

        // Un coup est parti entre-temps : cette réponse est déjà périmée
        if (cancelled || moveInFlightRef.current) return;
        if (res.ok && res.data) {
          if (res.data.snapshot) {
            const isStale =
              typeof res.data.version === 'number' &&
              res.data.version < versionRef.current;
            if (!isStale) {
              handleIncomingSnapshot(res.data.snapshot, res.data.version);
            }
          } else if (typeof res.data.serverNow === 'number') {
            clockOffsetRef.current = res.data.serverNow - Date.now();
            setClockOffsetMs(clockOffsetRef.current);
            setConnected(true);
            setConnectionStatus('connected');
          }
        } else if (res.error) {
          setError(res.error);
        }
      } finally {
        inFlight = false;
      }
    };

    const loop = async () => {
      await pollRoom();
      if (!cancelled) {
        timer = window.setTimeout(
          () => void loop(),
          nextPollDelay(prevSnapshotRef.current, playerId, clockOffsetRef.current),
        );
      }
    };
    timer = window.setTimeout(() => void loop(), 250);

    const onVisibility = () => {
      if (!document.hidden) {
        void pollRoom();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeRoomCode, playerId, handleIncomingSnapshot]);

  // Activité en direct affichée sur l'accueil (hors partie)
  useEffect(() => {
    if (activeRoomCode) return;
    let cancelled = false;
    const fetchLobby = async () => {
      if (document.hidden) return;
      const res = await apiRequest<LobbyStats>('/lobby', { method: 'GET' });
      if (!cancelled && res.ok && res.data) {
        setLobby(res.data);
      }
    };
    void fetchLobby();
    const interval = window.setInterval(() => void fetchLobby(), 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [activeRoomCode]);

  // Poll matchmaking queue while searching
  useEffect(() => {
    if (!matchmaking.searching) return;

    let cancelled = false;
    let inFlight = false;

    const pollMatchmaking = async () => {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const res = await apiRequest<{
          matched: boolean;
          code?: string;
          snapshot?: RoomSnapshot;
          version?: number;
          queueSize?: number;
          expired?: boolean;
        }>('/matchmaking/poll', {
          method: 'POST',
          body: JSON.stringify({ playerId }),
        });

        if (cancelled || !res.ok || !res.data) return;

        if (res.data.matched && res.data.snapshot) {
          setMatchmaking({ searching: false, timeControl: null, queueSize: 0 });
          handleIncomingSnapshot(res.data.snapshot, res.data.version);
        } else if (res.data.expired) {
          setMatchmaking({ searching: false, timeControl: null, queueSize: 0 });
        } else if (typeof res.data.queueSize === 'number') {
          setMatchmaking((prev) => ({
            ...prev,
            queueSize: res.data!.queueSize!,
          }));
        }
      } finally {
        inFlight = false;
      }
    };

    const interval = window.setInterval(() => {
      void pollMatchmaking();
    }, 900);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [matchmaking.searching, playerId, handleIncomingSnapshot]);

  const clearError = useCallback(() => setError(null), []);

  const createRoom = useCallback(
    async (params: {
      pseudo: string;
      timeControl: TimeControl;
      mode?: RoomMode;
    }): Promise<RoomSnapshot | null> => {
      setIsBusy(true);
      setError(null);
      const clean = params.pseudo.trim();
      if (clean) lastPseudoRef.current = clean;

      const res = await apiRequest<{ snapshot: RoomSnapshot; version: number }>(
        '/rooms',
        {
          method: 'POST',
          body: JSON.stringify({
            playerId,
            profileId,
            pseudo: params.pseudo,
            timeControl: params.timeControl,
            mode: params.mode ?? '1v1',
          }),
        },
        authTokenRef.current,
      );
      setIsBusy(false);

      if (!res.ok || !res.data) {
        setError(res.error ?? 'Impossible de créer le salon.');
        return null;
      }
      handleIncomingSnapshot(res.data.snapshot, res.data.version);
      return res.data.snapshot;
    },
    [playerId, profileId, handleIncomingSnapshot],
  );

  const peekRoom = useCallback(async (code: string): Promise<RoomPeekInfo | null> => {
    setPeekError(null);
    const res = await apiRequest<{ info: RoomPeekInfo }>(
      `/rooms/${encodeURIComponent(code)}/peek`,
      { method: 'GET' },
    );
    if (!res.ok || !res.data) {
      setPeekInfo(null);
      setPeekError(res.error ?? 'Salon introuvable ou expiré.');
      return null;
    }
    setPeekInfo(res.data.info);
    setPeekError(null);
    return res.data.info;
  }, []);

  const joinRoom = useCallback(
    async (params: {
      code: string;
      pseudo: string;
    }): Promise<RoomSnapshot | null> => {
      setIsBusy(true);
      setError(null);
      const clean = params.pseudo.trim();
      if (clean) lastPseudoRef.current = clean;

      const res = await apiRequest<{ snapshot: RoomSnapshot; version: number }>(
        `/rooms/${encodeURIComponent(params.code)}/join`,
        {
          method: 'POST',
          body: JSON.stringify({
            playerId,
            profileId,
            pseudo: params.pseudo,
          }),
        },
        authTokenRef.current,
      );
      setIsBusy(false);

      if (!res.ok || !res.data) {
        setError(res.error ?? 'Impossible de rejoindre ce salon.');
        return null;
      }
      setPeekInfo(null);
      setPeekError(null);
      handleIncomingSnapshot(res.data.snapshot, res.data.version);
      return res.data.snapshot;
    },
    [playerId, profileId, handleIncomingSnapshot],
  );

  /**
   * Coup optimiste : le coup est validé localement avec le même moteur que
   * le serveur et affiché instantanément (son + vibration compris), puis le
   * serveur confirme. En cas de refus, on revient à l'état précédent.
   */
  const playMove = useCallback(
    async (move: Move) => {
      const current = prevSnapshotRef.current;
      if (!current || moveInFlightRef.current) return;

      const localSymbol = getLocalSymbol(current, playerId);
      const localSeat = getLocalSeat(current, playerId);
      if (
        !localSymbol ||
        current.phase !== 'playing' ||
        current.gameState.currentPlayer !== localSymbol ||
        (current.mode === '2v2' && current.activeSeat !== localSeat)
      ) {
        return;
      }

      const local = applyMove(current.gameState, move, localSymbol);
      if (!local.ok) return;

      const serverNowEstimate = Date.now() + clockOffsetRef.current;

      // Temps du coup écoulé : le serveur va jouer d'office, inutile d'envoyer
      if (
        current.turnStartedAt !== null &&
        serverNowEstimate >
          current.turnStartedAt +
            (current.moveTimeLimitMs ?? MOVE_TIME_LIMIT_MS) +
            MOVE_TIMEOUT_GRACE_MS
      ) {
        return;
      }

      moveInFlightRef.current = true;

      let clocks = current.clocks ? { ...current.clocks } : null;
      if (clocks && current.turnStartedAt !== null) {
        const elapsed = Math.max(0, serverNowEstimate - current.turnStartedAt);
        clocks = { ...clocks, [localSymbol]: Math.max(0, clocks[localSymbol] - elapsed) };
      }

      const nextState = localSeat
        ? {
            ...local.state,
            moveHistory: local.state.moveHistory.map((r, i) =>
              i === local.state.moveHistory.length - 1 ? { ...r, seat: localSeat } : r,
            ),
          }
        : local.state;

      const nextOrder =
        current.mode === '2v2'
          ? (nextState.startingPlayer === 'X'
              ? (['A', 'C', 'B', 'D'] as const)
              : (['C', 'A', 'D', 'B'] as const))
          : null;
      const optimistic: RoomSnapshot = {
        ...current,
        gameState: nextState,
        activeSeat:
          nextOrder && nextState.status === 'playing'
            ? nextOrder[nextState.moveHistory.length % 4]
            : null,
        clocks,
        turnStartedAt: serverNowEstimate,
      };

      const tension = getBoardTension(nextState);
      const lastRecord = nextState.moveHistory[nextState.moveHistory.length - 1];
      if (lastRecord?.capturedBoard) {
        soundEngine.playCapture(localSymbol, tension === 'match-point');
        haptics.capture();
      } else {
        soundEngine.playMove(localSymbol, tension);
        if (lastRecord?.triggeredFreeMove) {
          haptics.freeMove();
        } else {
          haptics.move();
        }
      }
      if (lastRecord?.triggeredFreeMove && nextState.status === 'playing') {
        soundEngine.playFreeMove();
      }

      prevSnapshotRef.current = optimistic;
      setSnapshot(optimistic);

      try {
        const res = await apiRequest<{
          snapshot?: RoomSnapshot;
          version?: number;
        }>(`/rooms/${encodeURIComponent(current.code)}/move`, {
          method: 'POST',
          body: JSON.stringify({ playerId, move }),
        });

        if (res.data?.snapshot) {
          handleIncomingSnapshot(res.data.snapshot, res.data.version);
        } else if (!res.ok) {
          prevSnapshotRef.current = current;
          setSnapshot(current);
        }
        if (!res.ok && res.error) {
          setError(res.error);
        }
      } finally {
        moveInFlightRef.current = false;
      }
    },
    [playerId, handleIncomingSnapshot],
  );

  const switchSeat = useCallback(
    async (targetSeat: TeamSeat) => {
      const current = prevSnapshotRef.current;
      if (!current || current.mode !== '2v2' || current.phase !== 'waiting') return;
      const res = await apiRequest<{ snapshot: RoomSnapshot; version: number }>(
        `/rooms/${encodeURIComponent(current.code)}/seat`,
        {
          method: 'POST',
          body: JSON.stringify({ playerId, targetSeat }),
        },
      );
      if (res.ok && res.data) {
        haptics.tap();
        handleIncomingSnapshot(res.data.snapshot, res.data.version);
      } else if (res.error) {
        setError(res.error);
      }
    },
    [playerId, handleIncomingSnapshot],
  );

  const confirmReady = useCallback(
    async (ready?: boolean) => {
      const current = prevSnapshotRef.current;
      if (!current || current.phase !== 'waiting') return;
      const res = await apiRequest<{ snapshot: RoomSnapshot; version: number }>(
        `/rooms/${encodeURIComponent(current.code)}/ready`,
        {
          method: 'POST',
          body: JSON.stringify({
            playerId,
            ...(typeof ready === 'boolean' ? { ready } : {}),
          }),
        },
      );
      if (res.ok && res.data) {
        haptics.tap();
        handleIncomingSnapshot(res.data.snapshot, res.data.version);
      } else if (res.error) {
        setError(res.error);
      }
    },
    [playerId, handleIncomingSnapshot],
  );

  const sendEmote = useCallback(
    async (emote: EmoteId): Promise<boolean> => {
      const current = prevSnapshotRef.current;
      if (!current) return false;
      soundEngine.playEmote(emote);
      haptics.tap();
      const res = await apiRequest<{ snapshot: RoomSnapshot; version: number }>(
        `/rooms/${encodeURIComponent(current.code)}/emote`,
        {
          method: 'POST',
          body: JSON.stringify({ playerId, emote }),
        },
      );
      if (res.ok && res.data) {
        handleIncomingSnapshot(res.data.snapshot, res.data.version);
        return true;
      }
      return false;
    },
    [playerId, handleIncomingSnapshot],
  );

  const resign = useCallback(async () => {
    const current = prevSnapshotRef.current;
    if (!current) return;

    const res = await apiRequest<{ snapshot: RoomSnapshot; version: number }>(
      `/rooms/${encodeURIComponent(current.code)}/resign`,
      {
        method: 'POST',
        body: JSON.stringify({ playerId }),
      },
    );
    if (res.ok && res.data) {
      handleIncomingSnapshot(res.data.snapshot, res.data.version);
    } else if (res.error) {
      setError(res.error);
    }
  }, [playerId, handleIncomingSnapshot]);

  const requestRematch = useCallback(async () => {
    const current = prevSnapshotRef.current;
    if (!current) return;

    const res = await apiRequest<{ snapshot: RoomSnapshot; version: number }>(
      `/rooms/${encodeURIComponent(current.code)}/rematch`,
      {
        method: 'POST',
        body: JSON.stringify({ playerId }),
      },
    );
    if (res.ok && res.data) {
      handleIncomingSnapshot(res.data.snapshot, res.data.version);
    } else if (res.error) {
      setError(res.error);
    }
  }, [playerId, handleIncomingSnapshot]);

  const leaveRoom = useCallback(() => {
    const current = prevSnapshotRef.current;
    prevSnapshotRef.current = null;
    versionRef.current = 0;
    setSnapshot(null);
    setPeekInfo(null);
    setPeekError(null);
    setError(null);

    if (current) {
      void apiRequest(`/rooms/${encodeURIComponent(current.code)}/leave`, {
        method: 'POST',
        keepalive: true,
        body: JSON.stringify({ playerId }),
      });
    }
  }, [playerId]);

  const joinMatchmaking = useCallback(
    async (params: { pseudo: string; timeControl: TimeControl }) => {
      setError(null);
      const clean = params.pseudo.trim();
      if (clean) lastPseudoRef.current = clean;
      setMatchmaking({
        searching: true,
        timeControl: params.timeControl,
        queueSize: 1,
      });

      const res = await apiRequest<{
        matched: boolean;
        code?: string;
        snapshot?: RoomSnapshot;
        version?: number;
        queueSize?: number;
      }>(
        '/matchmaking/join',
        {
          method: 'POST',
          body: JSON.stringify({
            playerId,
            profileId,
            pseudo: params.pseudo,
            timeControl: params.timeControl,
          }),
        },
        authTokenRef.current,
      );

      if (!res.ok || !res.data) {
        setMatchmaking({ searching: false, timeControl: null, queueSize: 0 });
        setError(res.error ?? 'Impossible de rejoindre le matchmaking.');
        return;
      }

      if (res.data.matched && res.data.snapshot) {
        setMatchmaking({ searching: false, timeControl: null, queueSize: 0 });
        handleIncomingSnapshot(res.data.snapshot, res.data.version);
      } else if (typeof res.data.queueSize === 'number') {
        setMatchmaking((prev) => ({
          ...prev,
          queueSize: res.data!.queueSize!,
        }));
      }
    },
    [playerId, profileId, handleIncomingSnapshot],
  );

  const cancelMatchmaking = useCallback(() => {
    setMatchmaking({ searching: false, timeControl: null, queueSize: 0 });
    void apiRequest('/matchmaking/cancel', {
      method: 'POST',
      keepalive: true,
      body: JSON.stringify({ playerId }),
    });
  }, [playerId]);

  const enterRoomSnapshot = useCallback(
    (snap: RoomSnapshot, version: number) => {
      versionRef.current = version;
      setPeekInfo(null);
      setPeekError(null);
      handleIncomingSnapshot(snap);
    },
    [handleIncomingSnapshot],
  );

  return {
    connected,
    connectionStatus,
    snapshot,
    clockOffsetMs,
    error,
    clearError,
    isBusy,
    peekInfo,
    peekError,
    matchmaking,
    playerElo,
    stats,
    statsLoading,
    lobby,
    leaderboard,
    leaderboardLoading,
    fetchLeaderboard,
    fetchProfile,
    fetchStats,
    createRoom,
    peekRoom,
    joinRoom,
    enterRoomSnapshot,
    playMove,
    switchSeat,
    confirmReady,
    sendEmote,
    resign,
    requestRematch,
    leaveRoom,
    joinMatchmaking,
    cancelMatchmaking,
  };
}
