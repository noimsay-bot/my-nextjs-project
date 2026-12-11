import { getUsers, isTeamLeadScoringExcludedRole } from "@/lib/auth/storage";
import {
  getPortalSession,
  getPortalSupabaseClient,
  getSupabaseStorageErrorMessage,
  isSupabaseSchemaMissingError,
} from "@/lib/supabase/portal";
import {
  emitTeamLeadStorageStatus,
  FinalCutPersonCard,
  TeamLeadBestReportQuarterNumber,
  TeamLeadBestReportQuarterSnapshot,
  getContributionCards,
  getContributionPeriod,
  getFinalCutCards,
  getTeamLeadBestReportResultsWorkspace,
  getTeamLeadSchedules,
  refreshTeamLeadMetaState,
} from "@/lib/team-lead/storage";
import { getTeamLeadEvaluationYear } from "@/lib/team-lead/evaluation-year";
import { getMemberTeamState, type MemberTeam } from "@/lib/team-lead/member-teams";
import { teamLeadProtectedState } from "@/lib/team-lead/e2e-state";

export const TEAM_LEAD_SCOREBOARD_EVENT = "j-team-lead-scoreboard-updated";
const TEAM_LEAD_SCOREBOARD_STATE_KEY = "scoreboard_v1";
export const TEAM_LEAD_SCORE_BASE = 20;

export type TeamLeadManualScoreCategory = "broadcastAccident" | "liveSafety";

export interface TeamLeadScoreItem {
  id: string;
  label: string;
  score: number;
}

export interface TeamLeadManualScoreCard {
  name: string;
  baseScore: number;
  manualScore: number;
  totalScore: number;
  items: TeamLeadScoreItem[];
}

export interface FinalCutQuarterGroup {
  key: string;
  year: number;
  quarter: 1 | 2 | 3 | 4;
  monthKeys: string[];
}

export interface FinalCutQuarterScoreItem {
  key: string;
  label: string;
  itemCount: number;
  earnedScore: number;
  ratePercent: number;
  convertedScore: number;
}

export interface TeamLeadOverallScoreCard {
  name: string;
  totalScore: number;
  finalCutScore: number;
  videoReviewScore: number;
  contributionScore: number;
  broadcastAccidentScore: number;
  liveSafetyScore: number;
  finalCutQuarterScores: FinalCutQuarterScoreItem[];
}

/** 종합점수 순위 구분: 팀원(팀원·관리자·평가자 포함)과 출입처. 팀별 순위에서는 섞지 않고, 종합순위(all)에는 모두 넣는다. */
export type TeamLeadRankingKind = "member" | "outlet";

export type TeamLeadRankingGroupKey = "all" | "team1-member" | "team1-outlet" | "team2-member" | "team2-outlet";

export interface TeamLeadRankedOverallScoreCard extends TeamLeadOverallScoreCard {
  rank: number;
  team: MemberTeam | null;
  kind: TeamLeadRankingKind;
}

export interface TeamLeadOverallRankingGroup {
  key: TeamLeadRankingGroupKey;
  label: string;
  team: MemberTeam | null;
  /** null이면 팀원·출입처 모두 포함(종합순위) */
  kind: TeamLeadRankingKind | null;
  cards: TeamLeadRankedOverallScoreCard[];
}

export interface TeamLeadOverallMemberInfo {
  team: MemberTeam | null;
  kind: TeamLeadRankingKind;
}

export type TeamLeadSummaryQuarterKey = "12-2" | "3-5" | "6-8" | "9-11";

export interface TeamLeadQuarterSummaryScore {
  key: TeamLeadSummaryQuarterKey;
  label: string;
  score: number;
}

export interface TeamLeadWeightedQuarterSummaryRow {
  name: string;
  totalScore: number;
  convertedScore: number;
  quarterScores: TeamLeadQuarterSummaryScore[];
}

export interface TeamLeadFinalCutSummaryQuarter {
  key: TeamLeadSummaryQuarterKey;
  label: string;
  itemCount: number;
  earnedScore: number;
  ratePercent: number;
}

export interface TeamLeadFinalCutSummaryRow {
  name: string;
  totalItemCount: number;
  totalEarnedScore: number;
  overallRatePercent: number;
  convertedScore: number;
  quarterScores: TeamLeadFinalCutSummaryQuarter[];
}

interface TeamLeadScoreboardStore {
  broadcastAccident: Record<string, Record<string, TeamLeadScoreItem[]>>;
  liveSafety: Record<string, Record<string, TeamLeadScoreItem[]>>;
  selectedFinalCutQuarterKeys: Record<string, string[]>;
}

