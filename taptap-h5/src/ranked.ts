export type RankedRequestOptions = {
  /** Leave unset to use managed TapTap cloud login. Never sent in the URL. */
  cloudToken?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};
export type RankedSeason = { ladderId: string; seasonId: string };
export type RankedTier = { id: string; name: string; min: number };
export type MatchOutcome = "win" | "loss" | "draw";
export type RankedMatch = {
  matchId: string;
  mode: "ranked" | "history";
  modeId: string;
  ladderId: string | null;
  seasonId: string | null;
  status: "running" | "pending" | "settled" | "invalid" | "blocked";
  startedAt: number;
  finishedAt: number | null;
  seat?: number;
  teamIndex?: number;
  result?: MatchOutcome;
  reason?: string;
  roster?: {
    seat: number;
    teamIndex: number;
    /** Premade group within this match. Null for solo players. Older records may omit this field. */
    partyIndex?: number | null;
    publicUserId: string;
    result: MatchOutcome;
    score?: number;
  }[];
  ruleVersion?: string;
  ratingBefore?: number;
  ratingAfter?: number;
  tierBefore?: RankedTier;
  tierAfter?: RankedTier;
  requestedDelta?: number;
  delta?: number;
};
export type RankedProfile = {
  rating: number;
  rank: number | null;
  tier: RankedTier;
  nextTier: RankedTier | null;
  wins: number;
  losses: number;
  draws: number;
  streak: number;
  highest: number;
  revision: number;
  ruleVersion: string;
};
export type RankedHistoryOptions = RankedRequestOptions &
  Partial<RankedSeason> & {
    modeId?: string;
    mode?: "ranked" | "history";
    cursor?: string;
  };
export type RankedBoardEntry = { publicUserId: string; rank: number; rating: number; tier: RankedTier };
type ReadRanked = <T>(path: string, options: RankedRequestOptions) => Promise<T>;

export class GameAlgoRankedClient {
  private readonly read: ReadRanked;

  constructor(read: ReadRanked) {
    this.read = read;
  }

  getMatch(matchId: string, options: RankedRequestOptions = {}): Promise<RankedMatch> {
    return this.read("match?matchId=" + encodeURIComponent(matchId), options);
  }

  listMyMatches(options: RankedHistoryOptions = {}): Promise<{ items: RankedMatch[]; nextCursor: string | null }> {
    const query: string[] = [];
    for (const key of ["modeId", "mode", "ladderId", "seasonId", "cursor"] as const) {
      const value = options[key];
      if (value) query.push(key + "=" + encodeURIComponent(value));
    }
    return this.read("matches" + (query.length ? "?" + query.join("&") : ""), options);
  }

  getMyRank(options: RankedSeason & RankedRequestOptions): Promise<RankedProfile> {
    return this.read("rank?" + seasonQuery(options), options);
  }

  getLeaderboard(options: RankedSeason & RankedRequestOptions): Promise<{ items: RankedBoardEntry[] }> {
    return this.read("board?" + seasonQuery(options), options);
  }
}

function seasonQuery({ ladderId, seasonId }: RankedSeason): string {
  return "ladderId=" + encodeURIComponent(ladderId) + "&seasonId=" + encodeURIComponent(seasonId);
}