interface TeamLeadStateRow {
  key: string;
  state: unknown;
}

const SUMMARY_QUARTERS = [
  { key: "12-2", label: "12-2월" },
  { key: "3-5", label: "3-5월" },
  { key: "6-8", label: "6-8월" },
  { key: "9-11", label: "9-11월" },
] as const satisfies ReadonlyArray<{ key: TeamLeadSummaryQuarterKey; label: string }>;

let scoreboardCache = createEmptyScoreboardStore();
let videoReviewQuarterCache: TeamLeadBestReportQuarterSnapshot[] = [];
let scoreboardRefreshPromise: Promise<void> | null = null;

function roundScore(score: number) {
  return Math.round(score * 10) / 10;
}

function createEmptyScoreboardStore(): TeamLeadScoreboardStore {
  return {
    broadcastAccident: {},
    liveSafety: {},
    selectedFinalCutQuarterKeys: {},
  };
}

function normalizeScoreItem(item: Partial<TeamLeadScoreItem> | undefined): TeamLeadScoreItem | null {
  if (!item) return null;
  const label = typeof item.label === "string" ? item.label.trim() : "";
  if (!label) return null;

  return {
    id: typeof item.id === "string" && item.id ? item.id : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    label,
    score: roundScore(Number(item.score) || 0),
  };
}

function normalizeManualScoreYearStore(store: unknown) {
  if (!store || typeof store !== "object") return {} as Record<string, TeamLeadScoreItem[]>;

  return Object.fromEntries(
    Object.entries(store as Record<string, unknown>).map(([name, items]) => [
      name,
      Array.isArray(items)
        ? items
            .map((item) => normalizeScoreItem(item as Partial<TeamLeadScoreItem> | undefined))
            .filter((item): item is TeamLeadScoreItem => Boolean(item))
        : [],
    ]),
  ) as Record<string, TeamLeadScoreItem[]>;
}

function normalizeManualScoreStore(store: unknown) {
  if (!store || typeof store !== "object") return {} as Record<string, Record<string, TeamLeadScoreItem[]>>;
  const record = store as Record<string, unknown>;
  const hasLegacyShape = Object.values(record).some((value) => Array.isArray(value));

  if (hasLegacyShape) {
    return {
      [String(getTeamLeadEvaluationYear())]: normalizeManualScoreYearStore(record),
    };
  }

  return Object.fromEntries(
    Object.entries(record).map(([yearKey, yearStore]) => [yearKey, normalizeManualScoreYearStore(yearStore)]),
  ) as Record<string, Record<string, TeamLeadScoreItem[]>>;
}

function normalizeSelectedQuarterKeys(value: unknown) {
  if (!Array.isArray(value)) return [] as string[];

  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeSelectedQuarterKeyStore(value: unknown) {
  if (!value || typeof value !== "object") return {} as Record<string, string[]>;
  const record = value as Record<string, unknown>;
  const hasLegacyShape = Array.isArray(value);

  if (hasLegacyShape) {
    return {
      [String(getTeamLeadEvaluationYear())]: normalizeSelectedQuarterKeys(value),
    };
  }

  return Object.fromEntries(
    Object.entries(record).map(([yearKey, quarterKeys]) => [yearKey, normalizeSelectedQuarterKeys(quarterKeys)]),
  ) as Record<string, string[]>;
}

function normalizeScoreboardStore(store: unknown): TeamLeadScoreboardStore {
  if (!store || typeof store !== "object") return createEmptyScoreboardStore();

  const record = store as Partial<TeamLeadScoreboardStore>;
  return {
    broadcastAccident: normalizeManualScoreStore(record.broadcastAccident),
    liveSafety: normalizeManualScoreStore(record.liveSafety),
    selectedFinalCutQuarterKeys: normalizeSelectedQuarterKeyStore(record.selectedFinalCutQuarterKeys),
  };
}

function getScoreboardStore() {
  return normalizeScoreboardStore(scoreboardCache);
}

function saveScoreboardStore(store: TeamLeadScoreboardStore) {
  const normalized = normalizeScoreboardStore(store);
  const previous = normalizeScoreboardStore(scoreboardCache);
  scoreboardCache = normalized;

  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(TEAM_LEAD_SCOREBOARD_EVENT));
  }

  void (async () => {
    try {
      const session = await getPortalSession();
      if (!session?.approved) {
        throw new Error("승인된 로그인 세션이 필요합니다.");
      }

      // 암호화가 켜져 있으면 암호문으로 저장하고, 이 기기가 잠겨 있으면 저장을 거부한다.
      const storedState = await teamLeadProtectedState.prepareForWrite(TEAM_LEAD_SCOREBOARD_STATE_KEY, normalized);
      const supabase = await getPortalSupabaseClient();
      const { error } = await supabase.from("team_lead_state").upsert({
        key: TEAM_LEAD_SCOREBOARD_STATE_KEY,
        state: storedState,
        updated_by: session.id,
      });

      if (error) {
        throw new Error(error.message);
      }
    } catch (error) {
      emitTeamLeadStorageStatus({
        ok: false,
        message: error instanceof Error ? error.message : "종합 점수 저장에 실패했습니다. DB 기준 상태로 복구합니다.",
      });
      scoreboardCache = previous;

      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(TEAM_LEAD_SCOREBOARD_EVENT));
      }

      await refreshScoreboardState();
    }
  })();
}

export async function refreshScoreboardState() {
  if (scoreboardRefreshPromise) {
    return scoreboardRefreshPromise;
  }

  scoreboardRefreshPromise = (async () => {
    const session = await getPortalSession();
    if (!session?.approved) {
      scoreboardCache = createEmptyScoreboardStore();
      videoReviewQuarterCache = [];

      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(TEAM_LEAD_SCOREBOARD_EVENT));
      }
      return;
    }

    await refreshTeamLeadMetaState();

    const supabase = await getPortalSupabaseClient();
    const [{ data: stateRow, error: stateError }, nextVideoWorkspace] = await Promise.all([
      supabase
        .from("team_lead_state")
        .select("key, state")
        .eq("key", TEAM_LEAD_SCOREBOARD_STATE_KEY)
        .maybeSingle<TeamLeadStateRow>(),
      getTeamLeadBestReportResultsWorkspace(),
    ]);

    if (stateError) {
      const schemaError = stateError;

      if (isSupabaseSchemaMissingError(schemaError)) {
        console.warn(getSupabaseStorageErrorMessage(schemaError, "team_lead_state"));
        scoreboardCache = createEmptyScoreboardStore();
        videoReviewQuarterCache = [];

        if (typeof window !== "undefined") {
          window.dispatchEvent(new Event(TEAM_LEAD_SCOREBOARD_EVENT));
        }
        return;
      }

      throw new Error(stateError.message);
    }

    scoreboardCache = normalizeScoreboardStore(
      (await teamLeadProtectedState.read(TEAM_LEAD_SCOREBOARD_STATE_KEY, stateRow?.state)).state,
    );
    const liveQuarterHasScores = nextVideoWorkspace.rows.some((row) =>
      row.reviewerScores.some((score) => score.score !== null),
    );
    const effectiveVideoReviewQuarters = [
      ...nextVideoWorkspace.savedQuarters,
      ...(liveQuarterHasScores
        ? [
            {
              ...nextVideoWorkspace.nextQuarter,
              savedAt: "",
              reviewers: nextVideoWorkspace.reviewers,
              rows: nextVideoWorkspace.rows,
              reviewerDetails: nextVideoWorkspace.reviewerDetails,
            } satisfies TeamLeadBestReportQuarterSnapshot,
          ]
        : []),
    ];
    videoReviewQuarterCache = [...effectiveVideoReviewQuarters].sort(
      (left, right) => left.year - right.year || left.quarter - right.quarter,
    );

    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(TEAM_LEAD_SCOREBOARD_EVENT));
    }
  })().finally(() => {
    scoreboardRefreshPromise = null;
  });

  return scoreboardRefreshPromise;
}

function getManualStoreByCategory(
  store: TeamLeadScoreboardStore,
  category: TeamLeadManualScoreCategory,
  evaluationYear = getTeamLeadEvaluationYear(),
) {
  const yearStore = category === "broadcastAccident" ? store.broadcastAccident : store.liveSafety;
  return { ...(yearStore[String(evaluationYear)] ?? {}) };
}

function setManualStoreByCategory(
  store: TeamLeadScoreboardStore,
  category: TeamLeadManualScoreCategory,
  nextManualStore: Record<string, TeamLeadScoreItem[]>,
  evaluationYear = getTeamLeadEvaluationYear(),
) {
  if (category === "broadcastAccident") {
    return {
      ...store,
      broadcastAccident: {
        ...store.broadcastAccident,
        [String(evaluationYear)]: nextManualStore,
      },
    };
  }
  return {
    ...store,
    liveSafety: {
      ...store.liveSafety,
      [String(evaluationYear)]: nextManualStore,
    },
  };
}

function getEligibleUsers() {
  return Array.from(
    new Set(
      getUsers()
        .filter((user) => user.status === "ACTIVE")
        .filter((user) => !isTeamLeadScoringExcludedRole(user.role))
        .map((user) => user.username.trim())
        .filter(Boolean),
    ),
  ).sort((left, right) => left.localeCompare(right, "ko"));
}

function isEvaluationExcludedName(name: string) {
  const trimmedName = name.trim();
  if (!trimmedName) return true;
  return getUsers().some(
    (user) => user.status === "ACTIVE" && user.username.trim() === trimmedName && isTeamLeadScoringExcludedRole(user.role),
  );
}

export function getTeamLeadManualScoreItems(
  category: TeamLeadManualScoreCategory,
  name: string,
  evaluationYear = getTeamLeadEvaluationYear(),
) {
  const store = getScoreboardStore();
  const manualStore = getManualStoreByCategory(store, category, evaluationYear);
  return [...(manualStore[name.trim()] ?? [])];
}

export function updateTeamLeadManualScoreItems(
  category: TeamLeadManualScoreCategory,
  name: string,
  items: TeamLeadScoreItem[],
  evaluationYear = getTeamLeadEvaluationYear(),
) {
  const trimmedName = name.trim();
  if (!trimmedName) return;
  if (isEvaluationExcludedName(trimmedName)) return;

  const store = getScoreboardStore();
  const manualStore = getManualStoreByCategory(store, category, evaluationYear);
  const nextManualStore = {
    ...manualStore,
    [trimmedName]: items
      .map((item) => normalizeScoreItem(item))
      .filter((item): item is TeamLeadScoreItem => Boolean(item)),
  };

  saveScoreboardStore(setManualStoreByCategory(store, category, nextManualStore, evaluationYear));
}

function getManualScoreCards(category: TeamLeadManualScoreCategory, evaluationYear = getTeamLeadEvaluationYear()) {
  const names = getEligibleUsers();
  const store = getScoreboardStore();
  const manualStore = getManualStoreByCategory(store, category, evaluationYear);

  return names.map((name) => {
    const items = [...(manualStore[name] ?? [])];
    const manualScore = roundScore(items.reduce((sum, item) => sum + item.score, 0));

    return {
      name,
      baseScore: TEAM_LEAD_SCORE_BASE,
      manualScore,
      totalScore: roundScore(TEAM_LEAD_SCORE_BASE + manualScore),
      items,
    } satisfies TeamLeadManualScoreCard;
  });
}

export function getBroadcastAccidentCards(evaluationYear = getTeamLeadEvaluationYear()) {
  return getManualScoreCards("broadcastAccident", evaluationYear);
}

export function getLiveSafetyCards(evaluationYear = getTeamLeadEvaluationYear()) {
  return getManualScoreCards("liveSafety", evaluationYear);
}

function parseMonthKey(monthKey: string) {
  const [year, month] = monthKey.split("-").map(Number);
  return { year, month };
}

function getQuarterMeta(monthKey: string) {
  const { year, month } = parseMonthKey(monthKey);

  if (month === 12) {
    return { year: year + 1, quarter: 1 as const };
  }
  if (month >= 1 && month <= 2) {
    return { year, quarter: 1 as const };
  }
  if (month >= 3 && month <= 5) {
    return { year, quarter: 2 as const };
  }
  if (month >= 6 && month <= 8) {
    return { year, quarter: 3 as const };
  }
  return { year, quarter: 4 as const };
}

export function getQuarterKey(monthKey: string) {
  const meta = getQuarterMeta(monthKey);
  return `${meta.year}-Q${meta.quarter}`;
}

export function getFinalCutQuarterGroups() {
  const monthKeys = getTeamLeadSchedules().map((schedule) => schedule.monthKey);
  const quarterMap = new Map<string, FinalCutQuarterGroup>();

  monthKeys.forEach((monthKey) => {
    const meta = getQuarterMeta(monthKey);
    const key = getQuarterKey(monthKey);
    const current = quarterMap.get(key);

    if (current) {
      current.monthKeys.push(monthKey);
      return;
    }

    quarterMap.set(key, {
      key,
      year: meta.year,
      quarter: meta.quarter,
      monthKeys: [monthKey],
    });
  });

  return Array.from(quarterMap.values())
    .map((group) => ({
      ...group,
      monthKeys: [...group.monthKeys].sort((left, right) => left.localeCompare(right)),
    }))
    .sort((left, right) => left.year - right.year || left.quarter - right.quarter);
}

export function formatFinalCutQuarterLabel(group: FinalCutQuarterGroup) {
  return `${group.year}년 ${group.quarter}분기`;
}

export function getSelectedFinalCutQuarterKeys(evaluationYear = getTeamLeadEvaluationYear()) {
  return [...(getScoreboardStore().selectedFinalCutQuarterKeys[String(evaluationYear)] ?? [])];
}

export function addSelectedFinalCutQuarter(quarterKey: string, evaluationYear = getTeamLeadEvaluationYear()) {
  const trimmedKey = quarterKey.trim();
  if (!trimmedKey) return;

  const store = getScoreboardStore();
  const yearKey = String(evaluationYear);
  const currentSelection = store.selectedFinalCutQuarterKeys[yearKey] ?? [];
  if (currentSelection.includes(trimmedKey)) return;

  saveScoreboardStore({
    ...store,
    selectedFinalCutQuarterKeys: {
      ...store.selectedFinalCutQuarterKeys,
      [yearKey]: [...currentSelection, trimmedKey],
    },
  });
}

export function removeSelectedFinalCutQuarter(quarterKey: string, evaluationYear = getTeamLeadEvaluationYear()) {
  const trimmedKey = quarterKey.trim();
  if (!trimmedKey) return;

  const store = getScoreboardStore();
  const yearKey = String(evaluationYear);
  saveScoreboardStore({
    ...store,
    selectedFinalCutQuarterKeys: {
      ...store.selectedFinalCutQuarterKeys,
      [yearKey]: (store.selectedFinalCutQuarterKeys[yearKey] ?? []).filter((item) => item !== trimmedKey),
    },
  });
}

function getDecisionWeight(decision: FinalCutPersonCard["items"][number]["decision"]) {
  if (decision === "circle") return 1;
  if (decision === "triangle") return 0.5;
  return 0;
}

function getFinalCutQuarterScoreItems(card: FinalCutPersonCard | undefined, selectedQuarterKeys: string[]) {
  const quarterGroups = new Map(getFinalCutQuarterGroups().map((group) => [group.key, group] as const));

  return selectedQuarterKeys.map((quarterKey) => {
    const group = quarterGroups.get(quarterKey);
    const quarterItems = (card?.items ?? []).filter((item) => getQuarterKey(item.dateKey.slice(0, 7)) === quarterKey);
    const itemCount = quarterItems.length;
    const earnedScore = roundScore(quarterItems.reduce((sum, item) => sum + getDecisionWeight(item.decision), 0));
    const ratePercent = itemCount > 0 ? roundScore((earnedScore / itemCount) * 100) : 0;
    const convertedScore = itemCount > 0 ? roundScore((earnedScore / itemCount) * 10) : 0;

    return {
      key: quarterKey,
      label: group ? formatFinalCutQuarterLabel(group) : quarterKey,
      itemCount,
      earnedScore,
      ratePercent,
      convertedScore,
    } satisfies FinalCutQuarterScoreItem;
  });
}

function getContributionScoreMap(evaluationYear = getTeamLeadEvaluationYear()) {
  return new Map(getContributionCards(evaluationYear).map((card) => [card.name.trim(), card] as const));
}

function getVideoReviewScoreMap(evaluationYear = getTeamLeadEvaluationYear()) {
  return buildVideoReviewScoreMapFromQuarters(
    videoReviewQuarterCache.filter((quarter) => quarter.year === evaluationYear),
  );
}

function getBestReportSummaryQuarterKey(quarter: TeamLeadBestReportQuarterNumber): TeamLeadSummaryQuarterKey {
  if (quarter === 1) return "12-2";
  if (quarter === 2) return "3-5";
  if (quarter === 3) return "6-8";
  return "9-11";
}

function buildVideoReviewScoreMapFromQuarters(quarters: TeamLeadBestReportQuarterSnapshot[]) {
  const rawScoreMap = new Map<string, number>();

  quarters.forEach((quarter) => {
    quarter.rows.forEach((row) => {
      const name = row.authorName.trim();
      if (!name) return;
      rawScoreMap.set(name, roundScore((rawScoreMap.get(name) ?? 0) + roundScore(row.trimmedAverage ?? 0)));
    });
  });

  return new Map(
    Array.from(rawScoreMap.entries()).map(([name, rawTotalScore]) => [
      name,
      roundScore((rawTotalScore / 100) * 20),
    ] as const),
  );
}

function isMonthKeyInContributionPeriod(monthKey: string, startMonthKey: string, endMonthKey: string) {
  return monthKey >= startMonthKey && monthKey <= endMonthKey;
}

function getSummaryQuarterKey(monthKey: string): TeamLeadSummaryQuarterKey {
  const { month } = parseMonthKey(monthKey);
  if (month === 12 || month <= 2) return "12-2";
  if (month >= 3 && month <= 5) return "3-5";
  if (month >= 6 && month <= 8) return "6-8";
  return "9-11";
}

function getSummaryQuarterKeyInCurrentPeriod(monthKey: string, evaluationYear = getTeamLeadEvaluationYear()) {
  const period = getContributionPeriod(evaluationYear);
  if (!isMonthKeyInContributionPeriod(monthKey, period.startMonthKey, period.endMonthKey)) {
    return null;
  }
  return getSummaryQuarterKey(monthKey);
}

function getManualContributionQuarterKey(evaluationYear = getTeamLeadEvaluationYear()) {
  const period = getContributionPeriod(evaluationYear);
  const now = new Date();
  const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const targetMonthKey =
    currentMonthKey >= period.startMonthKey && currentMonthKey <= period.endMonthKey
      ? currentMonthKey
      : period.endMonthKey;

  return getSummaryQuarterKey(targetMonthKey);
}

export function getVideoReviewSummaryRows(evaluationYear = getTeamLeadEvaluationYear()) {
  const eligibleNames = getEligibleUsers();
  const authorQuarterScoreMap = new Map<string, Map<TeamLeadSummaryQuarterKey, number>>();

  videoReviewQuarterCache
    .filter((quarter) => quarter.year === evaluationYear)
    .forEach((quarter) => {
    const quarterKey = getBestReportSummaryQuarterKey(quarter.quarter);
    quarter.rows.forEach((row) => {
      const authorName = row.authorName.trim();
      if (!authorName) return;

      const quarterMap = authorQuarterScoreMap.get(authorName) ?? new Map<TeamLeadSummaryQuarterKey, number>();
      quarterMap.set(quarterKey, roundScore(row.trimmedAverage ?? 0));
      authorQuarterScoreMap.set(authorName, quarterMap);
    });
    });

  return eligibleNames
    .map((name) => {
      const reviewerQuarterMap = authorQuarterScoreMap.get(name) ?? new Map();
      const quarterScores = SUMMARY_QUARTERS.map((quarter) => {
        return {
          key: quarter.key,
          label: quarter.label,
          score: roundScore(reviewerQuarterMap.get(quarter.key) ?? 0),
        } satisfies TeamLeadQuarterSummaryScore;
      });
      const totalScore = roundScore(quarterScores.reduce((sum, item) => sum + item.score, 0));

      return {
        name,
        totalScore,
        convertedScore: roundScore(totalScore * 0.2),
        quarterScores,
      } satisfies TeamLeadWeightedQuarterSummaryRow;
    })
    .sort(
      (left, right) =>
        right.convertedScore - left.convertedScore ||
        right.totalScore - left.totalScore ||
        left.name.localeCompare(right.name, "ko"),
    );
}

export function getContributionSummaryRows(evaluationYear = getTeamLeadEvaluationYear()) {
  const contributionCards = new Map(getContributionCards(evaluationYear).map((card) => [card.name.trim(), card] as const));
  const rows = getEligibleUsers()
    .map((name) => {
      const card = contributionCards.get(name);
      const quarterScoreMap = new Map<TeamLeadSummaryQuarterKey, number>();

      (card?.items ?? []).forEach((item) => {
        const quarterKey = getSummaryQuarterKeyInCurrentPeriod(item.monthKey, evaluationYear);
        if (!quarterKey) return;
        quarterScoreMap.set(quarterKey, roundScore((quarterScoreMap.get(quarterKey) ?? 0) + item.totalScore));
      });

      const manualScore = roundScore((card?.manualItems ?? []).reduce((sum, item) => sum + item.score, 0));
      if (manualScore !== 0) {
        const manualQuarterKey = getManualContributionQuarterKey(evaluationYear);
        quarterScoreMap.set(manualQuarterKey, roundScore((quarterScoreMap.get(manualQuarterKey) ?? 0) + manualScore));
      }

      const quarterScores = SUMMARY_QUARTERS.map((quarter) => ({
        key: quarter.key,
        label: quarter.label,
        score: roundScore(quarterScoreMap.get(quarter.key) ?? 0),
      })) satisfies TeamLeadQuarterSummaryScore[];
      const totalScore = roundScore(quarterScores.reduce((sum, item) => sum + item.score, 0));

      return {
        name,
        totalScore,
        convertedScore: 0,
        quarterScores,
      } satisfies TeamLeadWeightedQuarterSummaryRow;
    });

  const maxTotalScore = Math.max(...rows.map((row) => row.totalScore), 0);

  return rows
    .map((row) => ({
      ...row,
      convertedScore: maxTotalScore > 0 ? roundScore((row.totalScore / maxTotalScore) * 30) : 0,
    }))
    .sort(
      (left, right) =>
        right.convertedScore - left.convertedScore ||
        right.totalScore - left.totalScore ||
        left.name.localeCompare(right.name, "ko"),
    );
}

export function getFinalCutSummaryRows(evaluationYear = getTeamLeadEvaluationYear()) {
  const finalCutCards = new Map(getFinalCutCards().map((card) => [card.name.trim(), card] as const));

  return getEligibleUsers()
    .map((name) => {
      const card = finalCutCards.get(name);
      const quarterItemsMap = new Map<TeamLeadSummaryQuarterKey, FinalCutPersonCard["items"]>();

      (card?.items ?? []).forEach((item) => {
        const quarterKey = getSummaryQuarterKeyInCurrentPeriod(item.dateKey.slice(0, 7), evaluationYear);
        if (!quarterKey) return;
        const current = quarterItemsMap.get(quarterKey) ?? [];
        current.push(item);
        quarterItemsMap.set(quarterKey, current);
      });

      const quarterScores = SUMMARY_QUARTERS.map((quarter) => {
        const items = quarterItemsMap.get(quarter.key) ?? [];
        const itemCount = items.length;
        const earnedScore = roundScore(items.reduce((sum, item) => sum + getDecisionWeight(item.decision), 0));
        const ratePercent = itemCount > 0 ? roundScore((earnedScore / itemCount) * 100) : 0;

        return {
          key: quarter.key,
          label: quarter.label,
          itemCount,
          earnedScore,
          ratePercent,
        } satisfies TeamLeadFinalCutSummaryQuarter;
      });

      const totalItemCount = quarterScores.reduce((sum, item) => sum + item.itemCount, 0);
      const totalEarnedScore = roundScore(quarterScores.reduce((sum, item) => sum + item.earnedScore, 0));
      const overallRatePercent = totalItemCount > 0 ? roundScore((totalEarnedScore / totalItemCount) * 100) : 0;

      return {
        name,
        totalItemCount,
        totalEarnedScore,
        overallRatePercent,
        convertedScore: totalItemCount > 0 ? roundScore((totalEarnedScore / totalItemCount) * 10) : 0,
        quarterScores,
      } satisfies TeamLeadFinalCutSummaryRow;
    })
    .sort(
      (left, right) =>
        right.convertedScore - left.convertedScore ||
        right.overallRatePercent - left.overallRatePercent ||
        left.name.localeCompare(right.name, "ko"),
    );
}

export function getOverallScoreCards(evaluationYear = getTeamLeadEvaluationYear()) {
  const names = getEligibleUsers();
  const contributionSummaryRows = new Map(getContributionSummaryRows(evaluationYear).map((row) => [row.name, row] as const));
  const finalCutSummaryRows = new Map(getFinalCutSummaryRows(evaluationYear).map((row) => [row.name, row] as const));
  const videoReviewScoreMap = getVideoReviewScoreMap(evaluationYear);
  const broadcastScoreMap = new Map(getBroadcastAccidentCards(evaluationYear).map((card) => [card.name, card] as const));
  const liveScoreMap = new Map(getLiveSafetyCards(evaluationYear).map((card) => [card.name, card] as const));

  return names
    .map((name) => {
      const contributionSummaryRow = contributionSummaryRows.get(name);
      const finalCutSummaryRow = finalCutSummaryRows.get(name);
      const finalCutQuarterScores = (finalCutSummaryRow?.quarterScores ?? []).map((item) => ({
        key: item.key,
        label: item.label,
        itemCount: item.itemCount,
        earnedScore: item.earnedScore,
        ratePercent: item.ratePercent,
        convertedScore: item.itemCount > 0 ? roundScore((item.earnedScore / item.itemCount) * 10) : 0,
      })) satisfies FinalCutQuarterScoreItem[];
      const finalCutScore = roundScore(finalCutSummaryRow?.convertedScore ?? 0);
      const videoReviewScore = roundScore(videoReviewScoreMap.get(name) ?? 0);
      const contributionScore = roundScore(contributionSummaryRow?.convertedScore ?? 0);
      const broadcastAccidentScore = roundScore(broadcastScoreMap.get(name)?.totalScore ?? TEAM_LEAD_SCORE_BASE);
      const liveSafetyScore = roundScore(liveScoreMap.get(name)?.totalScore ?? TEAM_LEAD_SCORE_BASE);

      return {
        name,
        totalScore: roundScore(
          finalCutScore + videoReviewScore + contributionScore + broadcastAccidentScore + liveSafetyScore,
        ),
        finalCutScore,
        videoReviewScore,
        contributionScore,
        broadcastAccidentScore,
        liveSafetyScore,
        finalCutQuarterScores,
      } satisfies TeamLeadOverallScoreCard;
    })
    .sort((left, right) => right.totalScore - left.totalScore || left.name.localeCompare(right.name, "ko"));
}

const OVERALL_RANKING_GROUP_DEFINITIONS: ReadonlyArray<{
  key: TeamLeadRankingGroupKey;
  label: string;
  team: MemberTeam | null;
  kind: TeamLeadRankingKind | null;
}> = [
  { key: "all", label: "종합순위 (팀원·출입처)", team: null, kind: null },
  { key: "team1-member", label: "1팀 팀원", team: 1, kind: "member" },
  { key: "team1-outlet", label: "1팀 출입처", team: 1, kind: "outlet" },
  { key: "team2-member", label: "2팀 팀원", team: 2, kind: "member" },
  { key: "team2-outlet", label: "2팀 출입처", team: 2, kind: "outlet" },
];

/**
 * 종합점수 대상자 이름별 소속팀·구분(팀원/출입처).
 * 평가자(canReview)·reviewer 등급은 순위 구분에 영향을 주지 않고 팀원으로 집계한다.
 */
export function getOverallScoreMemberInfoMap() {
  const { teamByProfileId } = getMemberTeamState();
  const infoByName = new Map<string, TeamLeadOverallMemberInfo>();

  getUsers()
    .filter((user) => user.status === "ACTIVE")
    .filter((user) => !isTeamLeadScoringExcludedRole(user.role))
    .forEach((user) => {
      const name = user.username.trim();
      if (!name) return;
      const info: TeamLeadOverallMemberInfo = {
        team: teamByProfileId.get(user.id) ?? null,
        kind: user.role === "outlet" ? "outlet" : "member",
      };
      const existing = infoByName.get(name);
      if (!existing || (!existing.team && info.team)) {
        infoByName.set(name, info);
      }
    });

  return infoByName;
}

/**
 * 소속팀(1팀/2팀)이 지정되지 않아 팀별 순위에서 빠지는 대상자 이름.
 * 종합순위에는 나오지만 1팀/2팀 팀원·출입처 순위에서는 빠진다.
 * 소속팀 정보를 아예 못 읽었으면(available=false) 빈 목록을 돌려준다(별도 경고가 뜬다).
 */
export function getOverallUnassignedTeamNames(): Record<TeamLeadRankingKind, string[]> {
  const result: Record<TeamLeadRankingKind, string[]> = { member: [], outlet: [] };
  if (!getMemberTeamState().available) return result;

  getOverallScoreMemberInfoMap().forEach((info, name) => {
    if (!info.team) result[info.kind].push(name);
  });
  result.member.sort((left, right) => left.localeCompare(right, "ko"));
  result.outlet.sort((left, right) => left.localeCompare(right, "ko"));
  return result;
}

/** 점수는 전체 대상자 기준으로 한 번만 계산하고, 그룹별로 순위만 다시 매긴다. 동점은 같은 순위다. */
export function getOverallRankingGroups(evaluationYear = getTeamLeadEvaluationYear()): TeamLeadOverallRankingGroup[] {
  const cards = getOverallScoreCards(evaluationYear);
  const infoByName = getOverallScoreMemberInfoMap();

  return OVERALL_RANKING_GROUP_DEFINITIONS.map((definition) => {
    const groupCards = cards.filter((card) => {
      const info = infoByName.get(card.name);
      if (!info) return false;
      if (definition.kind !== null && info.kind !== definition.kind) return false;
      return definition.team === null || info.team === definition.team;
    });

    let previousScore: number | null = null;
    let previousRank = 0;
    const rankedCards = groupCards.map((card, index) => {
      const rank = previousScore !== null && card.totalScore === previousScore ? previousRank : index + 1;
      previousScore = card.totalScore;
      previousRank = rank;
      const info = infoByName.get(card.name);
      return {
        ...card,
        rank,
        team: info?.team ?? null,
        kind: info?.kind ?? definition.kind ?? "member",
      } satisfies TeamLeadRankedOverallScoreCard;
    });

    return { ...definition, cards: rankedCards };
  });
}
