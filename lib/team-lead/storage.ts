"use client";

import {
  getUsers,
  isReadOnlyPortalRole,
  isTeamLeadEvaluationExcludedRole,
  isTeamLeadScoringExcludedRole,
  normalizeUserRole,
  type UserRole,
} from "@/lib/auth/storage";
import {
  BLUE_HOUSE_CATEGORY,
  buildScheduleAssignmentNameTagKey,
  defaultPointers,
  getScheduleCategoryLabel,
  isBlueHouseToggleDay,
} from "@/lib/schedule/constants";
import { getPublishedSchedules } from "@/lib/schedule/published";
import { normalizeMemberTeam, type MemberTeam } from "@/lib/team-lead/member-teams";
import { readStoredScheduleState } from "@/lib/schedule/storage";
import { DaySchedule, GeneratedSchedule, ScheduleAssignmentNameTag, ScheduleBigEvent } from "@/lib/schedule/types";
import {
  getPortalSession,
  getPortalSupabaseClient,
  getSupabaseStorageErrorMessage,
  isSupabaseRequestFailureError,
  isSupabaseRequestTimeoutError,
  isSupabaseSchemaMissingError,
} from "@/lib/supabase/portal";
import {
  getTeamLeadEvaluationPeriod,
  getTeamLeadEvaluationMonthKeys,
  getTeamLeadEvaluationYear,
} from "@/lib/team-lead/evaluation-year";

// 근무표 등 일반 화면도 이 모듈을 불러오므로, 암호 모듈은 보호 데이터를 실제로 다룰 때만 동적으로 불러온다.
const TEAM_LEAD_PROTECTED_STATE_KEYS = new Set([
  "scoreboard_v1",
  "reference_notes_v1",
  "contribution_manual_v1",
  "best_report_quarters_v1",
]);

function looksLikeTeamLeadEnvelope(value: unknown) {
  return Boolean(value && typeof value === "object" && (value as { enc?: unknown }).enc === "tl-e2e-v1");
}

async function loadTeamLeadProtectedState() {
  return (await import("@/lib/team-lead/e2e-state")).teamLeadProtectedState;
}

export type AssignmentTimeColor = "" | "red" | "blue" | "yellow";
export type AssignmentTravelType = "" | "국내출장" | "해외출장" | "당일출장";
export type AssignmentTripTagPhase = "" | "departure" | "ongoing" | "return";

export interface ScheduleAssignmentEntry {
  clockIn: string;
  clockInColor: AssignmentTimeColor;
  clockInConfirmed: boolean;
  clockOut: string;
  clockOutColor: AssignmentTimeColor;
  clockOutConfirmed: boolean;
  schedules: string[];
  travelType: AssignmentTravelType;
  tripTagId: string;
  tripTagLabel: string;
  tripTagPhase: AssignmentTripTagPhase;
  exclusiveVideo: boolean[];
  coverageScore: number;
  coverageNote: string;
}

export interface ScheduleAssignmentRow {
  key: string;
  name: string;
  duty: string;
  isCustom: boolean;
}

export interface ScheduleAssignmentCustomRow {
  id: string;
  name: string;
  duty: string;
}

export interface ScheduleAssignmentRowOverride {
  name: string;
  duty: string;
}

export interface TeamLeadTripItem {
  tripTagId: string;
  tripTagLabel: string;
  travelType: AssignmentTravelType;
  startDateKey: string;
  endDateKey: string;
  dayCount: number;
  dateKeys: string[];
  duties: string[];
  schedules: string[];
}

export interface TeamLeadTripPersonCard {
  name: string;
  items: TeamLeadTripItem[];
}

export interface ScheduleAssignmentVisibleTripTag {
  tripTagId: string;
  tripTagLabel: string;
  travelType: AssignmentTravelType;
  phase: AssignmentTripTagPhase;
  isInherited: boolean;
}

export interface ScheduleAssignmentTripTooltip {
  tripTagLabel: string;
  travelType: AssignmentTravelType;
  schedules: string[];
}

export interface ScheduleAssignmentDisplayNameInput {
  monthKey: string;
  dateKey: string;
  category: string;
  index: number;
  name: string;
}

export interface ContributionPeriod {
  evaluationYear: number;
  startMonthKey: string;
  endMonthKey: string;
  startLabel: string;
  endLabel: string;
  label: string;
}

export interface ContributionScoreItem {
  monthKey: string;
  dateKey: string;
  duty: string;
  clockIn: string;
  clockOut: string;
  schedules: string[];
  clockInScore: number;
  clockOutScore: number;
  coverageScore: number;
  coverageNote: string;
  totalScore: number;
}

export interface ContributionManualItem {
  id: string;
  label: string;
  score: number;
}

export interface ContributionPersonCard {
  name: string;
  totalScore: number;
  autoScore: number;
  manualScore: number;
  clockInScore: number;
  clockOutScore: number;
  coverageScore: number;
  itemCount: number;
  items: ContributionScoreItem[];
  manualItems: ContributionManualItem[];
}

export type FinalCutDecision = "" | "circle" | "triangle" | "cross";

export interface FinalCutScheduleItem {
  id: string;
  legacyId: string;
  dateKey: string;
  duty: string;
  schedule: string;
  decision: FinalCutDecision;
}

export interface FinalCutPersonCard {
  name: string;
  items: FinalCutScheduleItem[];
}

export interface ScheduleAssignmentDayRows {
  addedRows: ScheduleAssignmentCustomRow[];
  deletedRowKeys: string[];
  rowOverrides: Record<string, ScheduleAssignmentRowOverride>;
}

export type ScheduleAssignmentMonthStore = Record<string, ScheduleAssignmentEntry>;
export type ScheduleAssignmentStore = Record<string, ScheduleAssignmentMonthStore>;
export type ScheduleAssignmentRowStore = Record<string, Record<string, ScheduleAssignmentDayRows>>;
type ContributionManualYearStore = Record<string, ContributionManualItem[]>;
type ContributionManualStore = Record<string, ContributionManualYearStore>;
type ReferenceNotesYearStore = Record<string, TeamLeadReferenceNoteItem[]>;
type ReferenceNotesStore = Record<string, ReferenceNotesYearStore>;

export interface ScheduleAssignmentDataStore {
  entries: ScheduleAssignmentStore;
  rows: ScheduleAssignmentRowStore;
}

export type ScheduleAssignmentBackupKind = "autosave" | "daily" | "manual";

export interface ScheduleAssignmentBackupSummary {
  id: string;
  kind: ScheduleAssignmentBackupKind;
  monthKey: string;
  label: string;
  createdAt: string;
  entryCount: number;
  rowChangeCount: number;
}

export interface ScheduleAssignmentBackupItem extends ScheduleAssignmentBackupSummary {
  store: ScheduleAssignmentDataStore;
}

export const TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT = "j-team-lead-schedule-assignment-updated";
export const TEAM_LEAD_CONTRIBUTION_EVENT = "j-team-lead-contribution-updated";
export const TEAM_LEAD_FINAL_CUT_EVENT = "j-team-lead-final-cut-updated";
export const TEAM_LEAD_STORAGE_STATUS_EVENT = "j-team-lead-storage-status";
export const SCHEDULE_ASSIGNMENT_TAGGED_NAME_BACKGROUND = "rgba(59,130,246,.28)";
export const SCHEDULE_ASSIGNMENT_TAGGED_NAME_BORDER = "1px solid rgba(96,165,250,.7)";
export const SCHEDULE_ASSIGNMENT_TAGGED_NAME_COLOR = "#eff6ff";
const TEAM_LEAD_CONTRIBUTION_STATE_KEY = "contribution_manual_v1";
const TEAM_LEAD_FINAL_CUT_STATE_KEY = "final_cut_v1";
const TEAM_LEAD_FINAL_CUT_LEGACY_STORAGE_KEY = "j-team-lead-final-cut-v1";
const TEAM_LEAD_FINAL_CUT_LEGACY_MIGRATION_KEY = "j-team-lead-final-cut-v1-migrated-to-db";
const TEAM_LEAD_REVIEW_ACCESS_STATE_KEY = "review_access_v1";
const TEAM_LEAD_REVIEWER_SELECTION_STATE_KEY = "reviewer_selection_v1";
const TEAM_LEAD_REVIEWER_NAME_CHIPS_STATE_KEY = "reviewer_name_chips_v1";
const TEAM_LEAD_SUBMISSION_ACCESS_STATE_KEY = "submission_access_v1";
const TEAM_LEAD_REFERENCE_NOTES_STATE_KEY = "reference_notes_v1";
const TEAM_LEAD_BEST_REPORT_QUARTER_STATE_KEY = "best_report_quarters_v1";
const TEAM_LEAD_BEST_REPORT_CURRENT_STATE_KEY = "best_report_current_v1";
const TEAM_LEAD_SCHEDULE_ASSIGNMENT_BACKUP_STORAGE_KEY = "j-team-lead-schedule-assignment-backups-v1";
const TEAM_LEAD_SCHEDULE_ASSIGNMENT_LOCAL_BACKUP_LIMIT = 60;
const TEAM_LEAD_SCHEDULE_ASSIGNMENT_DB_DAILY_BACKUP_LIMIT = 10;
export const TEAM_LEAD_BEST_REPORT_EVENT = "j-team-lead-best-report-updated";
export const TEAM_LEAD_SUBMISSION_ACCESS_EVENT = "j-team-lead-submission-access-updated";

interface TeamLeadScheduleAssignmentRow {
  month_key: string;
  entries: ScheduleAssignmentMonthStore | null;
  rows: Record<string, ScheduleAssignmentDayRows> | null;
  updated_at?: string;
}

interface TeamLeadStateRow {
  key: string;
  state: unknown;
  updated_at?: string | null;
}

interface TeamLeadScheduleAssignmentBackupSummaryRow {
  id: string;
  kind: string;
  month_key: string;
  backup_date: string;
  label: string | null;
  entry_count: number | null;
  row_change_count: number | null;
  created_at: string;
  updated_at?: string | null;
}

interface TeamLeadScheduleAssignmentBackupRow extends TeamLeadScheduleAssignmentBackupSummaryRow {
  entries: unknown;
  rows: unknown;
}

let assignmentStoreCache: ScheduleAssignmentDataStore = { entries: {}, rows: {} };
let assignmentMonthUpdatedAtCache: Record<string, string> = {};
let contributionManualCache = {} as ContributionManualStore;
let finalCutCache = {} as Record<string, FinalCutDecision>;
let submissionAccessCache = false;
let teamLeadRefreshPromise: Promise<void> | null = null;
let teamLeadMetaRefreshPromise: Promise<void> | null = null;
const assignmentMonthRefreshPromises = new Map<string, Promise<void>>();
const assignmentMonthsRefreshPromises = new Map<string, Promise<void>>();
let assignmentPersistedSnapshotCache: Record<string, string> = {};
let assignmentPersistTimer: ReturnType<typeof setTimeout> | null = null;
let assignmentPersistDelayMs: number | null = null;
let assignmentPersistResolvers: Array<() => void> = [];
let assignmentPersistMonthKeys = new Set<string>();
let assignmentLoadedMonthKeys = new Set<string>();
let assignmentDbBackupUnavailableWarned = false;
// 저장이 아직 DB에 확정되지 않은 로컬 편집을 보관한다. 안정 키의 ""은 명시적 해제,
// 레거시 키의 ""은 이전 키 제거 의도를 뜻한다.
// 저장 도중 refreshTeamLeadMetaState가 캐시를 DB 스냅샷으로 덮어써 체크가 풀리는 경쟁
// 조건을 막기 위한 오버레이.
let finalCutPendingWrites: Record<string, FinalCutDecision> = {};
// final_cut_v1 행의 마지막으로 알고 있는 updated_at. 낙관적 동시성(compare-and-set)에 사용.
let finalCutUpdatedAt: string | null = null;
// 같은 항목을 빠르게 연속 클릭해도 요청 도착 순서가 뒤집히지 않도록 항목별 저장을 직렬화한다.
const finalCutDecisionQueues = new Map<string, Promise<void>>();

interface SaveScheduleAssignmentStoreOptions {
  debounceMs?: number;
}

class ScheduleAssignmentConflictError extends Error {
  monthKeys: string[];

  constructor(monthKeys: string[]) {
    super("다른 사용자가 먼저 일정배정을 저장했습니다.");
    this.name = "ScheduleAssignmentConflictError";
    this.monthKeys = monthKeys;
  }
}

export function createAssignmentRowKey(dateKey: string, category: string, index: number, name: string) {
  return `${dateKey}::${category}::${index}::${name}`;
}

export function createCustomAssignmentRowKey(dateKey: string, customId: string) {
  return `${dateKey}::custom::${customId}`;
}

export function createDefaultScheduleAssignmentEntry(): ScheduleAssignmentEntry {
  return {
    clockIn: "",
    clockInColor: "",
    clockInConfirmed: false,
    clockOut: "",
    clockOutColor: "",
    clockOutConfirmed: false,
    schedules: [""],
    travelType: "",
    tripTagId: "",
    tripTagLabel: "",
    tripTagPhase: "",
    exclusiveVideo: [false],
    coverageScore: 0,
    coverageNote: "",
  };
}

export function createDefaultScheduleAssignmentDayRows(): ScheduleAssignmentDayRows {
  return {
    addedRows: [],
    deletedRowKeys: [],
    rowOverrides: {},
  };
}

function normalizeScheduleAssignmentEntry(
  entry: Partial<ScheduleAssignmentEntry> | undefined,
): ScheduleAssignmentEntry {
  const defaultEntry = createDefaultScheduleAssignmentEntry();
  const schedules =
    entry?.schedules && entry.schedules.length > 0
      ? entry.schedules.map((item) => item ?? "")
      : defaultEntry.schedules;
  const exclusiveVideoSource = Array.isArray(entry?.exclusiveVideo)
    ? entry.exclusiveVideo
    : typeof entry?.exclusiveVideo === "boolean"
      ? [entry.exclusiveVideo]
      : [];
  const exclusiveVideo = schedules.map((_, index) => exclusiveVideoSource[index] ?? false);

  const clockIn =
    entry?.clockIn === "00:00" && !entry.clockInColor ? "" : (entry?.clockIn ?? defaultEntry.clockIn);
  const clockOut =
    entry?.clockOut === "00:00" && !entry.clockOutColor ? "" : (entry?.clockOut ?? defaultEntry.clockOut);

  return {
    clockIn,
    clockInColor: entry?.clockInColor ?? defaultEntry.clockInColor,
    clockInConfirmed: entry?.clockInConfirmed ?? Boolean(clockIn),
    clockOut,
    clockOutColor: entry?.clockOutColor ?? defaultEntry.clockOutColor,
    clockOutConfirmed: entry?.clockOutConfirmed ?? Boolean(clockOut),
    schedules,
    travelType: entry?.travelType ?? defaultEntry.travelType,
    tripTagId: typeof entry?.tripTagId === "string" ? entry.tripTagId.trim() : "",
    tripTagLabel: typeof entry?.tripTagLabel === "string" ? entry.tripTagLabel.trim() : "",
    tripTagPhase:
      entry?.tripTagPhase === "departure" || entry?.tripTagPhase === "ongoing" || entry?.tripTagPhase === "return"
        ? entry.tripTagPhase
        : "",
    exclusiveVideo,
    coverageScore: [0, 0.5, 1, 1.5, 2].includes(Number(entry?.coverageScore)) ? Number(entry?.coverageScore) : 0,
    coverageNote: typeof entry?.coverageNote === "string" ? entry.coverageNote : "",
  };
}

function normalizeEntriesStore(store: unknown): ScheduleAssignmentStore {
  if (!store || typeof store !== "object") return {};

  const nextStore: ScheduleAssignmentStore = {};
  for (const [monthKey, monthEntries] of Object.entries(store as Record<string, unknown>)) {
    if (!monthEntries || typeof monthEntries !== "object") continue;

    nextStore[monthKey] = {};
    for (const [rowKey, entry] of Object.entries(monthEntries as Record<string, unknown>)) {
      nextStore[monthKey][rowKey] = normalizeScheduleAssignmentEntry(
        entry as Partial<ScheduleAssignmentEntry> | undefined,
      );
    }
  }

  return nextStore;
}

function normalizeDayRows(dayRows: Partial<ScheduleAssignmentDayRows> | undefined): ScheduleAssignmentDayRows {
  return {
    addedRows: Array.isArray(dayRows?.addedRows)
      ? dayRows.addedRows
          .filter((row): row is ScheduleAssignmentCustomRow => Boolean(row && typeof row.id === "string"))
          .map((row) => ({
            id: row.id,
            name: row.name ?? "",
            duty: row.duty ?? "",
          }))
      : [],
    deletedRowKeys: Array.isArray(dayRows?.deletedRowKeys) ? dayRows.deletedRowKeys.filter(Boolean) : [],
    rowOverrides:
      dayRows?.rowOverrides && typeof dayRows.rowOverrides === "object"
        ? Object.fromEntries(
            Object.entries(dayRows.rowOverrides).map(([rowKey, row]) => [
              rowKey,
              {
                name: row?.name ?? "",
                duty: row?.duty ?? "",
              },
            ]),
          )
        : {},
  };
}

function normalizeRowsStore(store: unknown): ScheduleAssignmentRowStore {
  if (!store || typeof store !== "object") return {};

  const nextStore: ScheduleAssignmentRowStore = {};
  for (const [monthKey, monthRows] of Object.entries(store as Record<string, unknown>)) {
    if (!monthRows || typeof monthRows !== "object") continue;

    nextStore[monthKey] = {};
    for (const [dateKey, dayRows] of Object.entries(monthRows as Record<string, unknown>)) {
      nextStore[monthKey][dateKey] = normalizeDayRows(dayRows as Partial<ScheduleAssignmentDayRows> | undefined);
    }
  }

  return nextStore;
}

function normalizeMonthEntries(value: unknown) {
  if (!value || typeof value !== "object") return {} as ScheduleAssignmentMonthStore;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([rowKey, entry]) => [
      rowKey,
      normalizeScheduleAssignmentEntry(entry as Partial<ScheduleAssignmentEntry> | undefined),
    ]),
  ) as ScheduleAssignmentMonthStore;
}

function normalizeMonthRows(value: unknown) {
  if (!value || typeof value !== "object") return {} as Record<string, ScheduleAssignmentDayRows>;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([dateKey, dayRows]) => [
      dateKey,
      normalizeDayRows(dayRows as Partial<ScheduleAssignmentDayRows> | undefined),
    ]),
  ) as Record<string, ScheduleAssignmentDayRows>;
}

function normalizeScheduleAssignmentDataStore(store: unknown): ScheduleAssignmentDataStore {
  if (!store || typeof store !== "object") {
    return { entries: {}, rows: {} };
  }

  if ("entries" in (store as Record<string, unknown>) || "rows" in (store as Record<string, unknown>)) {
    const structured = store as Partial<ScheduleAssignmentDataStore>;
    return {
      entries: normalizeEntriesStore(structured.entries),
      rows: normalizeRowsStore(structured.rows),
    };
  }

  return {
    entries: normalizeEntriesStore(store),
    rows: {},
  };
}

function normalizeScheduleAssignmentBackupKind(value: unknown): ScheduleAssignmentBackupKind {
  return value === "daily" || value === "manual" ? value : "autosave";
}

function formatLocalDateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function addDaysToDateKey(dateKey: string, offset: number) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(year, month - 1, day + offset);
  return formatLocalDateKey(date);
}

function formatLocalDateTimeLabel(date: Date) {
  return `${formatLocalDateKey(date)} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function getBackupMonthStore(store: ScheduleAssignmentDataStore, monthKey: string): ScheduleAssignmentDataStore {
  const normalized = normalizeScheduleAssignmentDataStore(store);
  return {
    entries: {
      [monthKey]: normalizeMonthEntries(normalized.entries[monthKey] ?? {}),
    },
    rows: {
      [monthKey]: normalizeMonthRows(normalized.rows[monthKey] ?? {}),
    },
  };
}

function hasMeaningfulScheduleAssignmentEntry(entry: ScheduleAssignmentEntry) {
  return (
    Boolean(entry.clockIn.trim()) ||
    Boolean(entry.clockOut.trim()) ||
    Boolean(entry.travelType) ||
    Boolean(entry.tripTagId.trim()) ||
    Boolean(entry.tripTagLabel.trim()) ||
    entry.tripTagPhase !== "" ||
    entry.schedules.some((item) => item.trim()) ||
    entry.exclusiveVideo.some(Boolean) ||
    entry.coverageScore > 0 ||
    Boolean(entry.coverageNote.trim())
  );
}

function getScheduleAssignmentBackupCounts(store: ScheduleAssignmentDataStore, monthKey: string) {
  const monthEntries = normalizeMonthEntries(store.entries[monthKey] ?? {});
  const monthRows = normalizeMonthRows(store.rows[monthKey] ?? {});
  const entryCount = Object.values(monthEntries).filter(hasMeaningfulScheduleAssignmentEntry).length;
  const rowChangeCount = Object.values(monthRows).reduce(
    (count, dayRows) =>
      count +
      dayRows.addedRows.length +
      dayRows.deletedRowKeys.length +
      Object.keys(dayRows.rowOverrides).length,
    0,
  );

  return { entryCount, rowChangeCount };
}

function normalizeScheduleAssignmentBackupItem(raw: unknown): ScheduleAssignmentBackupItem | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Partial<ScheduleAssignmentBackupItem>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const monthKey = typeof record.monthKey === "string" ? record.monthKey.trim() : "";
  const createdAt = typeof record.createdAt === "string" ? record.createdAt : "";
  if (!id || !monthKey || !createdAt) return null;

  const store = getBackupMonthStore(normalizeScheduleAssignmentDataStore(record.store), monthKey);
  const counts = getScheduleAssignmentBackupCounts(store, monthKey);
  return {
    id,
    kind: normalizeScheduleAssignmentBackupKind(record.kind),
    monthKey,
    label: typeof record.label === "string" && record.label.trim() ? record.label.trim() : `${monthKey} 백업`,
    createdAt,
    entryCount: counts.entryCount,
    rowChangeCount: counts.rowChangeCount,
    store,
  };
}

function normalizeScheduleAssignmentDbBackupSummary(
  row: TeamLeadScheduleAssignmentBackupSummaryRow,
): ScheduleAssignmentBackupSummary | null {
  const id = row.id?.trim() ?? "";
  const monthKey = row.month_key?.trim() ?? "";
  const createdAt = row.updated_at || row.created_at;
  if (!id || !monthKey || !createdAt) return null;

  return {
    id,
    kind: normalizeScheduleAssignmentBackupKind(row.kind),
    monthKey,
    label: row.label?.trim() || `${monthKey} 일일 백업 ${row.backup_date}`,
    createdAt,
    entryCount: Math.max(0, Number(row.entry_count ?? 0)),
    rowChangeCount: Math.max(0, Number(row.row_change_count ?? 0)),
  };
}

function normalizeScheduleAssignmentDbBackupItem(
  row: TeamLeadScheduleAssignmentBackupRow,
): ScheduleAssignmentBackupItem | null {
  const summary = normalizeScheduleAssignmentDbBackupSummary(row);
  if (!summary) return null;

  const monthStore = getBackupMonthStore(
    {
      entries: {
        [summary.monthKey]: normalizeMonthEntries(row.entries ?? {}),
      },
      rows: {
        [summary.monthKey]: normalizeMonthRows(row.rows ?? {}),
      },
    },
    summary.monthKey,
  );
  const counts = getScheduleAssignmentBackupCounts(monthStore, summary.monthKey);

  return {
    ...summary,
    entryCount: counts.entryCount,
    rowChangeCount: counts.rowChangeCount,
    store: monthStore,
  };
}

function readScheduleAssignmentLocalBackupItems(): ScheduleAssignmentBackupItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(TEAM_LEAD_SCHEDULE_ASSIGNMENT_BACKUP_STORAGE_KEY);
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeScheduleAssignmentBackupItem)
      .filter((item): item is ScheduleAssignmentBackupItem => Boolean(item))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  } catch {
    return [];
  }
}

function writeScheduleAssignmentLocalBackupItems(items: ScheduleAssignmentBackupItem[]) {
  if (typeof window === "undefined") return;
  const uniqueItems = Array.from(
    items.reduce((map, item) => {
      map.set(item.id, item);
      return map;
    }, new Map<string, ScheduleAssignmentBackupItem>()).values(),
  ).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const prunedItems = uniqueItems.slice(0, TEAM_LEAD_SCHEDULE_ASSIGNMENT_LOCAL_BACKUP_LIMIT);
  try {
    window.localStorage.setItem(TEAM_LEAD_SCHEDULE_ASSIGNMENT_BACKUP_STORAGE_KEY, JSON.stringify(prunedItems));
  } catch {
    // Browser storage can be unavailable or full; DB persistence remains the source of truth.
  }
}

function buildScheduleAssignmentBackupLabel(kind: ScheduleAssignmentBackupKind, monthKey: string, createdAt: Date) {
  if (kind === "autosave") return `${monthKey} 자동저장 ${formatLocalDateTimeLabel(createdAt)}`;
  if (kind === "daily") return `${monthKey} 일일 백업 ${formatLocalDateKey(createdAt)}`;
  return `${monthKey} 복원 전 백업 ${formatLocalDateTimeLabel(createdAt)}`;
}

function emitScheduleAssignmentDbBackupUnavailable(error: unknown) {
  if (!isSupabaseSchemaMissingError(error)) return false;

  console.warn(getSupabaseStorageErrorMessage(error, "team_lead_schedule_assignment_backups"));
  if (!assignmentDbBackupUnavailableWarned) {
    assignmentDbBackupUnavailableWarned = true;
    emitTeamLeadStorageStatus({
      ok: false,
      message: "일정배정 DB 일일 백업 테이블이 아직 적용되지 않아 일일 백업을 건너뛰었습니다.",
    });
  }
  return true;
}

function sortScheduleAssignmentBackupSummaries(items: ScheduleAssignmentBackupSummary[]) {
  return Array.from(
    items.reduce((map, item) => {
      map.set(item.id, item);
      return map;
    }, new Map<string, ScheduleAssignmentBackupSummary>()).values(),
  ).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function listScheduleAssignmentLocalBackups(): ScheduleAssignmentBackupSummary[] {
  return readScheduleAssignmentLocalBackupItems()
    .filter((item) => item.kind !== "daily")
    .map(({ store: _store, ...summary }) => summary);
}

function isUuidLike(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function listScheduleAssignmentDbBackupSummaries(): Promise<ScheduleAssignmentBackupSummary[]> {
  const session = await getPortalSession();
  if (!session?.approved) return [];

  const supabase = await getPortalSupabaseClient();
  const { data, error } = await supabase
    .from("team_lead_schedule_assignment_backups")
    .select("id, kind, month_key, backup_date, label, entry_count, row_change_count, created_at, updated_at")
    .eq("kind", "daily")
    .order("backup_date", { ascending: false })
    .order("updated_at", { ascending: false })
    .limit(120)
    .returns<TeamLeadScheduleAssignmentBackupSummaryRow[]>();

  if (error) {
    if (emitScheduleAssignmentDbBackupUnavailable(error)) return [];
    throw new Error(error.message);
  }

  return (data ?? [])
    .map(normalizeScheduleAssignmentDbBackupSummary)
    .filter((item): item is ScheduleAssignmentBackupSummary => Boolean(item));
}

export async function listScheduleAssignmentBackups(): Promise<ScheduleAssignmentBackupSummary[]> {
  const localSummaries = listScheduleAssignmentLocalBackups();

  try {
    return sortScheduleAssignmentBackupSummaries([
      ...(await listScheduleAssignmentDbBackupSummaries()),
      ...localSummaries,
    ]);
  } catch (error) {
    emitTeamLeadStorageStatus({
      ok: false,
      message: error instanceof Error ? error.message : "일정배정 백업 목록을 불러오지 못했습니다.",
    });
    return sortScheduleAssignmentBackupSummaries(localSummaries);
  }
}

export async function readScheduleAssignmentBackup(id: string) {
  const normalizedId = id.trim();
  const localBackup = readScheduleAssignmentLocalBackupItems().find((item) => item.id === normalizedId);
  if (localBackup) return localBackup;
  if (!isUuidLike(normalizedId)) return null;

  const session = await getPortalSession();
  if (!session?.approved) return null;

  const supabase = await getPortalSupabaseClient();
  const { data, error } = await supabase
    .from("team_lead_schedule_assignment_backups")
    .select("id, kind, month_key, backup_date, label, entries, rows, entry_count, row_change_count, created_at, updated_at")
    .eq("id", normalizedId)
    .maybeSingle<TeamLeadScheduleAssignmentBackupRow>();

  if (error) {
    if (emitScheduleAssignmentDbBackupUnavailable(error)) return null;
    throw new Error(error.message);
  }

  return data ? normalizeScheduleAssignmentDbBackupItem(data) : null;
}

export function saveScheduleAssignmentLocalBackup(
  store: ScheduleAssignmentDataStore,
  monthKey: string,
  kind: ScheduleAssignmentBackupKind,
  options: { label?: string; createdAt?: Date } = {},
) {
  const normalizedMonthKey = monthKey.trim();
  if (!normalizedMonthKey || typeof window === "undefined") return null;

  const createdAt = options.createdAt ?? new Date();
  const monthStore = getBackupMonthStore(store, normalizedMonthKey);
  const counts = getScheduleAssignmentBackupCounts(monthStore, normalizedMonthKey);
  if (counts.entryCount + counts.rowChangeCount === 0) return null;

  const dateKey = formatLocalDateKey(createdAt);
  const id =
    kind === "autosave"
      ? `autosave:${normalizedMonthKey}`
      : kind === "daily"
        ? `daily:${normalizedMonthKey}:${dateKey}`
        : `manual:${normalizedMonthKey}:${createdAt.getTime()}`;
  const item: ScheduleAssignmentBackupItem = {
    id,
    kind,
    monthKey: normalizedMonthKey,
    label: options.label?.trim() || buildScheduleAssignmentBackupLabel(kind, normalizedMonthKey, createdAt),
    createdAt: createdAt.toISOString(),
    entryCount: counts.entryCount,
    rowChangeCount: counts.rowChangeCount,
    store: monthStore,
  };
  const nextItems = [item, ...readScheduleAssignmentLocalBackupItems().filter((backup) => backup.id !== item.id)];
  writeScheduleAssignmentLocalBackupItems(nextItems);
  return item;
}

export function saveScheduleAssignmentAutosaveBackups(store: ScheduleAssignmentDataStore, monthKeys: string[]) {
  monthKeys.forEach((monthKey) => {
    saveScheduleAssignmentLocalBackup(store, monthKey, "autosave");
  });
}

async function pruneScheduleAssignmentDailyDbBackups(
  supabase: Awaited<ReturnType<typeof getPortalSupabaseClient>>,
  monthKey: string,
  backupDateKey: string,
) {
  const cutoffDateKey = addDaysToDateKey(backupDateKey, -(TEAM_LEAD_SCHEDULE_ASSIGNMENT_DB_DAILY_BACKUP_LIMIT - 1));
  const oldRowsDelete = await supabase
    .from("team_lead_schedule_assignment_backups")
    .delete()
    .eq("kind", "daily")
    .eq("month_key", monthKey)
    .lt("backup_date", cutoffDateKey);

  if (oldRowsDelete.error) {
    if (emitScheduleAssignmentDbBackupUnavailable(oldRowsDelete.error)) return;
    throw new Error(oldRowsDelete.error.message);
  }

  const { data, error } = await supabase
    .from("team_lead_schedule_assignment_backups")
    .select("id")
    .eq("kind", "daily")
    .eq("month_key", monthKey)
    .order("backup_date", { ascending: false })
    .order("updated_at", { ascending: false })
    .range(TEAM_LEAD_SCHEDULE_ASSIGNMENT_DB_DAILY_BACKUP_LIMIT, 999)
    .returns<Array<{ id: string }>>();

  if (error) {
    if (emitScheduleAssignmentDbBackupUnavailable(error)) return;
    throw new Error(error.message);
  }

  const deleteIds = (data ?? []).map((row) => row.id).filter(Boolean);
  if (deleteIds.length === 0) return;

  const { error: deleteError } = await supabase
    .from("team_lead_schedule_assignment_backups")
    .delete()
    .in("id", deleteIds);

  if (deleteError) {
    if (emitScheduleAssignmentDbBackupUnavailable(deleteError)) return;
    throw new Error(deleteError.message);
  }
}

export async function ensureScheduleAssignmentDailyBackups(
  store: ScheduleAssignmentDataStore,
  monthKeys: string[],
  date = new Date(),
) {
  const session = await getPortalSession();
  if (!session?.approved) return [];

  const supabase = await getPortalSupabaseClient();
  const normalizedStore = normalizeScheduleAssignmentDataStore(store);
  const dateKey = formatLocalDateKey(date);
  const savedItems: ScheduleAssignmentBackupSummary[] = [];
  const normalizedMonthKeys = normalizeAssignmentMonthKeys(monthKeys);

  for (const monthKey of normalizedMonthKeys) {
    const normalizedMonthKey = monthKey.trim();
    if (!normalizedMonthKey) continue;

    const monthStore = getBackupMonthStore(normalizedStore, normalizedMonthKey);
    const counts = getScheduleAssignmentBackupCounts(monthStore, normalizedMonthKey);
    if (counts.entryCount + counts.rowChangeCount === 0) continue;

    try {
      const { data, error } = await supabase
        .from("team_lead_schedule_assignment_backups")
        .upsert(
          {
            kind: "daily",
            month_key: normalizedMonthKey,
            backup_date: dateKey,
            label: buildScheduleAssignmentBackupLabel("daily", normalizedMonthKey, date),
            entries: monthStore.entries[normalizedMonthKey] ?? {},
            rows: monthStore.rows[normalizedMonthKey] ?? {},
            entry_count: counts.entryCount,
            row_change_count: counts.rowChangeCount,
            created_by: session.id,
            updated_by: session.id,
          },
          { onConflict: "kind,month_key,backup_date" },
        )
        .select("id, kind, month_key, backup_date, label, entry_count, row_change_count, created_at, updated_at")
        .single<TeamLeadScheduleAssignmentBackupSummaryRow>();

      if (error) {
        if (emitScheduleAssignmentDbBackupUnavailable(error)) return savedItems;
        throw new Error(error.message);
      }

      const summary = normalizeScheduleAssignmentDbBackupSummary(data);
      if (summary) savedItems.push(summary);
      await pruneScheduleAssignmentDailyDbBackups(supabase, normalizedMonthKey, dateKey);
    } catch (error) {
      emitTeamLeadStorageStatus({
        ok: false,
        message: error instanceof Error ? error.message : "일정배정 일일 DB 백업에 실패했습니다.",
      });
    }
  }

  return savedItems;
}

function setAssignmentMonthUpdatedAt(monthKey: string, updatedAt: string | null | undefined) {
  if (updatedAt) {
    assignmentMonthUpdatedAtCache[monthKey] = updatedAt;
    return;
  }

  delete assignmentMonthUpdatedAtCache[monthKey];
}

function markAssignmentMonthLoaded(monthKey: string) {
  const normalizedMonthKey = monthKey.trim();
  if (normalizedMonthKey) {
    assignmentLoadedMonthKeys.add(normalizedMonthKey);
  }
}

function clearAssignmentLoadedMonths() {
  assignmentLoadedMonthKeys = new Set<string>();
}

export function isScheduleAssignmentMonthLoaded(monthKey: string) {
  return assignmentLoadedMonthKeys.has(monthKey.trim());
}

function applyAssignmentRowsToCache(rows: TeamLeadScheduleAssignmentRow[]) {
  assignmentStoreCache = {
    entries: Object.fromEntries(
      rows.map((row) => [row.month_key, normalizeMonthEntries(row.entries ?? {})]),
    ),
    rows: Object.fromEntries(
      rows.map((row) => [row.month_key, normalizeMonthRows(row.rows ?? {})]),
    ),
  };
  assignmentMonthUpdatedAtCache = Object.fromEntries(
    rows
      .filter((row) => Boolean(row.updated_at))
      .map((row) => [row.month_key, row.updated_at as string]),
  );
  assignmentPersistedSnapshotCache = Object.fromEntries(
    rows.map((row) => [row.month_key, JSON.stringify({
      entries: normalizeMonthEntries(row.entries ?? {}),
      rows: normalizeMonthRows(row.rows ?? {}),
    })]),
  );
  rows.forEach((row) => markAssignmentMonthLoaded(row.month_key));
}

function applyAssignmentMonthToCache(monthKey: string, row: TeamLeadScheduleAssignmentRow | null) {
  const nextEntries = { ...assignmentStoreCache.entries };
  const nextRows = { ...assignmentStoreCache.rows };
  markAssignmentMonthLoaded(monthKey);

  if (row) {
    nextEntries[monthKey] = normalizeMonthEntries(row.entries ?? {});
    nextRows[monthKey] = normalizeMonthRows(row.rows ?? {});
    setAssignmentMonthUpdatedAt(monthKey, row.updated_at);
    assignmentPersistedSnapshotCache[monthKey] = JSON.stringify({
      entries: nextEntries[monthKey],
      rows: nextRows[monthKey],
    });
  } else {
    delete nextEntries[monthKey];
    delete nextRows[monthKey];
    setAssignmentMonthUpdatedAt(monthKey, null);
    delete assignmentPersistedSnapshotCache[monthKey];
  }

  assignmentStoreCache = {
    entries: nextEntries,
    rows: nextRows,
  };
}

function applyAssignmentDisplayRowsToCache(rows: TeamLeadScheduleAssignmentRow[], monthKeys: string[]) {
  const nextEntries = { ...assignmentStoreCache.entries };
  const nextRows = { ...assignmentStoreCache.rows };
  const rowMap = new Map(rows.map((row) => [row.month_key, row] as const));

  monthKeys.forEach((monthKey) => {
    const row = rowMap.get(monthKey);
    if (row) {
      nextEntries[monthKey] = normalizeMonthEntries(row.entries ?? {});
      nextRows[monthKey] = normalizeMonthRows(row.rows ?? {});
    } else {
      delete nextEntries[monthKey];
      delete nextRows[monthKey];
    }
  });

  assignmentStoreCache = {
    entries: nextEntries,
    rows: nextRows,
  };
}

async function readJsonErrorMessage(response: Response, fallback: string) {
  try {
    const body = (await response.json()) as { message?: unknown };
    return typeof body.message === "string" && body.message.trim() ? body.message : fallback;
  } catch {
    return fallback;
  }
}

export async function refreshScheduleAssignmentDisplayMonths(monthKeys: string[]) {
  const normalizedMonthKeys = normalizeAssignmentMonthKeys(monthKeys);
  if (normalizedMonthKeys.length === 0 || typeof window === "undefined") {
    return;
  }

  const response = await fetch("/api/schedule/assignment-display", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ monthKeys: normalizedMonthKeys }),
  });

  if (!response.ok) {
    throw new Error(await readJsonErrorMessage(response, "일정배정 표시 정보를 불러오지 못했습니다."));
  }

  const payload = (await response.json()) as { rows?: TeamLeadScheduleAssignmentRow[] };
  applyAssignmentDisplayRowsToCache(Array.isArray(payload.rows) ? payload.rows : [], normalizedMonthKeys);
}

/**
 * 보호 대상 key의 암호문을 복호화한다. 평문은 그대로 둔다.
 * 잠겨 있으면(열쇠 없음, DESK 등) state를 null로 바꿔 빈 값으로 보이게 한다. 저장은 persistTeamLeadState에서 막힌다.
 */
async function readProtectedTeamLeadState(key: string, rawState: unknown) {
  return (await readProtectedTeamLeadStateResult(key, rawState)).state;
}

async function readProtectedTeamLeadStateResult(key: string, rawState: unknown) {
  if (!looksLikeTeamLeadEnvelope(rawState)) {
    return { locked: false as const, state: rawState };
  }
  return (await loadTeamLeadProtectedState()).read(key, rawState);
}

async function decryptTeamLeadStateRows(rows: TeamLeadStateRow[]) {
  return Promise.all(rows.map(async (row) => ({ ...row, state: await readProtectedTeamLeadState(row.key, row.state) })));
}

function applyTeamLeadMetaStateRows(rows: TeamLeadStateRow[]) {
  const rowMap = new Map(rows.map((row) => [row.key, row] as const));
  contributionManualCache = normalizeContributionManualStore(rowMap.get(TEAM_LEAD_CONTRIBUTION_STATE_KEY)?.state);
  const finalCutRow = rowMap.get(TEAM_LEAD_FINAL_CUT_STATE_KEY);
  // 낙관적 동시성 기준이 되는 updated_at을 DB 기준으로 갱신.
  finalCutUpdatedAt = finalCutRow?.updated_at ?? null;
  // DB 스냅샷 위에 아직 저장 확정되지 않은 로컬 편집을 다시 얹어, 저장 대기 중인 체크가
  // 새로고침으로 사라지지 않도록 한다.
  finalCutCache = applyFinalCutPendingWrites(normalizeFinalCutStore(finalCutRow?.state));
}

export function getScheduleAssignmentStore(): ScheduleAssignmentDataStore {
  return normalizeScheduleAssignmentDataStore(assignmentStoreCache);
}

function emitTeamLeadEvent(eventName: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(eventName));
}

export function emitTeamLeadStorageStatus(detail: { ok: boolean; message: string }) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(TEAM_LEAD_STORAGE_STATUS_EVENT, { detail }));
}

async function readAssignmentMonthUpdatedAt(
  supabase: Awaited<ReturnType<typeof getPortalSupabaseClient>>,
  monthKey: string,
) {
  const cachedUpdatedAt = assignmentMonthUpdatedAtCache[monthKey];
  if (cachedUpdatedAt) {
    return cachedUpdatedAt;
  }

  const { data, error } = await supabase
    .from("team_lead_schedule_assignments")
    .select("month_key, updated_at")
    .eq("month_key", monthKey)
    .maybeSingle<{ month_key: string; updated_at: string }>();

  if (error) {
    throw new Error(error.message);
  }

  setAssignmentMonthUpdatedAt(monthKey, data?.updated_at);
  return data?.updated_at ?? null;
}

async function persistScheduleAssignmentStore(
  store: ScheduleAssignmentDataStore,
  monthKeys: string[],
) {
  const session = await getPortalSession();
  if (!session?.approved) {
    throw new Error("승인된 로그인 세션이 필요합니다.");
  }

  const supabase = await getPortalSupabaseClient();
  const normalized = normalizeScheduleAssignmentDataStore(store);
  const targetMonthKeys = Array.from(new Set(monthKeys.filter(Boolean)));
  const conflictMonthKeys: string[] = [];

  for (const monthKey of targetMonthKeys) {
    const row = {
      month_key: monthKey,
      entries: normalized.entries[monthKey] ?? {},
      rows: normalized.rows[monthKey] ?? {},
      updated_by: session.id,
    };
    const knownUpdatedAt = await readAssignmentMonthUpdatedAt(supabase, monthKey);

    if (knownUpdatedAt) {
      const { data, error } = await supabase
        .from("team_lead_schedule_assignments")
        .update({
          entries: row.entries,
          rows: row.rows,
          updated_by: row.updated_by,
        })
        .eq("month_key", monthKey)
        .eq("updated_at", knownUpdatedAt)
        .select("month_key, updated_at")
        .maybeSingle<{ month_key: string; updated_at: string }>();

      if (error) {
        throw new Error(error.message);
      }

      if (!data?.updated_at) {
        conflictMonthKeys.push(monthKey);
        continue;
      }

      setAssignmentMonthUpdatedAt(monthKey, data.updated_at);
      markAssignmentMonthLoaded(monthKey);
      continue;
    }

    const { data, error } = await supabase
      .from("team_lead_schedule_assignments")
      .insert(row)
      .select("month_key, updated_at")
      .single<{ month_key: string; updated_at: string }>();

    if (error) {
      if (error.code === "23505") {
        conflictMonthKeys.push(monthKey);
        continue;
      }

      throw new Error(error.message);
    }

    setAssignmentMonthUpdatedAt(monthKey, data.updated_at);
    markAssignmentMonthLoaded(monthKey);
  }

  if (conflictMonthKeys.length > 0) {
    throw new ScheduleAssignmentConflictError(conflictMonthKeys);
  }
}

async function persistTeamLeadState(key: string, state: unknown) {
  const session = await getPortalSession();
  if (!session?.approved) {
    throw new Error("승인된 로그인 세션이 필요합니다.");
  }

  // 보호 대상 key(점수판·참고사항·기여도·분기 결과)는 암호화가 켜져 있으면 암호문으로 저장한다.
  // 이 기기가 잠겨 있으면 여기서 저장을 거부해 빈 값으로 암호문을 덮어쓰지 않는다.
  const storedState = TEAM_LEAD_PROTECTED_STATE_KEYS.has(key)
    ? await (await loadTeamLeadProtectedState()).prepareForWrite(key, state)
    : state;

  const supabase = await getPortalSupabaseClient();
  const { error } = await supabase.from("team_lead_state").upsert({
    key,
    state: storedState,
    updated_by: session.id,
  });

  if (error) {
    throw new Error(error.message);
  }
}

// 정제본 전용 저장: updated_at 기반 낙관적 동시성으로, 두 평가자가 동시에 다른 항목을
// 편집해도 서로의 체크를 덮어쓰지 않도록 충돌 시 최신 DB 상태에 로컬 편집을 다시 병합해
// 재시도한다. resolveConflict는 충돌 시 최신 DB 상태로부터 저장할 상태를 다시 만든다.
async function persistFinalCutState(
  state: Record<string, FinalCutDecision>,
  resolveConflict: (latest: Record<string, FinalCutDecision>) => Record<string, FinalCutDecision> = applyFinalCutPendingWrites,
) {
  const session = await getPortalSession();
  if (!session?.approved) {
    throw new Error("승인된 로그인 세션이 필요합니다.");
  }

  const supabase = await getPortalSupabaseClient();
  const maxAttempts = 5;
  let desiredState = normalizeFinalCutStore(state);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const knownUpdatedAt = finalCutUpdatedAt;

    if (knownUpdatedAt) {
      const { data, error } = await supabase
        .from("team_lead_state")
        .update({ state: desiredState, updated_by: session.id })
        .eq("key", TEAM_LEAD_FINAL_CUT_STATE_KEY)
        .eq("updated_at", knownUpdatedAt)
        .select("updated_at")
        .maybeSingle<{ updated_at: string }>();

      if (error) {
        throw new Error(error.message);
      }

      if (data?.updated_at) {
        finalCutUpdatedAt = data.updated_at;
        return desiredState;
      }
      // updated_at 불일치 = 그 사이 다른 평가자가 저장함. 아래에서 최신 상태로 재병합 후 재시도.
    } else {
      const { data, error } = await supabase
        .from("team_lead_state")
        .insert({ key: TEAM_LEAD_FINAL_CUT_STATE_KEY, state: desiredState, updated_by: session.id })
        .select("updated_at")
        .maybeSingle<{ updated_at: string }>();

      if (!error && data?.updated_at) {
        finalCutUpdatedAt = data.updated_at;
        return desiredState;
      }

      if (error && error.code !== "23505") {
        throw new Error(error.message);
      }
      // 23505(이미 행 존재) = 다른 클라이언트가 먼저 만듦. 아래에서 최신 상태로 재병합 후 재시도.
    }

    const { data: latest, error: fetchError } = await supabase
      .from("team_lead_state")
      .select("state, updated_at")
      .eq("key", TEAM_LEAD_FINAL_CUT_STATE_KEY)
      .maybeSingle<{ state: unknown; updated_at: string }>();

    if (fetchError) {
      throw new Error(fetchError.message);
    }

    finalCutUpdatedAt = latest?.updated_at ?? null;
    const latestState = normalizeFinalCutStore(latest?.state);
    desiredState = normalizeFinalCutStore(resolveConflict(latestState));
    // 다른 평가자의 변경을 화면에도 반영하면서, 저장 대기 중인 내 편집은 유지.
    finalCutCache = desiredState;
    emitTeamLeadEvent(TEAM_LEAD_FINAL_CUT_EVENT);
  }

  throw new Error("정제본 저장 중 동시 편집 충돌이 반복되어 저장하지 못했습니다.");
}

async function persistFinalCutDecision(
  itemId: string,
  decision: FinalCutDecision,
  legacyItemId: string,
) {
  const session = await getPortalSession();
  if (!session?.approved) {
    throw new Error("승인된 로그인 세션이 필요합니다.");
  }

  const supabase = await getPortalSupabaseClient();
  const { data, error } = await supabase.rpc("update_team_lead_final_cut_decision", {
    p_item_id: itemId,
    p_decision: decision || null,
    p_legacy_item_id: legacyItemId || null,
  });

  if (error) {
    throw new Error(getSupabaseStorageErrorMessage(error, "정제본 체크 원자 저장 함수"));
  }

  if (typeof data === "string") {
    finalCutUpdatedAt = data;
  }
}

function normalizeAssignmentPersistDelayMs(value?: number) {
  if (!Number.isFinite(value)) {
    return 250;
  }

  return Math.max(200, Math.round(value as number));
}

function normalizeAssignmentMonthKeys(monthKeys: string[]) {
  return Array.from(new Set(monthKeys.map((monthKey) => monthKey.trim()).filter(Boolean))).sort((left, right) =>
    left.localeCompare(right),
  );
}

function getAssignmentMonthSnapshot(store: ScheduleAssignmentDataStore, monthKey: string) {
  return JSON.stringify({
    entries: normalizeMonthEntries(store.entries[monthKey] ?? {}),
    rows: normalizeMonthRows(store.rows[monthKey] ?? {}),
  });
}

export async function refreshTeamLeadAssignmentMonth(monthKey: string) {
  const normalizedMonthKey = monthKey.trim();
  if (!normalizedMonthKey) {
    return;
  }

  const existingPromise = assignmentMonthRefreshPromises.get(normalizedMonthKey);
  if (existingPromise) {
    return existingPromise;
  }

  const refreshPromise = (async () => {
    const session = await getPortalSession();
    if (!session?.approved) {
      applyAssignmentMonthToCache(normalizedMonthKey, null);
      clearAssignmentLoadedMonths();
      emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
      return;
    }

    const supabase = await getPortalSupabaseClient();
    const { data, error } = await supabase
      .from("team_lead_schedule_assignments")
      .select("month_key, entries, rows, updated_at")
      .eq("month_key", normalizedMonthKey)
      .maybeSingle<TeamLeadScheduleAssignmentRow>();

    if (error) {
      if (isSupabaseSchemaMissingError(error)) {
        console.warn(getSupabaseStorageErrorMessage(error, "team_lead_schedule_assignments"));
        applyAssignmentMonthToCache(normalizedMonthKey, null);
        clearAssignmentLoadedMonths();
        emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
        return;
      }

      throw new Error(error.message);
    }

    // Keep large assignment JSONB reads scoped to the selected month.
    applyAssignmentMonthToCache(normalizedMonthKey, data ?? null);
    emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
  })().finally(() => {
    assignmentMonthRefreshPromises.delete(normalizedMonthKey);
  });

  assignmentMonthRefreshPromises.set(normalizedMonthKey, refreshPromise);
  return refreshPromise;
}

export async function refreshTeamLeadAssignmentMonths(monthKeys: string[]) {
  const normalizedMonthKeys = normalizeAssignmentMonthKeys(monthKeys);
  if (normalizedMonthKeys.length === 0) {
    return;
  }

  if (normalizedMonthKeys.length === 1) {
    return refreshTeamLeadAssignmentMonth(normalizedMonthKeys[0]);
  }

  const refreshKey = normalizedMonthKeys.join(",");
  const existingPromise = assignmentMonthsRefreshPromises.get(refreshKey);
  if (existingPromise) {
    return existingPromise;
  }

  const refreshPromise = (async () => {
    const session = await getPortalSession();
    if (!session?.approved) {
      normalizedMonthKeys.forEach((monthKey) => applyAssignmentMonthToCache(monthKey, null));
      clearAssignmentLoadedMonths();
      emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
      return;
    }

    const supabase = await getPortalSupabaseClient();
    const { data, error } = await supabase
      .from("team_lead_schedule_assignments")
      .select("month_key, entries, rows, updated_at")
      .in("month_key", normalizedMonthKeys)
      .returns<TeamLeadScheduleAssignmentRow[]>();

    if (error) {
      if (isSupabaseSchemaMissingError(error)) {
        console.warn(getSupabaseStorageErrorMessage(error, "team_lead_schedule_assignments"));
        normalizedMonthKeys.forEach((monthKey) => applyAssignmentMonthToCache(monthKey, null));
        clearAssignmentLoadedMonths();
        emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
        return;
      }

      throw new Error(error.message);
    }

    const rowMap = new Map((data ?? []).map((row) => [row.month_key, row] as const));
    normalizedMonthKeys.forEach((monthKey) => {
      applyAssignmentMonthToCache(monthKey, rowMap.get(monthKey) ?? null);
    });
    emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
  })().finally(() => {
    assignmentMonthsRefreshPromises.delete(refreshKey);
  });

  assignmentMonthsRefreshPromises.set(refreshKey, refreshPromise);
  return refreshPromise;
}

export async function refreshTeamLeadMetaState() {
  if (teamLeadMetaRefreshPromise) {
    return teamLeadMetaRefreshPromise;
  }

  teamLeadMetaRefreshPromise = (async () => {
    const session = await getPortalSession();
    if (!session?.approved) {
      contributionManualCache = {};
      finalCutCache = {};
      finalCutPendingWrites = {};
      finalCutUpdatedAt = null;
      emitTeamLeadEvent(TEAM_LEAD_CONTRIBUTION_EVENT);
      emitTeamLeadEvent(TEAM_LEAD_FINAL_CUT_EVENT);
      return;
    }

    const supabase = await getPortalSupabaseClient();
    const { data, error } = await supabase
      .from("team_lead_state")
      .select("key, state, updated_at")
      .in("key", [TEAM_LEAD_CONTRIBUTION_STATE_KEY, TEAM_LEAD_FINAL_CUT_STATE_KEY])
      .returns<TeamLeadStateRow[]>();

    if (error) {
      if (isSupabaseSchemaMissingError(error)) {
        console.warn(getSupabaseStorageErrorMessage(error, "team_lead_state"));
        contributionManualCache = {};
        finalCutCache = {};
        finalCutPendingWrites = {};
        finalCutUpdatedAt = null;
        emitTeamLeadEvent(TEAM_LEAD_CONTRIBUTION_EVENT);
        emitTeamLeadEvent(TEAM_LEAD_FINAL_CUT_EVENT);
        return;
      }

      throw new Error(error.message);
    }

    applyTeamLeadMetaStateRows(await decryptTeamLeadStateRows(data ?? []));
    finalCutCache = await recoverLegacyFinalCutStoreIfNeeded(finalCutCache);
    emitTeamLeadEvent(TEAM_LEAD_CONTRIBUTION_EVENT);
    emitTeamLeadEvent(TEAM_LEAD_FINAL_CUT_EVENT);
  })().finally(() => {
    teamLeadMetaRefreshPromise = null;
  });

  return teamLeadMetaRefreshPromise;
}

export async function refreshTeamLeadState() {
  if (teamLeadRefreshPromise) {
    return teamLeadRefreshPromise;
  }

  teamLeadRefreshPromise = (async () => {
    const session = await getPortalSession();
    if (!session?.approved) {
      assignmentStoreCache = { entries: {}, rows: {} };
      assignmentMonthUpdatedAtCache = {};
      assignmentPersistedSnapshotCache = {};
      clearAssignmentLoadedMonths();
      emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
      await refreshTeamLeadMetaState();
      return;
    }

    const supabase = await getPortalSupabaseClient();
    const { data: assignmentRows, error: assignmentError } = await supabase
      .from("team_lead_schedule_assignments")
      .select("month_key, entries, rows, updated_at")
      .returns<TeamLeadScheduleAssignmentRow[]>();

    if (assignmentError) {
      if (isSupabaseSchemaMissingError(assignmentError)) {
        console.warn(getSupabaseStorageErrorMessage(assignmentError, "team_lead_schedule_assignments"));
        assignmentStoreCache = { entries: {}, rows: {} };
        assignmentMonthUpdatedAtCache = {};
        assignmentPersistedSnapshotCache = {};
        clearAssignmentLoadedMonths();
        emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
        await refreshTeamLeadMetaState();
        return;
      }

      throw new Error(assignmentError.message);
    }

    applyAssignmentRowsToCache(assignmentRows ?? []);
    emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
    await refreshTeamLeadMetaState();
  })().finally(() => {
    teamLeadRefreshPromise = null;
  });

  return teamLeadRefreshPromise;
}

export function saveScheduleAssignmentStore(
  store: ScheduleAssignmentDataStore,
  monthKeys: string[] = Object.keys({ ...store.entries, ...store.rows }),
  options: SaveScheduleAssignmentStoreOptions = {},
) {
  const normalizedStore = normalizeScheduleAssignmentDataStore(store);
  const changedMonthKeys = Array.from(new Set(monthKeys.filter(Boolean))).filter(
    (monthKey) => getAssignmentMonthSnapshot(normalizedStore, monthKey) !== assignmentPersistedSnapshotCache[monthKey],
  );

  assignmentStoreCache = normalizedStore;

  if (changedMonthKeys.length === 0) {
    return Promise.resolve();
  }

  saveScheduleAssignmentAutosaveBackups(normalizedStore, changedMonthKeys);

  const unloadedMonthKeys = changedMonthKeys.filter((monthKey) => !isScheduleAssignmentMonthLoaded(monthKey));
  if (unloadedMonthKeys.length > 0) {
    assignmentStoreCache = normalizedStore;
    emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
    emitTeamLeadStorageStatus({
      ok: false,
      message: "일정배정 월 데이터를 아직 불러오는 중이라 저장을 보류했습니다. 최신 DB 내용을 먼저 다시 불러옵니다.",
    });
    return Promise.all(unloadedMonthKeys.map((monthKey) => refreshTeamLeadAssignmentMonth(monthKey))).then(() => undefined);
  }

  emitTeamLeadEvent(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT);
  changedMonthKeys.forEach((monthKey) => assignmentPersistMonthKeys.add(monthKey));

  if (assignmentPersistTimer) {
    clearTimeout(assignmentPersistTimer);
  }

  const requestedDelayMs = normalizeAssignmentPersistDelayMs(options.debounceMs);
  assignmentPersistDelayMs =
    assignmentPersistDelayMs === null ? requestedDelayMs : Math.min(assignmentPersistDelayMs, requestedDelayMs);

  return new Promise<void>((resolve) => {
    assignmentPersistResolvers.push(resolve);
    assignmentPersistTimer = setTimeout(() => {
      const pendingMonthKeys = Array.from(assignmentPersistMonthKeys);
      const pendingStore = normalizeScheduleAssignmentDataStore(assignmentStoreCache);
      const persistableMonthKeys = pendingMonthKeys.filter(
        (monthKey) => getAssignmentMonthSnapshot(pendingStore, monthKey) !== assignmentPersistedSnapshotCache[monthKey],
      );
      assignmentPersistMonthKeys.clear();
      assignmentPersistTimer = null;
      assignmentPersistDelayMs = null;

      if (persistableMonthKeys.length === 0) {
        const resolvers = [...assignmentPersistResolvers];
        assignmentPersistResolvers = [];
        resolvers.forEach((item) => item());
        return;
      }

      persistScheduleAssignmentStore(pendingStore, persistableMonthKeys)
        .then(() => {
          persistableMonthKeys.forEach((monthKey) => {
            assignmentPersistedSnapshotCache[monthKey] = getAssignmentMonthSnapshot(pendingStore, monthKey);
          });
        })
        .catch(async (error) => {
          emitTeamLeadStorageStatus({
            ok: false,
            message:
              error instanceof ScheduleAssignmentConflictError
                ? "다른 사용자가 먼저 같은 일정배정을 저장했습니다. 최신 내용으로 다시 불러왔습니다."
                : error instanceof Error
                  ? error.message
                  : "일정배정 저장에 실패했습니다. DB 기준 상태로 복구합니다.",
          });
          if (persistableMonthKeys.length > 0) {
            await Promise.all(persistableMonthKeys.map((monthKey) => refreshTeamLeadAssignmentMonth(monthKey)));
            return;
          }
          await refreshTeamLeadState();
        })
        .finally(() => {
          const resolvers = [...assignmentPersistResolvers];
          assignmentPersistResolvers = [];
          resolvers.forEach((item) => item());
        });
    }, assignmentPersistDelayMs ?? requestedDelayMs);
  });
}

function parseTimeMinutes(value: string) {
  const trimmed = value.trim();
  if (!/^\d{2}:\d{2}$/.test(trimmed)) return null;
  const [hoursText, minutesText] = trimmed.split(":");
  const hours = Number(hoursText);
  const minutes = Number(minutesText);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }
  return hours * 60 + minutes;
}

function normalizeDutyLabel(value: string) {
  return value.replace(/\s+/g, "").trim();
}

function getScheduleAssignmentDutySortRank(duty: string) {
  const normalized = normalizeDutyLabel(duty);
  switch (normalized) {
    case "조근":
      return 0;
    case "일반":
      return 1;
    case "연장":
      return 2;
    case "석근":
      return 3;
    case "야근":
      return 4;
    case "뉴스대기":
      return 5;
    default:
      return 100;
  }
}

function isWeekendDateKey(dateKey: string) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  const dayOfWeek = date.getDay();
  return dayOfWeek === 0 || dayOfWeek === 6;
}

function isWeekendDutyDay(day: DaySchedule | null, dateKey: string) {
  if (!day) return isWeekendDateKey(dateKey);
  return day.isWeekend;
}

function getDutyBaseTimes(duty: string, dateKey: string, day: DaySchedule | null) {
  const normalized = normalizeDutyLabel(duty);
  switch (normalized) {
    case "조근":
      return isWeekendDutyDay(day, dateKey)
        ? { clockIn: 9 * 60, clockOut: 18 * 60 }
        : { clockIn: 7 * 60, clockOut: 16 * 60 };
    case "일반":
    case "국회":
    case "국회지원":
    case "법조":
    case "법조지원":
    case "수원":
      return { clockIn: 9 * 60, clockOut: 18 * 60 };
    case "연장":
      return { clockIn: 10 * 60, clockOut: 19 * 60 };
    case "석근":
      return { clockIn: 13 * 60, clockOut: 21 * 60 };
    case "야근":
      return { clockIn: 16 * 60 + 30, clockOut: 7 * 60 + 30 };
    case "뉴스대기":
      return { clockIn: 11 * 60, clockOut: 20 * 60 };
    default:
      return null;
  }
}

function formatTimeMinutes(minutes: number) {
  const normalized = ((minutes % (24 * 60)) + 24 * 60) % (24 * 60);
  const hours = Math.floor(normalized / 60);
  const mins = normalized % 60;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

export function getScheduleAssignmentBaseTimes(duty: string, dateKey: string, day: DaySchedule | null) {
  const baseTimes = getDutyBaseTimes(duty, dateKey, day);
  if (!baseTimes) return null;
  return {
    ...baseTimes,
    clockInText: formatTimeMinutes(baseTimes.clockIn),
    clockOutText: formatTimeMinutes(baseTimes.clockOut),
  };
}

export function getScheduleAssignmentTimeColor(
  field: "clockIn" | "clockOut",
  value: string,
  duty: string,
  dateKey: string,
  day: DaySchedule | null,
): AssignmentTimeColor {
  const baseTimes = getDutyBaseTimes(duty, dateKey, day);
  const minutes = parseTimeMinutes(value);
  if (!baseTimes || minutes === null) return "";

  if (field === "clockIn") {
    if (minutes < baseTimes.clockIn) return "blue";
    if (minutes > baseTimes.clockIn) return "red";
    return "";
  }

  if (minutes > baseTimes.clockOut) return "yellow";
  return "";
}

function toScoreByHalfHour(minutes: number) {
  if (minutes < 30) return 0;
  return Math.floor(minutes / 30) * 0.1;
}

function roundScore(score: number) {
  return Math.round(score * 10) / 10;
}

function normalizeContributionManualItem(item: Partial<ContributionManualItem> | undefined): ContributionManualItem | null {
  if (!item) return null;
  const label = typeof item.label === "string" ? item.label.trim() : "";
  const score = roundScore(Number(item.score) || 0);
  if (!label) return null;
  return {
    id: typeof item.id === "string" && item.id ? item.id : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    label,
    score,
  };
}

function normalizeContributionManualYearStore(store: unknown) {
  if (!store || typeof store !== "object") return {} as ContributionManualYearStore;
  return Object.fromEntries(
    Object.entries(store as Record<string, unknown>).map(([name, items]) => [
      name,
      Array.isArray(items)
        ? items
            .map((item) => normalizeContributionManualItem(item as Partial<ContributionManualItem> | undefined))
            .filter((item): item is ContributionManualItem => Boolean(item))
        : [],
    ]),
  ) as ContributionManualYearStore;
}

function normalizeContributionManualStore(store: unknown) {
  if (!store || typeof store !== "object") return {} as ContributionManualStore;
  const record = store as Record<string, unknown>;
  const hasLegacyShape = Object.values(record).some((value) => Array.isArray(value));

  if (hasLegacyShape) {
    return {
      [String(getTeamLeadEvaluationYear())]: normalizeContributionManualYearStore(record),
    } satisfies ContributionManualStore;
  }

  return Object.fromEntries(
    Object.entries(record).map(([yearKey, yearStore]) => [yearKey, normalizeContributionManualYearStore(yearStore)]),
  ) as ContributionManualStore;
}

function getAllContributionManualStore() {
  return normalizeContributionManualStore(contributionManualCache);
}

export function getContributionManualStore(evaluationYear = getTeamLeadEvaluationYear()) {
  return normalizeContributionManualYearStore(getAllContributionManualStore()[String(evaluationYear)] ?? {});
}

export function saveContributionManualStore(
  store: ContributionManualYearStore,
  evaluationYear = getTeamLeadEvaluationYear(),
) {
  const previous = getAllContributionManualStore();
  const normalizedYearStore = normalizeContributionManualYearStore(store);
  const next = { ...previous };

  if (Object.keys(normalizedYearStore).length > 0) {
    next[String(evaluationYear)] = normalizedYearStore;
  } else {
    delete next[String(evaluationYear)];
  }

  contributionManualCache = next;
  emitTeamLeadEvent(TEAM_LEAD_CONTRIBUTION_EVENT);
  return persistTeamLeadState(TEAM_LEAD_CONTRIBUTION_STATE_KEY, next).catch(async (error) => {
    emitTeamLeadStorageStatus({
      ok: false,
      message: error instanceof Error ? error.message : "기여도 수동 점수 저장에 실패했습니다. DB 기준 상태로 복구합니다.",
    });
    contributionManualCache = previous;
    emitTeamLeadEvent(TEAM_LEAD_CONTRIBUTION_EVENT);
    await refreshTeamLeadMetaState();
  });
}

export function updateContributionManualItems(
  name: string,
  items: ContributionManualItem[],
  evaluationYear = getTeamLeadEvaluationYear(),
) {
  const trimmedName = name.trim();
  if (!trimmedName) return;
  const store = getContributionManualStore(evaluationYear);
  const next = {
    ...store,
    [trimmedName]: items
      .map((item) => normalizeContributionManualItem(item))
      .filter((item): item is ContributionManualItem => Boolean(item)),
  };
  void saveContributionManualStore(next, evaluationYear);
}

function normalizeFinalCutDecision(value: unknown): FinalCutDecision {
  return value === "circle" || value === "triangle" || value === "cross" ? value : "";
}

function normalizeFinalCutStore(store: unknown) {
  if (!store || typeof store !== "object") return {} as Record<string, FinalCutDecision>;
  return Object.fromEntries(
    Object.entries(store as Record<string, unknown>).map(([key, value]) => [key, normalizeFinalCutDecision(value)]),
  ) as Record<string, FinalCutDecision>;
}

function getFinalCutDecisionCount(store: Record<string, FinalCutDecision>) {
  return Object.values(store).filter(Boolean).length;
}

function readLegacyFinalCutStore() {
  if (typeof window === "undefined") return {} as Record<string, FinalCutDecision>;
  try {
    const raw = window.localStorage.getItem(TEAM_LEAD_FINAL_CUT_LEGACY_STORAGE_KEY);
    if (!raw) return {} as Record<string, FinalCutDecision>;
    return normalizeFinalCutStore(JSON.parse(raw));
  } catch {
    return {} as Record<string, FinalCutDecision>;
  }
}

function hasMigratedLegacyFinalCutStore() {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(TEAM_LEAD_FINAL_CUT_LEGACY_MIGRATION_KEY) === "1";
  } catch {
    return true;
  }
}

function markLegacyFinalCutStoreMigrated() {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TEAM_LEAD_FINAL_CUT_LEGACY_MIGRATION_KEY, "1");
  } catch {
    // Migration marker is best-effort; failing to write it should not block recovery.
  }
}

function hasRecoverableLegacyFinalCutDecision(
  legacyStore: Record<string, FinalCutDecision>,
  currentStore: Record<string, FinalCutDecision>,
) {
  return Object.entries(legacyStore).some(([key, decision]) => Boolean(decision) && !currentStore[key]);
}

async function recoverLegacyFinalCutStoreIfNeeded(currentStore: Record<string, FinalCutDecision>) {
  const normalizedCurrent = normalizeFinalCutStore(currentStore);
  const legacyStore = readLegacyFinalCutStore();
  if (getFinalCutDecisionCount(legacyStore) === 0) {
    return normalizedCurrent;
  }

  const hasRecoverableDecision = hasRecoverableLegacyFinalCutDecision(legacyStore, normalizedCurrent);
  if (hasMigratedLegacyFinalCutStore() && !hasRecoverableDecision) {
    return normalizedCurrent;
  }

  const mergedStore = normalizeFinalCutStore({ ...legacyStore, ...normalizedCurrent });
  if (!hasRecoverableDecision || getFinalCutDecisionCount(mergedStore) === getFinalCutDecisionCount(normalizedCurrent)) {
    markLegacyFinalCutStoreMigrated();
    return normalizedCurrent;
  }

  try {
    // 충돌(다른 평가자가 그 사이 저장) 시에도 레거시 복구분을 최신 DB 상태에 다시 얹어 보존.
    const persisted = await persistFinalCutState(mergedStore, (latest) =>
      normalizeFinalCutStore({ ...legacyStore, ...latest }),
    );
    markLegacyFinalCutStoreMigrated();
    return persisted;
  } catch (error) {
    emitTeamLeadStorageStatus({
      ok: false,
      message: error instanceof Error ? error.message : "브라우저 저장 정제본 복구에 실패했습니다. DB 기준 상태로 표시합니다.",
    });
    return normalizedCurrent;
  }
}

export function getFinalCutStore() {
  return normalizeFinalCutStore(finalCutCache);
}

// 저장 대기 중인 로컬 편집을 DB 스냅샷 위에 다시 얹는다. 값이 ""이면 삭제 의도.
function applyFinalCutPendingWrites(base: Record<string, FinalCutDecision>) {
  if (Object.keys(finalCutPendingWrites).length === 0) {
    return normalizeFinalCutStore(base);
  }
  const next = normalizeFinalCutStore(base);
  Object.entries(finalCutPendingWrites).forEach(([id, decision]) => {
    if (decision) {
      next[id] = decision;
    } else if (id.startsWith("final-cut-v2::")) {
      // 안정 키에는 명시적 해제 tombstone을 남겨 다른 브라우저의 레거시 값이 부활하지 않게 한다.
      next[id] = "";
    } else {
      delete next[id];
    }
  });
  return next;
}

// 저장이 DB에 확정된 뒤, 그 사이 더 새로운 편집이 없었던 항목만 대기 목록에서 비운다.
function clearFinalCutPendingWrite(itemId: string, intended: FinalCutDecision) {
  if (finalCutPendingWrites[itemId] === intended) {
    delete finalCutPendingWrites[itemId];
  }
}

export function updateFinalCutDecision(
  itemId: string,
  decision: FinalCutDecision,
  legacyItemId = "",
) {
  const trimmedId = itemId.trim();
  if (!trimmedId) return;
  const trimmedLegacyId = legacyItemId.trim();
  const store = getFinalCutStore();
  const normalizedDecision = normalizeFinalCutDecision(decision);

  // 저장 확정 전까지 새로고침에 덮어쓰이지 않도록 안정 키의 의도를 대기 목록에 기록한다.
  // 레거시 키는 같은 트랜잭션에서 제거해, 체크 해제 후 이전 값이 다시 살아나는 것을 막는다.
  finalCutPendingWrites[trimmedId] = normalizedDecision;
  if (trimmedLegacyId && trimmedLegacyId !== trimmedId) {
    finalCutPendingWrites[trimmedLegacyId] = "";
  }

  const next = { ...store };
  if (!normalizedDecision) {
    // 명시적 해제 tombstone을 유지해야 레거시 브라우저가 예전 체크를 되살리지 못한다.
    next[trimmedId] = "";
  } else {
    next[trimmedId] = normalizedDecision;
  }
  if (trimmedLegacyId && trimmedLegacyId !== trimmedId) {
    delete next[trimmedLegacyId];
  }
  finalCutCache = normalizeFinalCutStore(next);
  emitTeamLeadEvent(TEAM_LEAD_FINAL_CUT_EVENT);

  const previousQueue = finalCutDecisionQueues.get(trimmedId) ?? Promise.resolve();
  const queuedSave = previousQueue
    .catch(() => undefined)
    .then(async () => {
      try {
        await persistFinalCutDecision(trimmedId, normalizedDecision, trimmedLegacyId);
        clearFinalCutPendingWrite(trimmedId, normalizedDecision);
        if (trimmedLegacyId && trimmedLegacyId !== trimmedId) {
          clearFinalCutPendingWrite(trimmedLegacyId, "");
        }
      } catch (error) {
        clearFinalCutPendingWrite(trimmedId, normalizedDecision);
        if (trimmedLegacyId && trimmedLegacyId !== trimmedId) {
          clearFinalCutPendingWrite(trimmedLegacyId, "");
        }
        emitTeamLeadStorageStatus({
          ok: false,
          message: error instanceof Error ? error.message : "정제본 저장에 실패했습니다. DB 기준 상태로 복구합니다.",
        });
        await refreshTeamLeadMetaState();
      }
    });

  finalCutDecisionQueues.set(trimmedId, queuedSave);
  void queuedSave.finally(() => {
    if (finalCutDecisionQueues.get(trimmedId) === queuedSave) {
      finalCutDecisionQueues.delete(trimmedId);
    }
  });
  return queuedSave;
}

function shouldIncludeFinalCutDuty(duty: string) {
  const normalized = duty.replace(/\s+/g, "").trim();
  return Boolean(normalized) && normalized !== "석근";
}

function resolveTeamLeadEvaluationYear(baseDateOrYear: Date | number = new Date()) {
  return typeof baseDateOrYear === "number" ? baseDateOrYear : getTeamLeadEvaluationYear(baseDateOrYear);
}

export function getContributionPeriod(baseDateOrYear: Date | number = new Date()): ContributionPeriod {
  return getTeamLeadEvaluationPeriod(resolveTeamLeadEvaluationYear(baseDateOrYear));
}

function isMonthKeyInContributionPeriod(monthKey: string, period: ContributionPeriod) {
  return monthKey >= period.startMonthKey && monthKey <= period.endMonthKey;
}

function buildContributionItem(
  monthKey: string,
  dateKey: string,
  duty: string,
  entry: ScheduleAssignmentEntry,
  day: DaySchedule | null,
): ContributionScoreItem | null {
  const baseTimes = getDutyBaseTimes(duty, dateKey, day);
  const coverageScore = roundScore(entry.coverageScore ?? 0);
  if (!baseTimes && coverageScore <= 0) return null;

  const clockInMinutes = baseTimes ? parseTimeMinutes(entry.clockIn) : null;
  const clockOutMinutes = baseTimes ? parseTimeMinutes(entry.clockOut) : null;
  const clockInScore =
    !baseTimes || clockInMinutes === null ? 0 : toScoreByHalfHour(Math.max(0, baseTimes.clockIn - clockInMinutes));
  const clockOutScore =
    !baseTimes || clockOutMinutes === null ? 0 : toScoreByHalfHour(Math.max(0, clockOutMinutes - baseTimes.clockOut));
  const totalScore = roundScore(clockInScore + clockOutScore + coverageScore);

  if (totalScore <= 0) return null;

  return {
    monthKey,
    dateKey,
    duty,
    clockIn: entry.clockIn,
    clockOut: entry.clockOut,
    schedules: entry.schedules.map((item) => item.trim()).filter(Boolean),
    clockInScore: roundScore(clockInScore),
    clockOutScore: roundScore(clockOutScore),
    coverageScore,
    coverageNote: entry.coverageNote.trim(),
    totalScore,
  };
}

function getGeneratedHistorySchedules() {
  return readStoredScheduleState().generatedHistory;
}

function createSyntheticScheduleDay(date: Date): DaySchedule {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const dow = date.getDay();

  return {
    dateKey: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    day,
    month,
    year,
    dow,
    isWeekend: dow === 0 || dow === 6,
    isHoliday: false,
    isCustomHoliday: false,
    isWeekdayHoliday: false,
    isOverflowMonth: false,
    vacations: [],
    assignments: {},
    manualExtras: [],
    headerName: "",
    conflicts: [],
  };
}

function cloneScheduleDay(day: DaySchedule): DaySchedule {
  return JSON.parse(JSON.stringify(day)) as DaySchedule;
}

function buildCompleteMonthSchedule(
  schedule: GeneratedSchedule,
  allSchedulesByDateKey: Map<string, DaySchedule>,
) {
  const directDayMap = new Map(
    schedule.days
      .filter((day) => day.month === schedule.month && day.year === schedule.year)
      .map((day) => [day.dateKey, day] as const),
  );
  const lastDay = new Date(schedule.year, schedule.month, 0).getDate();
  const days = Array.from({ length: lastDay }, (_, index) => {
    const date = new Date(schedule.year, schedule.month - 1, index + 1);
    const dateKey = `${schedule.year}-${String(schedule.month).padStart(2, "0")}-${String(index + 1).padStart(2, "0")}`;
    const sourceDay = directDayMap.get(dateKey) ?? allSchedulesByDateKey.get(dateKey);
    return sourceDay ? cloneScheduleDay(sourceDay) : createSyntheticScheduleDay(date);
  });

  return {
    ...schedule,
    days,
  };
}

function normalizeTeamLeadSchedules(schedules: GeneratedSchedule[]) {
  const allSchedulesByDateKey = new Map<string, DaySchedule>();
  schedules.forEach((schedule) => {
    schedule.days.forEach((day) => {
      if (!allSchedulesByDateKey.has(day.dateKey)) {
        allSchedulesByDateKey.set(day.dateKey, day);
      }
    });
  });

  return schedules.map((schedule) => buildCompleteMonthSchedule(schedule, allSchedulesByDateKey));
}

function buildSyntheticScheduleFromAssignmentMonth(
  monthKey: string,
  store: ScheduleAssignmentDataStore,
): GeneratedSchedule | null {
  const [yearText, monthText] = monthKey.split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return null;
  }

  const lastDay = new Date(year, month, 0).getDate();
  const days = Array.from({ length: lastDay }, (_, index) =>
    createSyntheticScheduleDay(new Date(year, month - 1, index + 1)),
  );
  const dayMap = new Map(days.map((day) => [day.dateKey, day] as const));
  const groupedAssignments = new Map<string, Map<string, Array<{ index: number; name: string }>>>();
  const monthEntries = store.entries[monthKey] ?? {};
  const knownCategories = new Set([
    "조근",
    "일반",
    "기타",
    "연장",
    "석근",
    "야근",
    "제크",
    "휴가",
    "청와대",
    "국회",
    "청사",
    "주말조근",
    "주말일반근무",
    "뉴스대기",
    "국방부",
    "서울청사",
    "시청",
    "법조",
    "수원",
    "국회지원",
    "법조지원",
    "국내출장",
    "해외출장",
    "오전반차",
    "오후반차",
    "대기",
    "데스크",
    "철야",
  ]);

  Object.keys(monthEntries).forEach((rowKey) => {
    const parsed = parseScheduleAssignmentRowKey(rowKey);
    if (!parsed || !parsed.name || !parsed.dateKey.startsWith(`${monthKey}-`)) {
      return;
    }

    if (!dayMap.has(parsed.dateKey)) {
      return;
    }

    const dayAssignments = groupedAssignments.get(parsed.dateKey) ?? new Map<string, Array<{ index: number; name: string }>>();
    const categoryAssignments = dayAssignments.get(parsed.category) ?? [];
    categoryAssignments.push({ index: Number.isFinite(parsed.index) ? parsed.index : categoryAssignments.length, name: parsed.name });
    dayAssignments.set(parsed.category, categoryAssignments);
    groupedAssignments.set(parsed.dateKey, dayAssignments);
  });

  groupedAssignments.forEach((categories, dateKey) => {
    const day = dayMap.get(dateKey);
    if (!day) return;

    categories.forEach((items, category) => {
      const names = items
        .sort((left, right) => left.index - right.index)
        .map((item) => item.name.trim())
        .filter(Boolean);
      if (names.length === 0) return;
      day.assignments[category] = names;
    });

    if (day.assignments["휴가"]?.length) {
      day.vacations = [...day.assignments["휴가"]];
    }

    day.manualExtras = Object.keys(day.assignments).filter((category) => !knownCategories.has(category));
  });

  const nextStartDate = new Date(year, month, 1);
  return {
    year,
    month,
    monthKey,
    days,
    nextPointers: { ...defaultPointers },
    nextStartDate: `${nextStartDate.getFullYear()}-${String(nextStartDate.getMonth() + 1).padStart(2, "0")}-${String(nextStartDate.getDate()).padStart(2, "0")}`,
  };
}

function getAssignmentOnlySchedules(store: ScheduleAssignmentDataStore, existingMonthKeys: Set<string>) {
  const monthKeys = Array.from(new Set([...Object.keys(store.entries), ...Object.keys(store.rows)]))
    .filter((monthKey) => !existingMonthKeys.has(monthKey))
    .sort((left, right) => left.localeCompare(right));

  return monthKeys
    .map((monthKey) => buildSyntheticScheduleFromAssignmentMonth(monthKey, store))
    .filter((schedule): schedule is GeneratedSchedule => Boolean(schedule));
}

function parseScheduleAssignmentRowKey(rowKey: string) {
  const [dateKey, category, indexText, ...nameParts] = rowKey.split("::");
  if (!dateKey || !category || category === "custom" || nameParts.length === 0) {
    return null;
  }

  return {
    dateKey,
    category,
    index: Number(indexText),
    name: nameParts.join("::").trim(),
  };
}

function getScheduleAssignmentNameTagForDuty(duty: string): ScheduleAssignmentNameTag | null {
  switch (normalizeDutyLabel(duty)) {
    case "국회":
    case "국회지원":
    case "국방부":
      return "gov";
    case "법조":
    case "법조지원":
    case "수원":
      return "law";
    case "시청":
      return "city";
    case "청사":
    case "서울청사":
      return "office";
    case "오전반차":
    case "오후반차":
      return "half";
    default:
      return null;
  }
}

const scheduleAssignmentAutoNameTags = new Set<ScheduleAssignmentNameTag>([
  "gov",
  "law",
  "half",
  "city",
  "office",
]);

const scheduleAssignmentLinkedDutyCategoryMap: Record<string, string> = {
  국회: "국회",
  청와대: "청와대",
  청사: "청사",
  서울청사: "청사",
  국방부: "청사",
  시청: "청사",
};

function getScheduleAssignmentLinkedDutyCategory(duty: string) {
  return scheduleAssignmentLinkedDutyCategoryMap[normalizeDutyLabel(duty)] ?? null;
}

function getScheduleAssignmentRowDisplayCategory(row: Pick<ScheduleAssignmentRow, "duty">) {
  return getScheduleAssignmentLinkedDutyCategory(row.duty) ?? getScheduleCategoryLabel(row.duty);
}

function getScheduleAssignmentRowDisplaySignature(row: Pick<ScheduleAssignmentRow, "name" | "duty">) {
  const name = row.name.trim();
  const category = getScheduleAssignmentRowDisplayCategory(row);
  return name && category ? `${category}::${name}` : "";
}

function addUniqueName(target: string[], name: string) {
  const trimmed = name.trim();
  if (!trimmed || target.includes(trimmed)) return;
  target.push(trimmed);
}

function getScheduleAssignmentLinkedSourceNameTag(
  dayRows: ScheduleAssignmentDayRows,
  category: string,
  name: string,
) {
  const normalizedName = name.trim();
  if (!normalizedName) return null;

  for (const row of dayRows.addedRows) {
    if (row.name.trim() !== normalizedName) continue;
    const tag = getScheduleAssignmentNameTagForDuty(row.duty);
    const linkedCategory = getScheduleAssignmentLinkedDutyCategory(row.duty);
    if (linkedCategory && linkedCategory !== category) continue;
    if (!linkedCategory && !tag) continue;
    if (tag) return tag;
  }

  for (const [rowKey, override] of Object.entries(dayRows.rowOverrides)) {
    if (dayRows.deletedRowKeys.includes(rowKey)) continue;
    const parsed = parseScheduleAssignmentRowKey(rowKey);
    if (!parsed?.name) continue;

    const overrideName = override.name.trim() || parsed.name;
    if (overrideName !== normalizedName) continue;
    const tag = getScheduleAssignmentNameTagForDuty(override.duty);
    const linkedCategory = getScheduleAssignmentLinkedDutyCategory(override.duty);
    if (linkedCategory && linkedCategory !== category) continue;
    if (!linkedCategory && parsed.category !== category) continue;
    if (!tag) continue;
    if (tag) return tag;
  }

  return null;
}

function isScheduleAssignmentDateKey(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() + 1 === month && date.getDate() === day;
}

function isDateInBigEventAssignmentRange(
  dateKey: string,
  assignment: ScheduleBigEvent["assignments"][number],
) {
  const startDate = assignment.start_date.trim();
  const endDate = assignment.end_date.trim();
  return (
    isScheduleAssignmentDateKey(dateKey) &&
    isScheduleAssignmentDateKey(startDate) &&
    isScheduleAssignmentDateKey(endDate) &&
    startDate <= endDate &&
    dateKey >= startDate &&
    dateKey <= endDate
  );
}

export function getScheduleAssignmentBigEvents(
  source: GeneratedSchedule | GeneratedSchedule[] | null | undefined,
) {
  const schedules = Array.isArray(source) ? source : source ? [source] : [];
  return schedules.flatMap((schedule) => schedule.big_events ?? []);
}

export function getScheduleAssignmentBigEventDutyOptions(
  source: GeneratedSchedule | GeneratedSchedule[] | null | undefined,
) {
  return Array.from(
    new Set(
      getScheduleAssignmentBigEvents(source)
        .map((event) => event.name.trim())
        .filter(Boolean),
    ),
  );
}

export function getScheduleAssignmentBigEventDuty(
  dateKey: string,
  name: string,
  bigEvents: ScheduleBigEvent[] | null | undefined,
) {
  const normalizedName = name.trim();
  if (!normalizedName) return "";

  for (const event of bigEvents ?? []) {
    const eventName = event.name.trim();
    if (!eventName) continue;
    const matched = event.assignments.some((assignment) =>
      assignment.name.trim() === normalizedName &&
      isDateInBigEventAssignmentRange(dateKey, assignment),
    );
    if (matched) return eventName;
  }

  return "";
}

function getScheduleAssignmentMonthKeyForDateKey(dateKey: string) {
  return isScheduleAssignmentDateKey(dateKey) ? dateKey.slice(0, 7) : "";
}

function getScheduleAssignmentDayRowsForDate(
  store: ScheduleAssignmentDataStore,
  scheduleMonthKey: string,
  dateKey: string,
) {
  const dateMonthKey = getScheduleAssignmentMonthKeyForDateKey(dateKey);
  return (
    (dateMonthKey ? store.rows[dateMonthKey]?.[dateKey] : null) ??
    store.rows[scheduleMonthKey]?.[dateKey] ??
    createDefaultScheduleAssignmentDayRows()
  );
}

export function applyScheduleAssignmentDutyCategoriesToSchedule(
  schedule: GeneratedSchedule,
  store: ScheduleAssignmentDataStore = getScheduleAssignmentStore(),
  bigEvents: ScheduleBigEvent[] | null | undefined = schedule.big_events,
) {
  const bigEventCategorySet = new Set((bigEvents ?? []).map((event) => event.name.trim()).filter(Boolean));
  let changed = false;

  const days = schedule.days.map((day) => {
    const dayRows = getScheduleAssignmentDayRowsForDate(store, schedule.monthKey, day.dateKey);
    const desiredByCategory = new Map<string, string[]>();

    // 평일 청와대 칸은 DESK 작성탭에서만 관리하므로 일정배정 행으로 덮어쓰지 않는다.
    const skipBlueHouse = isBlueHouseToggleDay(day);

    Object.values(scheduleAssignmentLinkedDutyCategoryMap).forEach((category) => {
      if (skipBlueHouse && category === BLUE_HOUSE_CATEGORY) return;
      if (day.assignments[category]?.length) {
        desiredByCategory.set(category, []);
      }
    });

    getScheduleAssignmentRows(day, dayRows, bigEvents).forEach((row) => {
      const category = getScheduleAssignmentLinkedDutyCategory(row.duty);
      if (!category) return;
      if (skipBlueHouse && category === BLUE_HOUSE_CATEGORY) return;
      const names = desiredByCategory.get(category) ?? [];
      addUniqueName(names, row.name);
      desiredByCategory.set(category, names);
    });

    const nextAssignments = Object.fromEntries(
      Object.entries(day.assignments).map(([category, names]) => [category, [...names]]),
    ) as Record<string, string[]>;

    desiredByCategory.forEach((desiredNames, category) => {
      const desiredNameSet = new Set(desiredNames);
      Object.entries(nextAssignments).forEach(([currentCategory, names]) => {
        if (currentCategory === category || currentCategory === "휴가") return;
        if (bigEventCategorySet.has(currentCategory)) return;
        nextAssignments[currentCategory] = names.filter((name) => !desiredNameSet.has(name.trim()));
      });

      if (desiredNames.length > 0) {
        nextAssignments[category] = desiredNames;
      } else {
        delete nextAssignments[category];
      }
    });

    Object.entries(nextAssignments).forEach(([category, names]) => {
      const nextNames = names.map((name) => name.trim()).filter(Boolean);
      if (nextNames.length > 0) {
        nextAssignments[category] = Array.from(new Set(nextNames));
      } else {
        delete nextAssignments[category];
      }
    });

    if (JSON.stringify(day.assignments) === JSON.stringify(nextAssignments)) {
      return day;
    }

    changed = true;
    return {
      ...day,
      assignments: nextAssignments,
      manualExtras: (day.manualExtras ?? []).filter((category) => Boolean(nextAssignments[category]?.length)),
    };
  });

  if (!changed) return schedule;
  return {
    ...schedule,
    days,
  };
}

export function applyScheduleAssignmentNameTagsToSchedule(
  schedule: GeneratedSchedule,
  store: ScheduleAssignmentDataStore = getScheduleAssignmentStore(),
  bigEvents: ScheduleBigEvent[] | null | undefined = schedule.big_events,
) {
  let changed = false;

  const days = schedule.days.map((day) => {
    const dayRows = getScheduleAssignmentDayRowsForDate(store, schedule.monthKey, day.dateKey);
    const rows = getScheduleAssignmentRows(day, dayRows, bigEvents);
    const nextTags = { ...(day.assignmentNameTags ?? {}) };
    let dayChanged = false;

    rows.forEach((row) => {
      if (row.isCustom) return;
      const parsed = parseScheduleAssignmentRowKey(row.key);
      if (!parsed?.name) return;

      const tagKey = buildScheduleAssignmentNameTagKey(parsed.category, parsed.name);
      const nextTag =
        getScheduleAssignmentLinkedSourceNameTag(dayRows, parsed.category, parsed.name) ??
        getScheduleAssignmentNameTagForDuty(row.duty);
      const currentTag = nextTags[tagKey] ?? null;

      if (currentTag && scheduleAssignmentAutoNameTags.has(currentTag)) {
        delete nextTags[tagKey];
        dayChanged = true;
      }

      if (!nextTag) return;
      if (nextTags[tagKey] !== nextTag) {
        nextTags[tagKey] = nextTag;
        dayChanged = true;
      }
    });

    if (!dayChanged) return day;
    changed = true;
    return {
      ...day,
      assignmentNameTags: nextTags,
    };
  });

  if (!changed) return schedule;
  return {
    ...schedule,
    days,
  };
}

export function applyScheduleAssignmentNameTagsToSchedules(
  schedules: GeneratedSchedule[],
  store: ScheduleAssignmentDataStore = getScheduleAssignmentStore(),
) {
  const bigEvents = getScheduleAssignmentBigEvents(schedules);
  return schedules.map((schedule) => applyScheduleAssignmentNameTagsToSchedule(schedule, store, bigEvents));
}

export function getTeamLeadSchedules() {
  const store = getScheduleAssignmentStore();
  const published = getPublishedSchedules().map((item) => item.schedule);
  const generated = getGeneratedHistorySchedules();
  const merged = new Map<string, GeneratedSchedule>();

  published.forEach((schedule) => {
    merged.set(schedule.monthKey, schedule);
  });
  generated.forEach((schedule) => {
    if (!merged.has(schedule.monthKey)) {
      merged.set(schedule.monthKey, schedule);
    }
  });
  getAssignmentOnlySchedules(store, new Set(merged.keys())).forEach((schedule) => {
    if (!merged.has(schedule.monthKey)) {
      merged.set(schedule.monthKey, schedule);
    }
  });

  const mergedSchedules = Array.from(merged.values())
    .sort((left, right) => left.monthKey.localeCompare(right.monthKey));
  const bigEvents = getScheduleAssignmentBigEvents(mergedSchedules);
  const schedules = mergedSchedules.map((schedule) => applyScheduleAssignmentDutyCategoriesToSchedule(schedule, store, bigEvents));

  return applyScheduleAssignmentNameTagsToSchedules(
    normalizeTeamLeadSchedules(schedules),
    store,
  );
}

export function getScheduleAssignmentRows(
  day: DaySchedule,
  dayRows: ScheduleAssignmentDayRows = createDefaultScheduleAssignmentDayRows(),
  bigEvents: ScheduleBigEvent[] | null | undefined = null,
) {
  const applyBigEventDuty = (row: ScheduleAssignmentRow): ScheduleAssignmentRow => {
    const bigEventDuty = getScheduleAssignmentBigEventDuty(day.dateKey, row.name, bigEvents);
    return bigEventDuty ? { ...row, duty: bigEventDuty } : row;
  };

  const addedRows = dayRows.addedRows.map((row) => ({
    key: createCustomAssignmentRowKey(day.dateKey, row.id),
    name: row.name,
    duty: row.duty,
    isCustom: true,
  }));
  const addedRowSignatures = new Set(
    addedRows.map(getScheduleAssignmentRowDisplaySignature).filter(Boolean),
  );

  const excludeBlueHouse = isBlueHouseToggleDay(day);
  const baseRows = Object.entries(day.assignments)
    .filter(([category, names]) => category !== "휴가" && category !== "제크" && names.length > 0)
    .filter(([category]) => !(excludeBlueHouse && category === BLUE_HOUSE_CATEGORY))
    .flatMap(([category, names]) =>
      names.map((name, index) => {
        const key = createAssignmentRowKey(day.dateKey, category, index, name);
        const override = dayRows.rowOverrides[key];
        return {
          key,
          name: override?.name || name,
          duty: override?.duty || getScheduleCategoryLabel(category),
          isCustom: false,
        };
      }),
    )
    .filter((row) => !dayRows.deletedRowKeys.includes(row.key))
    .filter((row) => !addedRowSignatures.has(getScheduleAssignmentRowDisplaySignature(row)));

  return [...addedRows, ...baseRows]
    .map(applyBigEventDuty)
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      const rankDiff =
        getScheduleAssignmentDutySortRank(left.row.duty) - getScheduleAssignmentDutySortRank(right.row.duty);
      if (rankDiff !== 0) return rankDiff;

      const normalizedLeftDuty = normalizeDutyLabel(left.row.duty);
      const normalizedRightDuty = normalizeDutyLabel(right.row.duty);
      const dutyDiff = normalizedLeftDuty.localeCompare(normalizedRightDuty, "ko");
      if (dutyDiff !== 0) return dutyDiff;

      return left.index - right.index;
    })
    .map(({ row }) => row) satisfies ScheduleAssignmentRow[];
}

function hasScheduleAssignmentTripDisplayForRow(
  rowKey: string,
  monthEntries: Record<string, ScheduleAssignmentEntry>,
  visibleTripTagMap: Map<string, ScheduleAssignmentVisibleTripTag>,
) {
  const entry = monthEntries[rowKey] ?? null;
  return Boolean(entry?.travelType || entry?.tripTagId || visibleTripTagMap.get(rowKey));
}

export function getScheduleAssignmentGeneralDisplayNames(
  day: DaySchedule,
  monthKey: string,
  dayRows: ScheduleAssignmentDayRows,
  store: ScheduleAssignmentDataStore = getScheduleAssignmentStore(),
  visibleTripTagMap: Map<string, ScheduleAssignmentVisibleTripTag> = new Map(),
  bigEvents: ScheduleBigEvent[] | null | undefined = null,
) {
  const monthEntries = store.entries[monthKey] ?? {};

  return getScheduleAssignmentRows(day, dayRows, bigEvents)
    .filter((row) => {
      if (getScheduleCategoryLabel(row.duty) === "일반") return true;
      if (row.isCustom) return false;

      const parsed = parseScheduleAssignmentRowKey(row.key);
      if (!parsed || getScheduleCategoryLabel(parsed.category) !== "일반") return false;

      return hasScheduleAssignmentTripDisplayForRow(row.key, monthEntries, visibleTripTagMap);
    })
    .map((row) => row.name.trim())
    .filter(Boolean);
}

interface TripTimelineRow {
  personName: string;
  rowKey: string;
  dateKey: string;
  duty: string;
  entry: ScheduleAssignmentEntry;
}

interface ActiveTripState {
  tripTagId: string;
  tripTagLabel: string;
  travelType: AssignmentTravelType;
}

function getTripFlowKey(
  trip: Pick<ActiveTripState, "tripTagId" | "tripTagLabel" | "travelType"> | null,
) {
  const tripTagId = trip?.tripTagId.trim() ?? "";
  if (tripTagId) return `${trip?.travelType ?? ""}::${tripTagId}`;

  const label = trip?.tripTagLabel.trim() ?? "";
  const travelType = trip?.travelType ?? "";
  if (!label || !travelType || travelType === "당일출장") return "";
  return `${travelType}::${label}`;
}

function isSameTripFlow(
  activeTrip: ActiveTripState | null,
  explicitTrip: Pick<ScheduleAssignmentVisibleTripTag, "tripTagId" | "tripTagLabel" | "travelType"> | null,
) {
  if (!activeTrip || !explicitTrip) return false;
  if (explicitTrip.tripTagId && explicitTrip.tripTagId === activeTrip.tripTagId) return true;
  if (explicitTrip.tripTagId && activeTrip.tripTagId) return false;

  const activeLabel = activeTrip.tripTagLabel.trim();
  const explicitLabel = explicitTrip.tripTagLabel.trim();
  if (!activeLabel || !explicitLabel) return false;

  return activeLabel === explicitLabel && explicitTrip.travelType === activeTrip.travelType;
}

interface TripAggregateBuilder {
  tripTagId: string;
  tripTagLabel: string;
  travelType: AssignmentTravelType;
  startDateKey: string;
  endDateKey: string;
  dateKeys: string[];
  dateKeySet: Set<string>;
  duties: string[];
  dutySet: Set<string>;
  schedules: string[];
  scheduleSet: Set<string>;
}

function buildTripTimelineRows(
  schedules: GeneratedSchedule[],
  store: ScheduleAssignmentDataStore,
) {
  const timelineMap = new Map<string, TripTimelineRow[]>();
  const bigEvents = getScheduleAssignmentBigEvents(schedules);
  // 출장 흐름은 월 경계와 무관하게 이어져야 하므로 날짜 기준으로 하루에 한 번만 모은다.
  // 해당 날짜의 실제 월 시트(일정배정 입력 기준)를 우선하고, 없으면 다음 달로 넘어간 이전 시트 날짜를 쓴다.
  const dayByDateKey = new Map<string, { day: DaySchedule; scheduleMonthKey: string; isOwnMonth: boolean }>();

  schedules.forEach((monthSchedule) => {
    monthSchedule.days.forEach((day) => {
      if (!isScheduleAssignmentDateKey(day.dateKey)) return;
      const isOwnMonth = day.month === monthSchedule.month && day.year === monthSchedule.year;
      const current = dayByDateKey.get(day.dateKey);
      if (current && (current.isOwnMonth || !isOwnMonth)) return;
      dayByDateKey.set(day.dateKey, { day, scheduleMonthKey: monthSchedule.monthKey, isOwnMonth });
    });
  });

  Array.from(dayByDateKey.values())
    .sort((left, right) => left.day.dateKey.localeCompare(right.day.dateKey))
    .forEach(({ day, scheduleMonthKey }) => {
      const dateMonthKey = getScheduleAssignmentMonthKeyForDateKey(day.dateKey);
      const dateMonthEntries = store.entries[dateMonthKey] ?? {};
      const scheduleMonthEntries = store.entries[scheduleMonthKey] ?? {};
      const dayRows = getScheduleAssignmentDayRowsForDate(store, scheduleMonthKey, day.dateKey);
      const rows = getScheduleAssignmentRows(day, dayRows, bigEvents);
      rows.forEach((row) => {
        const personName = row.name.trim();
        if (!personName) return;

        const entry = dateMonthEntries[row.key] ?? scheduleMonthEntries[row.key] ?? createDefaultScheduleAssignmentEntry();
        const current = timelineMap.get(personName) ?? [];
        current.push({
          personName,
          rowKey: row.key,
          dateKey: day.dateKey,
          duty: row.duty,
          entry,
        });
        timelineMap.set(personName, current);
      });
    });

  timelineMap.forEach((rows, personName) => {
    timelineMap.set(
      personName,
      [...rows].sort((left, right) => left.dateKey.localeCompare(right.dateKey) || left.rowKey.localeCompare(right.rowKey)),
    );
  });

  return timelineMap;
}

function addTripAggregateDay(builder: TripAggregateBuilder, row: TripTimelineRow) {
  if (!builder.dateKeySet.has(row.dateKey)) {
    builder.dateKeySet.add(row.dateKey);
    builder.dateKeys.push(row.dateKey);
    builder.startDateKey = builder.startDateKey <= row.dateKey ? builder.startDateKey : row.dateKey;
    builder.endDateKey = builder.endDateKey >= row.dateKey ? builder.endDateKey : row.dateKey;
  }

  const duty = row.duty.trim();
  if (duty && !builder.dutySet.has(duty)) {
    builder.dutySet.add(duty);
    builder.duties.push(duty);
  }
}

function finalizeTripAggregate(builder: TripAggregateBuilder): TeamLeadTripItem {
  return {
    tripTagId: builder.tripTagId,
    tripTagLabel: builder.tripTagLabel,
    travelType: builder.travelType,
    startDateKey: builder.startDateKey,
    endDateKey: builder.endDateKey,
    dayCount: builder.dateKeys.length,
    dateKeys: [...builder.dateKeys],
    duties: [...builder.duties],
    schedules: [...builder.schedules],
  };
}

function buildScheduleAssignmentTripWorkspace(
  schedules: GeneratedSchedule[] = getTeamLeadSchedules(),
  store: ScheduleAssignmentDataStore = getScheduleAssignmentStore(),
) {
  const visibleTripTagMap = new Map<string, ScheduleAssignmentVisibleTripTag>();
  const personTripBuilderMap = new Map<string, Map<string, TripAggregateBuilder>>();
  const timelineMap = buildTripTimelineRows(schedules, store);

  timelineMap.forEach((rows, personName) => {
    let activeTrip: ActiveTripState | null = null;
    const closedTripFlowKeys = new Set<string>();

    rows.forEach((row) => {
      const explicitTrip: ScheduleAssignmentVisibleTripTag | null =
        row.entry.tripTagId && row.entry.tripTagLabel
          ? {
              tripTagId: row.entry.tripTagId,
              tripTagLabel: row.entry.tripTagLabel,
              travelType: (row.entry.travelType || activeTrip?.travelType || "") as AssignmentTravelType,
              phase: row.entry.tripTagPhase,
              isInherited: false,
          }
        : null;
      const explicitTripFlowKey = getTripFlowKey(explicitTrip);

      const visibleTrip: ScheduleAssignmentVisibleTripTag | null = explicitTrip ?? (activeTrip
        ? {
            tripTagId: activeTrip.tripTagId,
            tripTagLabel: activeTrip.tripTagLabel,
            travelType: activeTrip.travelType,
            phase: "ongoing" as AssignmentTripTagPhase,
            isInherited: true,
          }
        : null);

      if (visibleTrip) {
        visibleTripTagMap.set(row.rowKey, visibleTrip);
      }

      if (explicitTrip?.phase === "departure") {
        if (explicitTripFlowKey) {
          closedTripFlowKeys.delete(explicitTripFlowKey);
        }
        activeTrip = {
          tripTagId: explicitTrip.tripTagId,
          tripTagLabel: explicitTrip.tripTagLabel,
          travelType: explicitTrip.travelType,
        };
      } else if (explicitTrip?.phase === "ongoing" && !activeTrip && !closedTripFlowKeys.has(explicitTripFlowKey)) {
        activeTrip = {
          tripTagId: explicitTrip.tripTagId,
          tripTagLabel: explicitTrip.tripTagLabel,
          travelType: explicitTrip.travelType,
        };
      } else if (activeTrip && explicitTrip && isSameTripFlow(activeTrip, explicitTrip)) {
        activeTrip = {
          tripTagId: explicitTrip.tripTagId || activeTrip.tripTagId,
          tripTagLabel: explicitTrip.tripTagLabel,
          travelType: explicitTrip.travelType || activeTrip.travelType,
        };
      }

      const tripForDay =
        explicitTrip?.travelType === "당일출장"
          ? explicitTrip
          : explicitTrip?.phase === "departure" || explicitTrip?.phase === "ongoing"
          ? activeTrip
          : activeTrip && visibleTrip && isSameTripFlow(activeTrip, visibleTrip)
            ? activeTrip
            : null;

      if (tripForDay && tripForDay.travelType) {
        const personTrips = personTripBuilderMap.get(personName) ?? new Map<string, TripAggregateBuilder>();
        const currentBuilder = personTrips.get(tripForDay.tripTagId) ?? {
          tripTagId: tripForDay.tripTagId,
          tripTagLabel: tripForDay.tripTagLabel,
          travelType: tripForDay.travelType,
          startDateKey: row.dateKey,
          endDateKey: row.dateKey,
          dateKeys: [],
          dateKeySet: new Set<string>(),
          duties: [],
          dutySet: new Set<string>(),
          schedules: row.entry.schedules.map((item) => item.trim()).filter(Boolean),
          scheduleSet: new Set(row.entry.schedules.map((item) => item.trim()).filter(Boolean)),
        };

        currentBuilder.tripTagLabel = tripForDay.tripTagLabel;
        currentBuilder.travelType = tripForDay.travelType;
        addTripAggregateDay(currentBuilder, row);
        personTrips.set(tripForDay.tripTagId, currentBuilder);
        personTripBuilderMap.set(personName, personTrips);
      }

      if (explicitTrip?.phase === "return" && activeTrip && isSameTripFlow(activeTrip, explicitTrip)) {
        const activeTripFlowKey = getTripFlowKey(activeTrip);
        if (activeTripFlowKey) {
          closedTripFlowKeys.add(activeTripFlowKey);
        }
        activeTrip = null;
      } else if (explicitTrip?.phase === "return" && explicitTripFlowKey) {
        closedTripFlowKeys.add(explicitTripFlowKey);
      }
    });
  });

  const tripCards = Array.from(personTripBuilderMap.entries())
    .map(([name, tripMap]) => ({
      name,
      items: Array.from(tripMap.values())
        .map((builder) => finalizeTripAggregate(builder))
        .sort((left, right) => left.startDateKey.localeCompare(right.startDateKey)),
    }))
    .sort((left, right) => left.name.localeCompare(right.name, "ko"));

  return {
    visibleTripTagMap,
    tripCards,
  };
}

export function getScheduleAssignmentVisibleTripTagMap(
  schedules?: GeneratedSchedule[],
  store?: ScheduleAssignmentDataStore,
) {
  return buildScheduleAssignmentTripWorkspace(schedules, store).visibleTripTagMap;
}

function isSameScheduleAssignmentDisplayTarget(
  input: ScheduleAssignmentDisplayNameInput,
  parsed: { dateKey: string; category: string; name: string } | null,
) {
  if (!parsed || parsed.dateKey !== input.dateKey) return false;
  return parsed.name.trim() === input.name.trim();
}

function hasScheduleAssignmentTripDisplay(
  rowKey: string,
  entry: ScheduleAssignmentEntry | null | undefined,
  visibleTripTagMap: Map<string, ScheduleAssignmentVisibleTripTag>,
) {
  const parsed = parseScheduleAssignmentRowKey(rowKey);
  return Boolean(
    visibleTripTagMap.get(rowKey) ||
      entry?.travelType ||
      entry?.tripTagId ||
      (parsed && getScheduleCategoryLabel(parsed.category) === "출장"),
  );
}

// 근무표 시트가 다음 달 초까지 이어질 때(예: 9월 시트의 10/1~10/4) 일정배정은 날짜의 실제 월에 저장되므로 둘 다 본다.
function getScheduleAssignmentEntriesForDisplay(
  input: ScheduleAssignmentDisplayNameInput,
  store: ScheduleAssignmentDataStore,
): Record<string, ScheduleAssignmentEntry> {
  const sheetEntries = store.entries[input.monthKey] ?? {};
  const dateMonthKey = getScheduleAssignmentMonthKeyForDateKey(input.dateKey);
  if (!dateMonthKey || dateMonthKey === input.monthKey) return sheetEntries;
  return { ...sheetEntries, ...(store.entries[dateMonthKey] ?? {}) };
}

function findCustomScheduleAssignmentRowKeyForDisplay(
  input: ScheduleAssignmentDisplayNameInput,
  store: ScheduleAssignmentDataStore,
) {
  const dateMonthKey = getScheduleAssignmentMonthKeyForDateKey(input.dateKey);
  const dayRows = (dateMonthKey ? store.rows[dateMonthKey]?.[input.dateKey] : null) ?? store.rows[input.monthKey]?.[input.dateKey];
  if (!dayRows) return null;

  const matched = dayRows.addedRows.find((row) => {
    if (row.name.trim() !== input.name.trim()) return false;
    return true;
  });

  return matched ? createCustomAssignmentRowKey(input.dateKey, matched.id) : null;
}

function normalizeTripTooltipSchedules(entry: ScheduleAssignmentEntry | null | undefined) {
  return (entry?.schedules ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
}

function getScheduleAssignmentTripTooltipForRow(
  rowKey: string,
  entry: ScheduleAssignmentEntry | null | undefined,
  visibleTripTagMap: Map<string, ScheduleAssignmentVisibleTripTag>,
): ScheduleAssignmentTripTooltip | null {
  if (!hasScheduleAssignmentTripDisplay(rowKey, entry, visibleTripTagMap)) return null;

  const visibleTripTag = visibleTripTagMap.get(rowKey) ?? null;
  const tripTagLabel = (visibleTripTag?.tripTagLabel || entry?.tripTagLabel || "").trim();
  const travelType = visibleTripTag?.travelType || entry?.travelType || "";
  const schedules = normalizeTripTooltipSchedules(entry);

  if (!tripTagLabel && !travelType && schedules.length === 0) return null;

  return {
    tripTagLabel: tripTagLabel || travelType || "출장",
    travelType,
    schedules,
  };
}

export function getScheduleAssignmentTripTooltip(
  input: ScheduleAssignmentDisplayNameInput,
  store: ScheduleAssignmentDataStore = getScheduleAssignmentStore(),
  visibleTripTagMap: Map<string, ScheduleAssignmentVisibleTripTag> = getScheduleAssignmentVisibleTripTagMap(),
) {
  const trimmedName = input.name.trim();
  if (!trimmedName || input.category === "휴가") return null;

  const monthEntries = getScheduleAssignmentEntriesForDisplay(input, store);
  const rowKey = createAssignmentRowKey(input.dateKey, input.category, input.index, input.name);
  const directTooltip = getScheduleAssignmentTripTooltipForRow(rowKey, monthEntries[rowKey], visibleTripTagMap);
  if (directTooltip) return directTooltip;

  const candidateRowKeys = new Set([...Object.keys(monthEntries), ...Array.from(visibleTripTagMap.keys())]);
  for (const candidateRowKey of candidateRowKeys) {
    const parsed = parseScheduleAssignmentRowKey(candidateRowKey);
    if (!isSameScheduleAssignmentDisplayTarget(input, parsed)) continue;
    const tooltip = getScheduleAssignmentTripTooltipForRow(candidateRowKey, monthEntries[candidateRowKey], visibleTripTagMap);
    if (tooltip) return tooltip;
  }

  const customRowKey = findCustomScheduleAssignmentRowKeyForDisplay(input, store);
  return customRowKey ? getScheduleAssignmentTripTooltipForRow(customRowKey, monthEntries[customRowKey], visibleTripTagMap) : null;
}

export function formatScheduleAssignmentDisplayName(
  input: ScheduleAssignmentDisplayNameInput,
  store: ScheduleAssignmentDataStore = getScheduleAssignmentStore(),
  visibleTripTagMap: Map<string, ScheduleAssignmentVisibleTripTag> = getScheduleAssignmentVisibleTripTagMap(),
) {
  const trimmedName = input.name.trim();
  if (!trimmedName || input.category === "휴가") return trimmedName;

  const rowKey = createAssignmentRowKey(input.dateKey, input.category, input.index, input.name);
  const monthEntries = getScheduleAssignmentEntriesForDisplay(input, store);
  const entry = monthEntries[rowKey] ?? null;
  const hasTripTag = hasScheduleAssignmentTripDisplay(rowKey, entry, visibleTripTagMap);

  if (!hasTripTag) {
    const candidateRowKeys = new Set([...Object.keys(monthEntries), ...Array.from(visibleTripTagMap.keys())]);

    for (const candidateRowKey of candidateRowKeys) {
      const parsed = parseScheduleAssignmentRowKey(candidateRowKey);
      if (!isSameScheduleAssignmentDisplayTarget(input, parsed)) continue;
      if (hasScheduleAssignmentTripDisplay(candidateRowKey, monthEntries[candidateRowKey], visibleTripTagMap)) {
        return `${trimmedName}(출)`;
      }
    }

    const customRowKey = findCustomScheduleAssignmentRowKeyForDisplay(input, store);
    if (customRowKey && hasScheduleAssignmentTripDisplay(customRowKey, monthEntries[customRowKey], visibleTripTagMap)) {
      return `${trimmedName}(출)`;
    }
  }

  return hasTripTag ? `${trimmedName}(출)` : trimmedName;
}

export function getTeamLeadTripCards(
  travelTypes: AssignmentTravelType[],
  evaluationYear = getTeamLeadEvaluationYear(),
) {
  const allowedTypes = new Set(travelTypes);
  const monthKeys = new Set(getTeamLeadEvaluationMonthKeys(evaluationYear));
  const schedules = getTeamLeadSchedules().filter((schedule) => monthKeys.has(schedule.monthKey));

  return buildScheduleAssignmentTripWorkspace(schedules).tripCards
    .map((card) => ({
      name: card.name,
      items: card.items.filter((item) => allowedTypes.has(item.travelType)),
    }))
    .filter((card) => card.items.length > 0);
}

export interface ScheduleAssignmentPersonStats {
  name: string;
  total: number;
  /** 평가연도 월 순서(전년 12월 → 당해 11월)대로 건수. */
  monthCounts: number[];
  dayTripCount: number;
  domesticTripCount: number;
  internationalTripCount: number;
}

export interface ScheduleAssignmentYearStats {
  evaluationYear: number;
  monthKeys: string[];
  people: ScheduleAssignmentPersonStats[];
}

// 일정 통계에서 빼는 등급: 팀장, 데스크, 파트너, 출입처. 팀원·관리자 등은 포함한다.
const SCHEDULE_ASSIGNMENT_STATS_EXCLUDED_ROLES = new Set(["team_lead", "desk", "partner", "outlet"]);

// 같은 사람이 공백·유니코드 조합 차이로 따로 집계되지 않게 이름을 맞춘다.
function normalizeScheduleAssignmentStatsName(name: string) {
  return name
    .normalize("NFC")
    .replace(/[​-‍⁠﻿]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// 일정 통계에서 뺄 이름. 이름만으로 사람을 구분하므로, 같은 이름의 계정이 여럿이면
// 승인된 계정 중 하나라도 포함 등급(팀원·관리자 등)이면 그 이름은 집계한다.
// 승인 대기·비활성 계정이나 같은 이름의 다른 등급 계정 때문에 팀원이 통째로 빠지지 않게 한다.
function getScheduleAssignmentStatsExcludedNames() {
  const activeUsers = getUsers().filter((user) => user.status === "ACTIVE");
  const includedNames = new Set(
    activeUsers
      .filter((user) => !SCHEDULE_ASSIGNMENT_STATS_EXCLUDED_ROLES.has(user.role))
      .map((user) => normalizeScheduleAssignmentStatsName(user.username))
      .filter(Boolean),
  );
  return new Set(
    activeUsers
      .filter((user) => SCHEDULE_ASSIGNMENT_STATS_EXCLUDED_ROLES.has(user.role))
      .map((user) => normalizeScheduleAssignmentStatsName(user.username))
      .filter((name) => name && !includedNames.has(name)),
  );
}

/**
 * 평가연도(전년 12월~당해 11월) 동안 사람별 일정배정 건수.
 * 저장된 일정배정 칸에 이름과 일정 내용이 있으면 일정 하나를 1건으로 센다(내용이 없으면 0건).
 * 출장은 출장 묶음(tripTag) 하나를 1건으로 센다.
 */
export function getScheduleAssignmentYearStats(
  evaluationYear = getTeamLeadEvaluationYear(),
): ScheduleAssignmentYearStats {
  const monthKeys = getTeamLeadEvaluationMonthKeys(evaluationYear);
  const monthIndex = new Map(monthKeys.map((monthKey, index) => [monthKey, index] as const));
  const allSchedules = getTeamLeadSchedules();
  const schedules = allSchedules.filter((schedule) => monthIndex.has(schedule.monthKey));
  const store = getScheduleAssignmentStore();
  const excludedNames = getScheduleAssignmentStatsExcludedNames();
  const personMap = new Map<string, ScheduleAssignmentPersonStats>();
  const getPerson = (name: string) => {
    const current = personMap.get(name);
    if (current) return current;
    const created: ScheduleAssignmentPersonStats = {
      name,
      total: 0,
      monthCounts: monthKeys.map(() => 0),
      dayTripCount: 0,
      domesticTripCount: 0,
      internationalTripCount: 0,
    };
    personMap.set(name, created);
    return created;
  };

  // 근무표 행과 맞춰 보지 않고, 저장된 일정배정 칸을 그대로 센다.
  // 칸에 사람 이름과 일정 내용이 있으면 일정 하나당 1건, 내용이 없으면 0건.
  // 같은 날짜·같은 사람·같은 일정 내용은 여러 월 묶음이나 행에 겹쳐 저장돼 있어도 1건만 센다.
  const countedItems = new Set<string>();
  Object.entries(store.entries).forEach(([bucketMonthKey, monthEntries]) => {
    const bucketRows = store.rows[bucketMonthKey] ?? {};
    Object.entries(monthEntries ?? {}).forEach(([rowKey, entry]) => {
      const scheduleTexts = (entry?.schedules ?? [])
        .map((schedule) => normalizeScheduleAssignmentStatsName(schedule ?? ""))
        .filter(Boolean);
      if (scheduleTexts.length === 0) return;

      const [dateKey, category, ...restParts] = rowKey.split("::");
      if (!dateKey || !category) return;
      const index = monthIndex.get(dateKey.slice(0, 7)) ?? -1;
      if (index < 0) return;

      const dayRows = bucketRows[dateKey];
      if (dayRows?.deletedRowKeys.includes(rowKey)) return;
      let rawName = "";
      if (category === "custom") {
        rawName = dayRows?.addedRows.find((row) => row.id === restParts.join("::"))?.name ?? "";
      } else {
        rawName = dayRows?.rowOverrides[rowKey]?.name || restParts.slice(1).join("::");
      }
      const personName = normalizeScheduleAssignmentStatsName(rawName);
      if (!personName || excludedNames.has(personName)) return;

      let count = 0;
      scheduleTexts.forEach((text) => {
        const itemKey = `${dateKey}\u0000${personName}\u0000${text}`;
        if (countedItems.has(itemKey)) return;
        countedItems.add(itemKey);
        count += 1;
      });
      if (count === 0) return;
      const person = getPerson(personName);
      person.total += count;
      person.monthCounts[index] += count;
    });
  });

  buildScheduleAssignmentTripWorkspace(schedules, store).tripCards.forEach((card) => {
    const personName = normalizeScheduleAssignmentStatsName(card.name);
    if (!personName || excludedNames.has(personName)) return;
    card.items.forEach((item) => {
      if (item.travelType !== "당일출장" && item.travelType !== "국내출장" && item.travelType !== "해외출장") return;
      const person = getPerson(personName);
      if (item.travelType === "당일출장") person.dayTripCount += 1;
      else if (item.travelType === "국내출장") person.domesticTripCount += 1;
      else person.internationalTripCount += 1;
    });
  });

  return {
    evaluationYear,
    monthKeys,
    people: Array.from(personMap.values()).sort(
      (left, right) => right.total - left.total || left.name.localeCompare(right.name, "ko"),
    ),
  };
}

export function getFinalCutCards(monthKey?: string) {
  const schedules = getTeamLeadSchedules().filter((schedule) => !monthKey || schedule.monthKey === monthKey);
  const store = getScheduleAssignmentStore();
  const finalCutStore = getFinalCutStore();
  const bigEvents = getScheduleAssignmentBigEvents(schedules);
  const hiddenNames = new Set(
    getUsers()
      .filter((user) => isTeamLeadEvaluationExcludedRole(user.role))
      .map((user) => user.username.trim())
      .filter(Boolean),
  );
  const personMap = new Map<string, FinalCutScheduleItem[]>();
  // 같은 날짜·사람·일정 내용이 이미 만든 카드 수. 여러 월 묶음/행에 겹쳐 저장된 같은 일정은 한 번만 만든다.
  const createdStableIdCountMap = new Map<string, number>();

  // 날짜별 근무표 하루(청와대 토글일 판단용). 해당 날짜의 실제 월 시트를 우선한다.
  const dayByDateKey = new Map<string, { day: DaySchedule; isOwnMonth: boolean }>();
  schedules.forEach((monthSchedule) => {
    monthSchedule.days.forEach((day) => {
      const isOwnMonth = day.month === monthSchedule.month && day.year === monthSchedule.year;
      const current = dayByDateKey.get(day.dateKey);
      if (current && (current.isOwnMonth || !isOwnMonth)) return;
      dayByDateKey.set(day.dateKey, { day, isOwnMonth });
    });
  });

  // 근무표 행 키와 맞춰 보지 않고 저장된 일정배정 칸을 그대로 읽는다.
  // 근무표가 바뀌어 행 키가 어긋나거나, 같은 날 두 번째 일정이 다른 월 시트(이월 날짜)에 저장돼도
  // 일정 하나당 정제본 카드 하나가 만들어진다.
  Object.keys(store.entries)
    .sort((left, right) => left.localeCompare(right))
    .forEach((bucketMonthKey) => {
      const monthEntries = store.entries[bucketMonthKey] ?? {};
      const bucketRows = store.rows[bucketMonthKey] ?? {};

      Object.entries(monthEntries).forEach(([rowKey, entry]) => {
        const scheduleTexts = (entry?.schedules ?? []).map((schedule) => (schedule ?? "").trim()).filter(Boolean);
        if (scheduleTexts.length === 0) return;

        const [dateKey, category, ...restParts] = rowKey.split("::");
        if (!dateKey || !category || !isScheduleAssignmentDateKey(dateKey)) return;
        if (monthKey && dateKey.slice(0, 7) !== monthKey) return;

        const dayRows = bucketRows[dateKey] ?? createDefaultScheduleAssignmentDayRows();
        if (dayRows.deletedRowKeys.includes(rowKey)) return;

        let rawName = "";
        let rawDuty = "";
        if (category === "custom") {
          const addedRow = dayRows.addedRows.find((row) => row.id === restParts.join("::"));
          if (!addedRow) return;
          rawName = addedRow.name;
          rawDuty = addedRow.duty;
        } else {
          if (category === "휴가" || category === "제크") return;
          const day = dayByDateKey.get(dateKey)?.day;
          if (day && category === BLUE_HOUSE_CATEGORY && isBlueHouseToggleDay(day)) return;
          const override = dayRows.rowOverrides[rowKey];
          rawName = override?.name || restParts.slice(1).join("::");
          rawDuty = override?.duty || getScheduleCategoryLabel(category);
          // 같은 표시(근무·이름)의 추가 행이 있으면 근무표 기본 행은 화면에서 숨겨지므로 제외한다.
          const signature = getScheduleAssignmentRowDisplaySignature({ name: rawName, duty: rawDuty });
          if (
            signature &&
            dayRows.addedRows.some((row) => getScheduleAssignmentRowDisplaySignature(row) === signature)
          ) {
            return;
          }
        }

        const personName = rawName.trim();
        if (!personName) return;
        if (hiddenNames.has(personName)) return;
        const duty = getScheduleAssignmentBigEventDuty(dateKey, personName, bigEvents) || rawDuty;
        if (!shouldIncludeFinalCutDuty(duty)) return;

        const occurrenceInEntry = new Map<string, number>();
        scheduleTexts.forEach((schedule, index) => {
          const legacyId = `${bucketMonthKey}::${rowKey}::${index}`;
          const stableIdBase = [
            "final-cut-v2",
            dateKey,
            encodeURIComponent(personName.normalize("NFC")),
            encodeURIComponent(schedule.normalize("NFC").replace(/\s+/g, " ").trim()),
          ].join("::");
          const occurrence = occurrenceInEntry.get(stableIdBase) ?? 0;
          occurrenceInEntry.set(stableIdBase, occurrence + 1);
          // 다른 칸에서 이미 같은 일정 카드를 만들었다면 중복으로 보고 건너뛴다.
          const createdCount = createdStableIdCountMap.get(stableIdBase) ?? 0;
          if (occurrence < createdCount) return;
          createdStableIdCountMap.set(stableIdBase, occurrence + 1);

          const id = `${stableIdBase}::${occurrence}`;
          const decision = Object.prototype.hasOwnProperty.call(finalCutStore, id)
            ? finalCutStore[id]
            : finalCutStore[legacyId] ?? "";
          const item: FinalCutScheduleItem = {
            id,
            legacyId,
            dateKey,
            duty,
            schedule,
            decision,
          };
          const current = personMap.get(personName) ?? [];
          current.push(item);
          personMap.set(personName, current);
        });
      });
    });

  return Array.from(personMap.entries())
    .map(([name, items]) => ({
      name,
      items: [...items].sort((left, right) => left.dateKey.localeCompare(right.dateKey) || left.schedule.localeCompare(right.schedule, "ko")),
    }))
    .sort((left, right) => left.name.localeCompare(right.name, "ko"));
}

export function getContributionCards(baseDateOrYear: Date | number = new Date()) {
  const evaluationYear = resolveTeamLeadEvaluationYear(baseDateOrYear);
  const period = getContributionPeriod(evaluationYear);
  const schedules = getTeamLeadSchedules().filter((schedule) => isMonthKeyInContributionPeriod(schedule.monthKey, period));
  const store = getScheduleAssignmentStore();
  const manualStore = getContributionManualStore(evaluationYear);
  const bigEvents = getScheduleAssignmentBigEvents(schedules);
  const hiddenNames = new Set(
    getUsers()
      .filter((user) => isTeamLeadEvaluationExcludedRole(user.role))
      .map((user) => user.username.trim())
      .filter(Boolean),
  );
  const personMap = new Map<string, ContributionScoreItem[]>();

  schedules.forEach((monthSchedule) => {
    const monthEntries = store.entries[monthSchedule.monthKey] ?? {};
    const monthRows = store.rows[monthSchedule.monthKey] ?? {};

    monthSchedule.days
      .filter((day) => day.month === monthSchedule.month)
      .forEach((day) => {
        const rows = getScheduleAssignmentRows(day, monthRows[day.dateKey] ?? createDefaultScheduleAssignmentDayRows(), bigEvents);
        rows.forEach((row) => {
          const personName = row.name.trim();
          if (!personName) return;
          if (hiddenNames.has(personName)) return;
          const entry = monthEntries[row.key];
          if (!entry) return;
          const item = buildContributionItem(monthSchedule.monthKey, day.dateKey, row.duty, entry, day);
          if (!item) return;
          const current = personMap.get(personName) ?? [];
          current.push(item);
          personMap.set(personName, current);
        });
      });
  });

  const allNames = new Set(
    [...personMap.keys(), ...Object.keys(manualStore).map((name) => name.trim()).filter(Boolean)].filter(
      (name) => !hiddenNames.has(name),
    ),
  );

  return Array.from(allNames)
    .map((name) => {
      const items = personMap.get(name) ?? [];
      const sortedItems = [...items].sort((left, right) =>
        left.dateKey.localeCompare(right.dateKey) || left.duty.localeCompare(right.duty, "ko"),
      );
      const manualItems = [...(manualStore[name] ?? [])];
      const clockInScore = roundScore(sortedItems.reduce((sum, item) => sum + item.clockInScore, 0));
      const clockOutScore = roundScore(sortedItems.reduce((sum, item) => sum + item.clockOutScore, 0));
      const coverageScore = roundScore(sortedItems.reduce((sum, item) => sum + item.coverageScore, 0));
      const autoScore = roundScore(sortedItems.reduce((sum, item) => sum + item.totalScore, 0));
      const manualScore = roundScore(manualItems.reduce((sum, item) => sum + item.score, 0));
      const totalScore = roundScore(autoScore + manualScore);
      return {
        name,
        totalScore,
        autoScore,
        manualScore,
        clockInScore,
        clockOutScore,
        coverageScore,
        itemCount: sortedItems.length,
        items: sortedItems,
        manualItems,
      } satisfies ContributionPersonCard;
    })
    .sort((left, right) => right.totalScore - left.totalScore || left.name.localeCompare(right.name, "ko"));
}

interface ReviewManagementProfileRow {
  id: string;
  email: string;
  login_id?: string | null;
  name: string;
  role: UserRole;
  approved: boolean;
  created_at: string;
  updated_at: string;
}

interface ReviewManagementSubmissionRow {
  id: string;
  author_id: string;
  type: string;
  title: string;
  link: string;
  date: string | null;
  notes: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

interface ReviewManagementAssignmentRow {
  id: string;
  submission_id: string;
  reviewer_id: string;
  assigned_by: string | null;
  assigned_at: string;
  reset_at: string | null;
  created_at: string;
}

interface ReviewManagementReviewRow {
  id: string;
  submission_id: string;
  reviewer_id: string;
  comment: string | null;
  total: number | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReviewerCandidate {
  id: string;
  name: string;
  email: string;
  role: "member" | "outlet" | "reviewer" | "desk" | "admin";
  approved: boolean;
}

export interface ReviewManagementReviewItem {
  id: string;
  reviewerId: string;
  reviewerName: string;
  total: number | null;
  comment: string;
  completedAt: string | null;
  updatedAt: string;
}

export interface ReviewManagementItem {
  submissionId: string;
  authorId: string;
  authorName: string;
  type: string;
  title: string;
  link: string;
  date: string;
  notes: string;
  status: string;
  updatedAt: string;
  assignmentId: string | null;
  reviewerId: string | null;
  reviewerName: string;
  assignedAt: string | null;
  reviews: ReviewManagementReviewItem[];
}

export interface ReviewManagementWorkspace {
  candidates: ReviewerCandidate[];
  items: ReviewManagementItem[];
}

export interface AdminProfileItem {
  id: string;
  email: string;
  loginId: string;
  name: string;
  role: UserRole;
  /** 평가순위 집계용 소속팀. 권한·근무표에는 쓰지 않는다. */
  team: MemberTeam | null;
  approved: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminWorkspace {
  profiles: AdminProfileItem[];
  /** profiles.team 컬럼을 읽을 수 있으면 true (DB SQL 적용 전이면 false) */
  teamAvailable: boolean;
  reviewManagement: ReviewManagementWorkspace;
}

export interface ReviewerRoleProfileItem {
  id: string;
  name: string;
  email: string;
  loginId: string;
  role: UserRole;
  approved: boolean;
}

export interface ReviewerRoleWorkspace {
  profiles: ReviewerRoleProfileItem[];
  grantedProfileIds: string[];
  selectedProfileIds: string[];
  activeProfileIds: string[];
}

export interface TeamLeadReferenceNoteItem {
  id: string;
  text: string;
}

export interface TeamLeadReferenceNoteCard {
  profileId: string;
  name: string;
  role: UserRole;
  items: TeamLeadReferenceNoteItem[];
}

export interface TeamLeadReferenceNotesWorkspace {
  cards: TeamLeadReferenceNoteCard[];
}

export interface TeamLeadBestReportReviewer {
  id: string;
  name: string;
  email: string;
}

export interface TeamLeadBestReportReviewerScore {
  reviewerId: string;
  reviewerName: string;
  score: number | null;
  reportCount: number;
  reportScores: number[];
}

export interface TeamLeadBestReportReviewerDetailReport {
  submissionId: string;
  reportType: string;
  reportTitle: string;
  score: number;
  comment?: string;
  completedAt: string;
  updatedAt: string;
}

export interface TeamLeadBestReportReviewerDetailRow {
  reviewerId: string;
  reviewerName: string;
  authorId: string;
  authorName: string;
  totalScore: number;
  reports: TeamLeadBestReportReviewerDetailReport[];
}

export interface TeamLeadBestReportResultsRow {
  authorId: string;
  authorName: string;
  reviewerScores: TeamLeadBestReportReviewerScore[];
  trimmedAverage: number | null;
}

export type TeamLeadBestReportQuarterNumber = 1 | 2 | 3 | 4;

export interface TeamLeadBestReportQuarterTarget {
  key: string;
  label: string;
  year: number;
  quarter: TeamLeadBestReportQuarterNumber;
}

export interface TeamLeadBestReportQuarterSnapshot extends TeamLeadBestReportQuarterTarget {
  savedAt: string;
  reviewers: TeamLeadBestReportReviewer[];
  rows: TeamLeadBestReportResultsRow[];
  reviewerDetails: TeamLeadBestReportReviewerDetailRow[];
}

export interface TeamLeadSubmissionStatusEntry {
  userId: string;
  userName: string;
  submissionCount: number;
}

export interface TeamLeadBestReportResultsWorkspace {
  reviewers: TeamLeadBestReportReviewer[];
  rows: TeamLeadBestReportResultsRow[];
  reviewerDetails: TeamLeadBestReportReviewerDetailRow[];
  savedQuarters: TeamLeadBestReportQuarterSnapshot[];
  nextQuarter: TeamLeadBestReportQuarterTarget;
  submissionStatus: TeamLeadSubmissionStatusEntry[];
}

const BEST_REPORT_2026_Q1_REVIEWER_NAMES = ["박재현", "이경", "이학진", "방극철", "정철원", "김진광", "정재우"] as const;

const BEST_REPORT_2026_Q1_SCORE_ROWS = [
  ["반일훈", ["22", "24", "20", "20", "20", "20", "17"], 20.4],
  ["김재식", ["22", "25+2", "20", "21", "22", "22", "20"], 21.4],
  ["박재현", ["25", "24", "25+1", "22", "24", "25", "20"], 24.0],
  ["구본준", ["20", "23", "20", "20", "21", "20", "20"], 20.2],
  ["장후원", ["25+1", "24", "20", "21", "23", "23", "20"], 22.2],
  ["이학진", ["24", "24", "20", "21", "21", "23", "20"], 21.8],
  ["황현우", ["23", "24", "20", "20", "21", "20", "20"], 20.8],
  ["유규열", ["21", "24", "20", "20", "21", "20", "20"], 20.4],
  ["김준택", ["23", "23", "17", "20", "20", "18", "20"], 20.2],
  ["방극철", ["23", "24", "22", "21", "20", "16", "20"], 21.2],
  ["이주원", ["22", "24", "20", "20", "20", "21", "20"], 20.6],
  ["정상원", ["22", "25", "20", "20", "20", "25", "20"], 21.4],
  ["정철원", ["24", "24", "22", "20", "22", "24", "20"], 22.4],
  ["이완근", ["23", "25", "21", "21", "21", "22", "20"], 21.6],
  ["김진광", ["23", "24", "20", "21", "21", "20", "20"], 21.0],
  ["조용희", ["20", "23", "20", "20", "20", "17", "20"], 20.0],
  ["이지수", ["17", "22", "20", "17", "20", "20", "20"], 19.4],
  ["박대권", ["21", "23", "20", "20", "20", "21", "20"], 20.4],
  ["이현일", ["17", "22", "20", "14", "20", "15", "20"], 18.4],
  ["유연경", ["22", "25", "24", "21", "21", "20", "20"], 21.6],
  ["정재우", ["20", "24", "22", "17", "20", "20", "17"], 20.6],
] as const;

function parseBestReportSeedScore(value: string) {
  return roundScore(
    value
      .split("+")
      .map((item) => Number(item.trim()))
      .filter((item) => Number.isFinite(item))
      .reduce((sum, item) => sum + item, 0),
  );
}

function buildBestReport2026Q1Snapshot(): TeamLeadBestReportQuarterSnapshot {
  const reviewers = BEST_REPORT_2026_Q1_REVIEWER_NAMES.map((name, index) => ({
    id: `2026-q1-reviewer-${index + 1}`,
    name,
    email: "",
  })) satisfies TeamLeadBestReportReviewer[];

  const rows = BEST_REPORT_2026_Q1_SCORE_ROWS.map(([authorName, scores, average]) => ({
    authorId: `2026-q1-author-${authorName}`,
    authorName,
    reviewerScores: reviewers.map((reviewer, index) => {
      const score = parseBestReportSeedScore(scores[index] ?? "");
      return {
        reviewerId: reviewer.id,
        reviewerName: reviewer.name,
        score,
        reportCount: 1,
        reportScores: [score],
      } satisfies TeamLeadBestReportReviewerScore;
    }),
    trimmedAverage: average,
  })) satisfies TeamLeadBestReportResultsRow[];

  const reviewerDetails = reviewers.flatMap((reviewer, reviewerIndex) =>
    BEST_REPORT_2026_Q1_SCORE_ROWS.map(([authorName, scores]) => {
      const score = parseBestReportSeedScore(scores[reviewerIndex] ?? "");
      return {
        reviewerId: reviewer.id,
        reviewerName: reviewer.name,
        authorId: `2026-q1-author-${authorName}`,
        authorName,
        totalScore: score,
        reports: [
          {
            submissionId: `2026-q1-${reviewer.id}-${authorName}`,
            reportType: "영상리포트",
            reportTitle: "26년 1분기 영상리포트 점수표",
            score,
            completedAt: "2026-03-31T00:00:00+09:00",
            updatedAt: "2026-03-31T00:00:00+09:00",
          },
        ],
      } satisfies TeamLeadBestReportReviewerDetailRow;
    }),
  );

  return {
    year: 2026,
    quarter: 1,
    key: "2026-Q1",
    label: "2026년 1분기",
    savedAt: "2026-03-31T00:00:00+09:00",
    reviewers,
    rows,
    reviewerDetails,
  };
}

function mergeDefaultBestReportQuarterSnapshots(snapshots: TeamLeadBestReportQuarterSnapshot[]) {
  const defaultQ1Snapshot = buildBestReport2026Q1Snapshot();
  const mergedSnapshots = snapshots.some((snapshot) => snapshot.key === defaultQ1Snapshot.key)
    ? snapshots.map((snapshot) => {
        if (snapshot.key !== defaultQ1Snapshot.key) return snapshot;

        const existingAuthorNames = new Set(snapshot.rows.map((row) => row.authorName));
        const missingRows = defaultQ1Snapshot.rows.filter((row) => !existingAuthorNames.has(row.authorName));
        if (missingRows.length === 0) return snapshot;

        const missingAuthorNames = new Set(missingRows.map((row) => row.authorName));
        return {
          ...snapshot,
          rows: [...snapshot.rows, ...missingRows],
          reviewerDetails: [
            ...snapshot.reviewerDetails,
            ...defaultQ1Snapshot.reviewerDetails.filter((row) => missingAuthorNames.has(row.authorName)),
          ],
        } satisfies TeamLeadBestReportQuarterSnapshot;
      })
    : [...snapshots, defaultQ1Snapshot];

  return mergedSnapshots.sort(
    (left, right) => left.year - right.year || left.quarter - right.quarter,
  );
}

const REVIEW_MANAGEMENT_PROFILE_COLUMNS =
  "id, email, login_id, name, role, approved, created_at, updated_at";

async function getPrivilegedPortalSession() {
  const authModule = await import("@/lib/auth/storage");
  return authModule.getSession() ?? authModule.getSessionAsync();
}

async function getPrivilegedSupabaseClient() {
  const supabaseModule = await import("@/lib/supabase/client");
  return supabaseModule.createClient();
}

function hasAdminLikeAccess(role: ReviewManagementProfileRow["role"] | null | undefined) {
  return role === "admin" || role === "team_lead";
}

function hasTeamLeadLikeAccess(role: ReviewManagementProfileRow["role"] | null | undefined) {
  return role === "team_lead";
}

function formatReviewCandidate(row: ReviewManagementProfileRow): ReviewerCandidate {
  const role = normalizeUserRole(row.role);
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: role === "reviewer" || role === "outlet" || role === "desk" || role === "admin" ? role : "member",
    approved: row.approved,
  };
}

function formatAdminProfile(row: ReviewManagementProfileRow): AdminProfileItem {
  const role = normalizeUserRole(row.role);
  return {
    id: row.id,
    email: row.email,
    loginId: row.login_id ?? "",
    name: row.name,
    role,
    team: null,
    approved: row.approved,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatReviewerRoleProfile(row: ReviewManagementProfileRow): ReviewerRoleProfileItem {
  const role = normalizeUserRole(row.role);
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    loginId: row.login_id ?? "",
    role:
      role === "reviewer" || role === "outlet" || role === "desk" || role === "admin"
        ? role
        : "member",
    approved: row.approved,
  };
}

function normalizeReviewAccessState(raw: unknown) {
  if (!raw || typeof raw !== "object") return [] as string[];
  const record = raw as { profileIds?: unknown };
  if (!Array.isArray(record.profileIds)) return [] as string[];
  return Array.from(
    new Set(
      record.profileIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0),
    ),
  ).sort();
}

function normalizeReviewerNameChips(names: unknown, fallbackNames: string[] = []) {
  const source = Array.isArray(names) ? names : fallbackNames;
  const normalized = Array.from(
    new Set(
      source
        .map((name) => (typeof name === "string" ? name.trim() : ""))
        .filter(Boolean),
    ),
  );
  return normalized.length > 0 ? normalized : fallbackNames;
}

function hasSameProfileIds(left: string[], right: string[]) {
  if (left.length !== right.length) return false;
  return left.every((id, index) => id === right[index]);
}

function normalizeReferenceNoteItems(raw: unknown) {
  if (!Array.isArray(raw)) return [] as TeamLeadReferenceNoteItem[];
  return raw
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const record = item as Partial<TeamLeadReferenceNoteItem>;
      const text = typeof record.text === "string" ? record.text.trim() : "";
      if (!text) return null;
      return {
        id: typeof record.id === "string" && record.id ? record.id : crypto.randomUUID(),
        text,
      } satisfies TeamLeadReferenceNoteItem;
    })
    .filter((item): item is TeamLeadReferenceNoteItem => Boolean(item));
}

function normalizeReferenceNotesProfileStore(raw: unknown) {
  if (!raw || typeof raw !== "object") return {} as ReferenceNotesYearStore;
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).map(([profileId, items]) => [
      profileId,
      normalizeReferenceNoteItems(items),
    ]),
  ) as ReferenceNotesYearStore;
}

function normalizeReferenceNotesState(raw: unknown) {
  if (!raw || typeof raw !== "object") return {} as ReferenceNotesStore;
  const record = raw as Record<string, unknown>;
  const hasLegacyShape = Object.values(record).some((value) => Array.isArray(value));

  if (hasLegacyShape) {
    return {
      [String(getTeamLeadEvaluationYear())]: normalizeReferenceNotesProfileStore(record),
    } satisfies ReferenceNotesStore;
  }

  return Object.fromEntries(
    Object.entries(record).map(([yearKey, yearStore]) => [yearKey, normalizeReferenceNotesProfileStore(yearStore)]),
  ) as ReferenceNotesStore;
}

async function getReviewProfileIdsState(key: string) {
  const supabase = await getPrivilegedSupabaseClient();
  const { data, error } = await supabase
    .from("team_lead_state")
    .select("state")
    .eq("key", key)
    .maybeSingle<{ state: unknown }>();

  if (error) {
    if (isSupabaseSchemaMissingError(error)) {
      console.warn(getSupabaseStorageErrorMessage(error, "team_lead_state"));
      return { exists: false, profileIds: [] as string[] };
    }
    throw new Error(error.message);
  }

  return {
    exists: Boolean(data),
    profileIds: normalizeReviewAccessState(data?.state),
  };
}

async function getGrantedReviewerProfileIds() {
  return (await getReviewProfileIdsState(TEAM_LEAD_REVIEW_ACCESS_STATE_KEY)).profileIds;
}

async function getSelectedReviewerProfileIds() {
  const selectedState = await getReviewProfileIdsState(TEAM_LEAD_REVIEWER_SELECTION_STATE_KEY);
  if (selectedState.exists) {
    return selectedState.profileIds;
  }

  return getGrantedReviewerProfileIds();
}

export async function loadTeamLeadReviewerNameChips(fallbackNames: string[]) {
  const fallback = normalizeReviewerNameChips(fallbackNames, fallbackNames);
  const session = await getPortalSession();
  if (!session?.approved) return fallback;

  const supabase = await getPortalSupabaseClient();
  const { data, error } = await supabase
    .from("team_lead_state")
    .select("state")
    .eq("key", TEAM_LEAD_REVIEWER_NAME_CHIPS_STATE_KEY)
    .maybeSingle<{ state: unknown }>();

  if (error) {
    if (isSupabaseSchemaMissingError(error)) {
      console.warn(getSupabaseStorageErrorMessage(error, "team_lead_state"));
      return fallback;
    }
    throw new Error(error.message);
  }

  const state = data?.state && typeof data.state === "object" ? data.state as { names?: unknown } : null;
  return normalizeReviewerNameChips(state?.names, fallback);
}

export async function saveTeamLeadReviewerNameChips(names: string[]) {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    return { ok: false as const, message: "평가자 이름칩 저장 권한이 없습니다." };
  }

  try {
    await persistTeamLeadState(TEAM_LEAD_REVIEWER_NAME_CHIPS_STATE_KEY, {
      names: normalizeReviewerNameChips(names),
    });
    return { ok: true as const, message: "평가자 이름칩을 저장했습니다." };
  } catch (error) {
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "평가자 이름칩 저장에 실패했습니다.",
    };
  }
}

export function isTeamLeadSubmissionAccessOpen() {
  return submissionAccessCache;
}

export async function refreshTeamLeadSubmissionAccessState() {
  try {
    const session = await getPortalSession();
    if (!session?.approved) {
      submissionAccessCache = false;
      emitTeamLeadEvent(TEAM_LEAD_SUBMISSION_ACCESS_EVENT);
      return submissionAccessCache;
    }

    const supabase = await getPortalSupabaseClient();
    const { data, error } = await supabase
      .from("team_lead_state")
      .select("state")
      .eq("key", TEAM_LEAD_SUBMISSION_ACCESS_STATE_KEY)
      .maybeSingle<{ state: unknown }>();

    if (error) {
      if (isSupabaseSchemaMissingError(error)) {
        console.warn(getSupabaseStorageErrorMessage(error, "team_lead_state"));
        submissionAccessCache = false;
        emitTeamLeadEvent(TEAM_LEAD_SUBMISSION_ACCESS_EVENT);
        return submissionAccessCache;
      }
      if (isSupabaseRequestFailureError(error)) {
        console.warn("팀장 제출 접근 상태를 불러오지 못했습니다. 기존 상태를 유지합니다.", error);
        emitTeamLeadEvent(TEAM_LEAD_SUBMISSION_ACCESS_EVENT);
        return submissionAccessCache;
      }
      throw new Error(error.message);
    }

    submissionAccessCache = normalizeSubmissionAccessState(data?.state).isOpen;
    emitTeamLeadEvent(TEAM_LEAD_SUBMISSION_ACCESS_EVENT);
    return submissionAccessCache;
  } catch (error) {
    if (isSupabaseRequestTimeoutError(error) || isSupabaseRequestFailureError(error)) {
      console.warn("팀장 제출 접근 상태를 불러오지 못했습니다. 기존 상태를 유지합니다.", error);
      emitTeamLeadEvent(TEAM_LEAD_SUBMISSION_ACCESS_EVENT);
      return submissionAccessCache;
    }
    throw error;
  }
}

async function getBestReportResultReviewerProfiles() {
  const supabase = await getPrivilegedSupabaseClient();
  const grantedProfileIds = await getGrantedReviewerProfileIds();
  const selectedProfileIds = grantedProfileIds.length > 0
    ? grantedProfileIds
    : await getSelectedReviewerProfileIds();
  if (selectedProfileIds.length === 0) return [] as ReviewManagementProfileRow[];

  const { data, error } = await supabase
    .from("profiles")
    .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS)
    .eq("approved", true)
    .in("id", selectedProfileIds)
    .order("name", { ascending: true })
    .returns<ReviewManagementProfileRow[]>();

  if (error) {
    throw new Error(error.message);
  }

  return data ?? [];
}

function getTrimmedReviewAverage(scores: number[]) {
  if (scores.length < 3) return null;
  const sorted = [...scores].sort((left, right) => left - right);
  const middleScores = sorted.slice(1, -1);
  if (middleScores.length === 0) return null;
  return roundScore(middleScores.reduce((sum, score) => sum + score, 0) / middleScores.length);
}

function isBestReportQuarterNumber(value: unknown): value is TeamLeadBestReportQuarterNumber {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

function getBestReportQuarterKey(year: number, quarter: TeamLeadBestReportQuarterNumber) {
  return `${year}-Q${quarter}`;
}

function getBestReportQuarterLabel(year: number, quarter: TeamLeadBestReportQuarterNumber) {
  return `${year}년 ${quarter}분기`;
}

function normalizeBestReportQuarterTarget(
  value: Partial<TeamLeadBestReportQuarterTarget> | null | undefined,
): TeamLeadBestReportQuarterTarget | null {
  const year = Number(value?.year);
  const quarter = Number(value?.quarter);
  if (!Number.isInteger(year) || year < 2000 || !isBestReportQuarterNumber(quarter)) {
    return null;
  }

  return {
    year,
    quarter,
    key: getBestReportQuarterKey(year, quarter),
    label: getBestReportQuarterLabel(year, quarter),
  };
}

function normalizeBestReportQuarterSnapshots(raw: unknown) {
  if (!Array.isArray(raw)) return [] as TeamLeadBestReportQuarterSnapshot[];

  return raw
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const record = item as Partial<TeamLeadBestReportQuarterSnapshot>;
      const target = normalizeBestReportQuarterTarget(record);
      if (!target) return null;

      return {
        ...target,
        savedAt: typeof record.savedAt === "string" ? record.savedAt : "",
        reviewers: Array.isArray(record.reviewers) ? record.reviewers : [],
        rows: Array.isArray(record.rows) ? record.rows : [],
        reviewerDetails: Array.isArray(record.reviewerDetails) ? record.reviewerDetails : [],
      } satisfies TeamLeadBestReportQuarterSnapshot;
    })
    .filter((item): item is TeamLeadBestReportQuarterSnapshot => Boolean(item))
    .sort((left, right) => left.year - right.year || left.quarter - right.quarter);
}

function normalizeBestReportCurrentState(raw: unknown) {
  if (!raw || typeof raw !== "object") {
    return { resetAt: "" };
  }

  const record = raw as { resetAt?: unknown };
  return {
    resetAt: typeof record.resetAt === "string" ? record.resetAt : "",
  };
}

function normalizeSubmissionAccessState(raw: unknown) {
  if (!raw || typeof raw !== "object") {
    return { isOpen: false };
  }

  const record = raw as { isOpen?: unknown };
  return {
    isOpen: Boolean(record.isOpen),
  };
}

async function getTeamLeadSubmissionAccessOpenState() {
  const supabase = await getPrivilegedSupabaseClient();
  const { data, error } = await supabase
    .from("team_lead_state")
    .select("state")
    .eq("key", TEAM_LEAD_SUBMISSION_ACCESS_STATE_KEY)
    .maybeSingle<{ state: unknown }>();

  if (error) {
    if (isSupabaseSchemaMissingError(error)) {
      console.warn(getSupabaseStorageErrorMessage(error, "team_lead_state"));
      return false;
    }
    throw new Error(error.message);
  }

  return normalizeSubmissionAccessState(data?.state).isOpen;
}

async function syncReviewerAccessWithSelectionWhenSubmissionClosed(
  selectedProfileIds: string[],
  activeProfileIds: string[],
) {
  if (selectedProfileIds.length === 0) return activeProfileIds;
  const isSubmissionOpen = await getTeamLeadSubmissionAccessOpenState();
  if (isSubmissionOpen || hasSameProfileIds(selectedProfileIds, activeProfileIds)) {
    return activeProfileIds;
  }

  await persistTeamLeadState(TEAM_LEAD_REVIEW_ACCESS_STATE_KEY, {
    profileIds: selectedProfileIds,
  });
  return selectedProfileIds;
}

function getNextBestReportQuarterTarget(
  snapshots: TeamLeadBestReportQuarterSnapshot[],
): TeamLeadBestReportQuarterTarget {
  const latest = snapshots[snapshots.length - 1];
  if (!latest) {
    const year = getTeamLeadEvaluationYear();
    return {
      year,
      quarter: 1,
      key: getBestReportQuarterKey(year, 1),
      label: getBestReportQuarterLabel(year, 1),
    };
  }

  if (latest.quarter < 4) {
    const quarter = (latest.quarter + 1) as TeamLeadBestReportQuarterNumber;
    return {
      year: latest.year,
      quarter,
      key: getBestReportQuarterKey(latest.year, quarter),
      label: getBestReportQuarterLabel(latest.year, quarter),
    };
  }

  const year = latest.year + 1;
  return {
    year,
    quarter: 1,
    key: getBestReportQuarterKey(year, 1),
    label: getBestReportQuarterLabel(year, 1),
  };
}

async function getSavedBestReportQuarterSnapshots() {
  const supabase = await getPrivilegedSupabaseClient();
  const { data, error } = await supabase
    .from("team_lead_state")
    .select("state")
    .eq("key", TEAM_LEAD_BEST_REPORT_QUARTER_STATE_KEY)
    .maybeSingle<{ state: unknown }>();

  if (error) {
    if (isSupabaseSchemaMissingError(error)) {
      console.warn(getSupabaseStorageErrorMessage(error, "team_lead_state"));
      return [] as TeamLeadBestReportQuarterSnapshot[];
    }
    throw new Error(error.message);
  }

  const state = await readProtectedTeamLeadState(TEAM_LEAD_BEST_REPORT_QUARTER_STATE_KEY, data?.state);
  return mergeDefaultBestReportQuarterSnapshots(normalizeBestReportQuarterSnapshots(state));
}

async function getBestReportCurrentResetAt() {
  const supabase = await getPrivilegedSupabaseClient();
  const { data, error } = await supabase
    .from("team_lead_state")
    .select("state")
    .eq("key", TEAM_LEAD_BEST_REPORT_CURRENT_STATE_KEY)
    .maybeSingle<{ state: unknown }>();

  if (error) {
    if (isSupabaseSchemaMissingError(error)) {
      console.warn(getSupabaseStorageErrorMessage(error, "team_lead_state"));
      return "";
    }
    throw new Error(error.message);
  }

  return normalizeBestReportCurrentState(data?.state).resetAt;
}

async function getReviewManagementWorkspaceInternal(): Promise<ReviewManagementWorkspace> {
  const supabase = await getPrivilegedSupabaseClient();
  const grantedProfileIds = await getGrantedReviewerProfileIds();
  const candidateQuery = supabase
    .from("profiles")
    .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS)
    .eq("approved", true)
    .order("name", { ascending: true });
  const { data: candidates, error: candidateError } =
    grantedProfileIds.length > 0
      ? await candidateQuery.in("id", grantedProfileIds).returns<ReviewManagementProfileRow[]>()
      : await candidateQuery.limit(0).returns<ReviewManagementProfileRow[]>();

  if (candidateError) {
    throw new Error(candidateError.message);
  }
  const visibleCandidates = (candidates ?? []).filter((candidate) => !isReadOnlyPortalRole(candidate.role));

  const currentResetAt = await getBestReportCurrentResetAt();
  const submissionQuery = supabase
    .from("submissions")
    .select("id, author_id, type, title, link, date, notes, status, created_at, updated_at")
    .order("updated_at", { ascending: false });
  const { data: submissionRows, error: submissionError } = currentResetAt
    ? await submissionQuery.gt("created_at", currentResetAt).returns<ReviewManagementSubmissionRow[]>()
    : await submissionQuery.returns<ReviewManagementSubmissionRow[]>();

  if (submissionError) {
    throw new Error(submissionError.message);
  }

  const submissionIds = (submissionRows ?? []).map((row) => row.id);

  const { data: assignmentRows, error: assignmentError } = await supabase
    .from("review_assignments")
    .select("id, submission_id, reviewer_id, assigned_by, assigned_at, reset_at, created_at")
    .is("reset_at", null)
    .order("assigned_at", { ascending: false })
    .returns<ReviewManagementAssignmentRow[]>();

  if (assignmentError) {
    throw new Error(assignmentError.message);
  }

  const reviewQuery = supabase
    .from("reviews")
    .select("id, submission_id, reviewer_id, comment, total, completed_at, created_at, updated_at")
    .order("updated_at", { ascending: false });
  const { data: reviewRows, error: reviewError } =
    submissionIds.length > 0
      ? await reviewQuery.in("submission_id", submissionIds).returns<ReviewManagementReviewRow[]>()
      : await reviewQuery.limit(0).returns<ReviewManagementReviewRow[]>();

  if (reviewError) {
    throw new Error(reviewError.message);
  }

  const profileIds = Array.from(
    new Set([
      ...(submissionRows ?? []).map((row) => row.author_id),
      ...(assignmentRows ?? []).map((row) => row.reviewer_id),
      ...(reviewRows ?? []).map((row) => row.reviewer_id),
    ]),
  );

  const profileQuery = supabase
    .from("profiles")
    .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS);
  const { data: profileRows, error: profileError } =
    profileIds.length > 0
      ? await profileQuery.in("id", profileIds).returns<ReviewManagementProfileRow[]>()
      : await profileQuery.limit(0).returns<ReviewManagementProfileRow[]>();

  if (profileError) {
    throw new Error(profileError.message);
  }

  const profileMap = new Map((profileRows ?? []).map((row) => [row.id, row] as const));
  const activeAssignmentMap = new Map(
    (assignmentRows ?? []).map((row) => [row.submission_id, row] as const),
  );
  const reviewMap = new Map<string, ReviewManagementReviewItem[]>();
  const visibleSubmissionRows = (submissionRows ?? []).filter((row) => {
    const authorRole = profileMap.get(row.author_id)?.role;
    return !isTeamLeadEvaluationExcludedRole(authorRole);
  });

  (reviewRows ?? []).forEach((row) => {
    const current = reviewMap.get(row.submission_id) ?? [];
    current.push({
      id: row.id,
      reviewerId: row.reviewer_id,
      reviewerName: profileMap.get(row.reviewer_id)?.name ?? row.reviewer_id,
      total: row.total,
      comment: row.comment ?? "",
      completedAt: row.completed_at,
      updatedAt: row.updated_at,
    });
    reviewMap.set(row.submission_id, current);
  });

  return {
    candidates: visibleCandidates.map(formatReviewCandidate),
    items: visibleSubmissionRows.map((row) => {
      const assignment = activeAssignmentMap.get(row.id);
      return {
        submissionId: row.id,
        authorId: row.author_id,
        authorName: profileMap.get(row.author_id)?.name ?? row.author_id,
        type: row.type,
        title: row.title,
        link: row.link,
        date: row.date ?? "",
        notes: row.notes ?? "",
        status: row.status,
        updatedAt: row.updated_at,
        assignmentId: assignment?.id ?? null,
        reviewerId: assignment?.reviewer_id ?? null,
        reviewerName: assignment ? (profileMap.get(assignment.reviewer_id)?.name ?? assignment.reviewer_id) : "",
        assignedAt: assignment?.assigned_at ?? null,
        reviews: reviewMap.get(row.id) ?? [],
      } satisfies ReviewManagementItem;
    }),
  };
}

export async function getTeamLeadReviewManagementWorkspace() {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    throw new Error("review assignment 관리 권한이 없습니다.");
  }

  return getReviewManagementWorkspaceInternal();
}

export async function getTeamLeadReviewerRoleWorkspace(): Promise<ReviewerRoleWorkspace> {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    throw new Error("평가자 지정 권한이 없습니다.");
  }

  const supabase = await getPrivilegedSupabaseClient();
  const { data, error } = await supabase
    .from("profiles")
    .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS)
    .eq("approved", true)
    .order("name", { ascending: true })
    .returns<ReviewManagementProfileRow[]>();

  if (error) {
    throw new Error(error.message);
  }

  const [selectedProfileIds, currentActiveProfileIds] = await Promise.all([
    getSelectedReviewerProfileIds(),
    getGrantedReviewerProfileIds(),
  ]);
  const activeProfileIds = await syncReviewerAccessWithSelectionWhenSubmissionClosed(
    selectedProfileIds,
    currentActiveProfileIds,
  );

  return {
    profiles: (data ?? [])
      .filter((profile) => {
        const role = normalizeUserRole(profile.role);
        return role === "member" || role === "outlet" || role === "reviewer" || role === "desk" || role === "admin";
      })
      .map(formatReviewerRoleProfile),
    grantedProfileIds: selectedProfileIds,
    selectedProfileIds,
    activeProfileIds,
  };
}

export async function getTeamLeadReferenceNotesWorkspace(
  evaluationYear = getTeamLeadEvaluationYear(),
): Promise<TeamLeadReferenceNotesWorkspace> {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    throw new Error("보완평가 조회 권한이 없습니다.");
  }

  const supabase = await getPrivilegedSupabaseClient();
  const [{ data: profiles, error: profileError }, { data: stateRow, error: stateError }] = await Promise.all([
    supabase
      .from("profiles")
      .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS)
      .eq("approved", true)
      .neq("role", "team_lead")
      .order("name", { ascending: true })
      .returns<ReviewManagementProfileRow[]>(),
    supabase
      .from("team_lead_state")
      .select("state")
      .eq("key", TEAM_LEAD_REFERENCE_NOTES_STATE_KEY)
      .maybeSingle<{ state: unknown }>(),
  ]);

  if (profileError) {
    throw new Error(profileError.message);
  }
  if (stateError) {
    if (isSupabaseSchemaMissingError(stateError)) {
      console.warn(getSupabaseStorageErrorMessage(stateError, "team_lead_state"));
    } else {
      throw new Error(stateError.message);
    }
  }

  const noteState = await readProtectedTeamLeadState(TEAM_LEAD_REFERENCE_NOTES_STATE_KEY, stateRow?.state);
  const noteMap = normalizeReferenceNotesState(noteState)[String(evaluationYear)] ?? {};
  const visibleProfiles = (profiles ?? []).filter((profile) => !isTeamLeadScoringExcludedRole(profile.role));

  return {
    cards: visibleProfiles.map((profile) => {
      const role = normalizeUserRole(profile.role);
      return {
        profileId: profile.id,
        name: profile.name,
        role: role === "reviewer" || role === "outlet" || role === "desk" || role === "admin" ? role : "member",
        items: [...(noteMap[profile.id] ?? [])],
      };
    }),
  };
}

export async function saveTeamLeadReferenceNotes(
  profileId: string,
  items: TeamLeadReferenceNoteItem[],
  evaluationYear = getTeamLeadEvaluationYear(),
) {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    return { ok: false as const, message: "보완평가 저장 권한이 없습니다." };
  }

  const supabase = await getPrivilegedSupabaseClient();
  const normalizedItems = normalizeReferenceNoteItems(items);
  const { data: stateRow, error: stateError } = await supabase
    .from("team_lead_state")
    .select("state")
    .eq("key", TEAM_LEAD_REFERENCE_NOTES_STATE_KEY)
    .maybeSingle<{ state: unknown }>();

  if (stateError && !isSupabaseSchemaMissingError(stateError)) {
    return { ok: false as const, message: stateError.message };
  }

  const currentRead = await readProtectedTeamLeadStateResult(TEAM_LEAD_REFERENCE_NOTES_STATE_KEY, stateRow?.state);
  if (currentRead.locked) {
    // 잠긴 상태에서 한 사람 메모만 저장하면 다른 사람 메모 전체를 지우게 되므로 거부한다.
    return {
      ok: false as const,
      message: "이 기기는 보안 열쇠가 잠겨 있어 저장할 수 없습니다. 보안 열쇠 화면에서 이 기기를 연 뒤 다시 시도해 주세요.",
    };
  }
  const nextState = normalizeReferenceNotesState(currentRead.state);
  const yearKey = String(evaluationYear);
  const nextYearState = {
    ...(nextState[yearKey] ?? {}),
  };
  if (normalizedItems.length > 0) {
    nextYearState[profileId] = normalizedItems;
  } else {
    delete nextYearState[profileId];
  }

  if (Object.keys(nextYearState).length > 0) {
    nextState[yearKey] = nextYearState;
  } else {
    delete nextState[yearKey];
  }

  try {
    await persistTeamLeadState(TEAM_LEAD_REFERENCE_NOTES_STATE_KEY, nextState);
  } catch (error) {
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "보완평가 저장에 실패했습니다.",
    };
  }

  return {
    ok: true as const,
    message: "보완평가를 저장했습니다.",
  };
}

export async function getTeamLeadBestReportResultsWorkspace(): Promise<TeamLeadBestReportResultsWorkspace> {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    throw new Error("베스트리포트 평가 결과 조회 권한이 없습니다.");
  }

  const supabase = await getPrivilegedSupabaseClient();
  const savedQuarters = await getSavedBestReportQuarterSnapshots();
  const currentResetAt = await getBestReportCurrentResetAt();
  const reviewerProfiles = await getBestReportResultReviewerProfiles();
  const reviewers = reviewerProfiles.map((profile) => ({
    id: profile.id,
    name: profile.name,
    email: profile.email,
  })) satisfies TeamLeadBestReportReviewer[];

  const { data: submissionRows, error: submissionError } = await supabase
    .from("submissions")
    .select("id, author_id, type, title, link, date, notes, status, created_at, updated_at")
    .order("updated_at", { ascending: false })
    .returns<ReviewManagementSubmissionRow[]>();

  if (submissionError) {
    throw new Error(submissionError.message);
  }

  const currentSubmissionRows = (submissionRows ?? []).filter((row) =>
    currentResetAt ? row.created_at > currentResetAt : true,
  );
  const authorIds = Array.from(new Set(currentSubmissionRows.map((row) => row.author_id)));

  const { data: authorProfiles, error: authorProfileError } =
    authorIds.length > 0
      ? await supabase
          .from("profiles")
          .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS)
          .in("id", authorIds)
          .returns<ReviewManagementProfileRow[]>()
      : await supabase
          .from("profiles")
          .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS)
          .limit(0)
          .returns<ReviewManagementProfileRow[]>();

  if (authorProfileError) {
    throw new Error(authorProfileError.message);
  }
  const excludedAuthorIds = new Set(
    (authorProfiles ?? [])
      .filter((profile) => isTeamLeadEvaluationExcludedRole(profile.role))
      .map((profile) => profile.id),
  );
  const visibleSubmissionRows = currentSubmissionRows.filter((row) => !excludedAuthorIds.has(row.author_id));
  const submissionIds = visibleSubmissionRows.map((row) => row.id);
  const visibleAuthorIds = Array.from(new Set(visibleSubmissionRows.map((row) => row.author_id)));

  const { data: allEligibleProfiles, error: allEligibleError } = await supabase
    .from("profiles")
    .select("id, name, role, approved")
    .eq("approved", true)
    .order("name", { ascending: true })
    .returns<{ id: string; name: string; role: string; approved: boolean }[]>();

  if (allEligibleError) {
    throw new Error(allEligibleError.message);
  }

  const submissionCountByAuthor = new Map<string, number>();
  for (const row of visibleSubmissionRows) {
    submissionCountByAuthor.set(row.author_id, (submissionCountByAuthor.get(row.author_id) ?? 0) + 1);
  }

  const submissionStatus: TeamLeadSubmissionStatusEntry[] = (allEligibleProfiles ?? [])
    .filter((profile) => !isTeamLeadEvaluationExcludedRole(profile.role))
    .map((profile) => ({
      userId: profile.id,
      userName: profile.name.trim(),
      submissionCount: submissionCountByAuthor.get(profile.id) ?? 0,
    }))
    .sort((a, b) => {
      if (b.submissionCount !== a.submissionCount) return b.submissionCount - a.submissionCount;
      return a.userName.localeCompare(b.userName, "ko");
    });

  const reviewQuery = supabase
    .from("reviews")
    .select("id, submission_id, reviewer_id, comment, total, completed_at, created_at, updated_at")
    .not("completed_at", "is", null)
    .order("updated_at", { ascending: false });
  const { data: reviewRows, error: reviewError } =
    submissionIds.length > 0 && reviewers.length > 0
      ? await reviewQuery
          .in("submission_id", submissionIds)
          .in("reviewer_id", reviewers.map((reviewer) => reviewer.id))
          .returns<ReviewManagementReviewRow[]>()
      : await reviewQuery.limit(0).returns<ReviewManagementReviewRow[]>();

  if (reviewError) {
    throw new Error(reviewError.message);
  }

  const authorNameMap = new Map((authorProfiles ?? []).map((profile) => [profile.id, profile.name.trim()] as const));
  const reviewerNameMap = new Map(reviewers.map((reviewer) => [reviewer.id, reviewer.name] as const));
  const submissionAuthorMap = new Map(visibleSubmissionRows.map((row) => [row.id, row.author_id] as const));
  const submissionMap = new Map(visibleSubmissionRows.map((row) => [row.id, row] as const));
  const scoreMap = new Map<string, Map<string, number[]>>();
  const reviewerDetailMap = new Map<string, TeamLeadBestReportReviewerDetailRow>();

  (reviewRows ?? []).forEach((row) => {
    if (!row.completed_at) return;
    if (currentResetAt && row.completed_at <= currentResetAt) return;
    const authorId = submissionAuthorMap.get(row.submission_id);
    const total = Number(row.total);
    if (!authorId || !Number.isFinite(total)) return;

    const reviewerScores = scoreMap.get(authorId) ?? new Map<string, number[]>();
    const currentScores = reviewerScores.get(row.reviewer_id) ?? [];
    currentScores.push(roundScore(total));
    reviewerScores.set(row.reviewer_id, currentScores);
    scoreMap.set(authorId, reviewerScores);

    const submission = submissionMap.get(row.submission_id);
    const detailKey = `${row.reviewer_id}::${authorId}`;
    const detailRow = reviewerDetailMap.get(detailKey) ?? {
      reviewerId: row.reviewer_id,
      reviewerName: reviewerNameMap.get(row.reviewer_id) ?? row.reviewer_id,
      authorId,
      authorName: authorNameMap.get(authorId) ?? authorId,
      totalScore: 0,
      reports: [],
    };

    detailRow.reports.push({
      submissionId: row.submission_id,
      reportType: submission?.type ?? "",
      reportTitle: submission?.title ?? "",
      score: roundScore(total),
      comment: row.comment ?? "",
      completedAt: row.completed_at,
      updatedAt: row.updated_at,
    });
    detailRow.totalScore = roundScore(detailRow.totalScore + roundScore(total));
    reviewerDetailMap.set(detailKey, detailRow);
  });

  const rows = visibleAuthorIds
    .map((authorId) => {
      const reviewerScoreMap = scoreMap.get(authorId) ?? new Map<string, number[]>();
      const reviewerScores = reviewers.map((reviewer) => {
        const reportScores = [...(reviewerScoreMap.get(reviewer.id) ?? [])].sort((left, right) => right - left);
        return {
          reviewerId: reviewer.id,
          reviewerName: reviewer.name,
          score: reportScores[0] ?? null,
          reportCount: reportScores.length,
          reportScores,
        } satisfies TeamLeadBestReportReviewerScore;
      });
      const validScores = reviewerScores
        .map((item) => item.score)
        .filter((score): score is number => score !== null);

      return {
        authorId,
        authorName: authorNameMap.get(authorId) ?? authorId,
        reviewerScores,
        trimmedAverage: getTrimmedReviewAverage(validScores),
      } satisfies TeamLeadBestReportResultsRow;
    })
    .sort((left, right) => left.authorName.localeCompare(right.authorName, "ko"));

  const reviewerDetails = Array.from(reviewerDetailMap.values())
    .map((row) => ({
      ...row,
      reports: [...row.reports].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
      totalScore: roundScore(row.totalScore),
    }))
    .sort((left, right) => {
      const reviewerCompare = left.reviewerName.localeCompare(right.reviewerName, "ko");
      if (reviewerCompare !== 0) return reviewerCompare;
      return left.authorName.localeCompare(right.authorName, "ko");
    });

  return {
    reviewers,
    rows,
    reviewerDetails,
    savedQuarters,
    nextQuarter: getNextBestReportQuarterTarget(savedQuarters),
    submissionStatus,
  };
}

export async function getTeamLeadBestReportScoreMap() {
  const workspace = await getTeamLeadBestReportResultsWorkspace();
  return new Map(
    workspace.rows.map((row) => [row.authorName.trim(), roundScore(row.trimmedAverage ?? 0)] as const),
  );
}

export async function saveCurrentBestReportResultsAsNextQuarter() {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    return { ok: false as const, message: "베스트리포트 분기 저장 권한이 없습니다." };
  }

  const supabase = await getPrivilegedSupabaseClient();
  const workspace = await getTeamLeadBestReportResultsWorkspace();
  const hasScoredRows = workspace.rows.some((row) => row.reviewerScores.some((score) => score.score !== null));
  if (!hasScoredRows) {
    return { ok: false as const, message: "저장할 베스트리포트 평가 결과가 없습니다." };
  }

  const nextSnapshot: TeamLeadBestReportQuarterSnapshot = {
    ...workspace.nextQuarter,
    savedAt: new Date().toISOString(),
    reviewers: workspace.reviewers,
    rows: workspace.rows,
    reviewerDetails: workspace.reviewerDetails,
  };
  const previousSnapshots = [...workspace.savedQuarters];
  const nextSnapshots = [...previousSnapshots, nextSnapshot];
  const resetAt = new Date().toISOString();
  const previousActiveProfileIds = await getGrantedReviewerProfileIds();
  const previousSelectedProfileIds = await getSelectedReviewerProfileIds();

  try {
    await persistTeamLeadState(TEAM_LEAD_BEST_REPORT_QUARTER_STATE_KEY, nextSnapshots);
  } catch (error) {
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "분기 결과 저장에 실패했습니다.",
    };
  }

  try {
    await persistTeamLeadState(TEAM_LEAD_BEST_REPORT_CURRENT_STATE_KEY, {
      resetAt,
    });
  } catch (error) {
    await persistTeamLeadState(TEAM_LEAD_BEST_REPORT_QUARTER_STATE_KEY, previousSnapshots);
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "현재 분기 초기화에 실패했습니다.",
    };
  }

  try {
    await persistTeamLeadState(TEAM_LEAD_REVIEW_ACCESS_STATE_KEY, {
      profileIds: [],
    });
    await persistTeamLeadState(TEAM_LEAD_REVIEWER_SELECTION_STATE_KEY, {
      profileIds: [],
    });
  } catch (error) {
    await persistTeamLeadState(TEAM_LEAD_BEST_REPORT_QUARTER_STATE_KEY, previousSnapshots);
    await persistTeamLeadState(TEAM_LEAD_BEST_REPORT_CURRENT_STATE_KEY, {
      resetAt: "",
    });
    await persistTeamLeadState(TEAM_LEAD_REVIEW_ACCESS_STATE_KEY, {
      profileIds: previousActiveProfileIds,
    }).catch(() => undefined);
    await persistTeamLeadState(TEAM_LEAD_REVIEWER_SELECTION_STATE_KEY, {
      profileIds: previousSelectedProfileIds,
    }).catch(() => undefined);
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "평가자 명단 초기화에 실패했습니다.",
    };
  }

  // 마감한 분기의 평가자 배정이 다음 분기까지 활성 상태로 남지 않도록 정리한다.
  // 상태 저장이 모두 끝난 뒤 마지막에 처리하며, 실패해도 분기 저장 자체는 되돌리지 않는다.
  const { error: assignmentResetError } = await supabase
    .from("review_assignments")
    .update({ reset_at: resetAt })
    .is("reset_at", null);

  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(TEAM_LEAD_BEST_REPORT_EVENT));
  }

  const baseMessage = `${workspace.nextQuarter.label} 결과를 저장하고 현재 결과를 초기화했습니다.`;

  return {
    ok: true as const,
    message: assignmentResetError
      ? `${baseMessage} 다만 평가자 배정 초기화에 실패했습니다: ${assignmentResetError.message}`
      : baseMessage,
    savedQuarter: nextSnapshot,
  };
}

export async function saveTeamLeadReviewerRoles(selectedProfileIds: string[]) {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    return { ok: false as const, message: "평가자 지정 권한이 없습니다." };
  }

  const supabase = await getPrivilegedSupabaseClient();
  const normalizedSelectedIds = Array.from(
    new Set(selectedProfileIds.map((id) => id.trim()).filter(Boolean)),
  ).sort();
  const { data: profiles, error: profileError } = await supabase
    .from("profiles")
    .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS)
    .eq("approved", true)
    .returns<ReviewManagementProfileRow[]>();

  if (profileError) {
    return { ok: false as const, message: profileError.message };
  }

  const availableIds = new Set(
    (profiles ?? [])
      .filter((profile) => {
        const role = normalizeUserRole(profile.role);
        return role === "member" || role === "outlet" || role === "reviewer" || role === "desk" || role === "admin";
      })
      .map((profile) => profile.id),
  );
  const selectedReviewerIds = normalizedSelectedIds.filter((id) => availableIds.has(id));

  try {
    await persistTeamLeadState(TEAM_LEAD_REVIEWER_SELECTION_STATE_KEY, {
      profileIds: selectedReviewerIds,
    });
    const activeProfileIds = await syncReviewerAccessWithSelectionWhenSubmissionClosed(
      selectedReviewerIds,
      await getGrantedReviewerProfileIds(),
    );

    return {
      ok: true as const,
      profileIds: selectedReviewerIds,
      activeProfileIds,
      message: hasSameProfileIds(selectedReviewerIds, activeProfileIds)
        ? "평가자 명단을 저장하고 평가 페이지를 오픈했습니다."
        : "평가자 명단을 저장했습니다. 제출 마감 때 평가 페이지가 열립니다.",
    };
  } catch (error) {
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "평가자 명단 저장에 실패했습니다.",
    };
  }
}

export async function setTeamLeadSubmissionAccessOpen(nextOpen: boolean) {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    return { ok: false as const, message: "영상평가 제출 오픈 권한이 없습니다." };
  }

  try {
    if (nextOpen) {
      await persistTeamLeadState(TEAM_LEAD_REVIEW_ACCESS_STATE_KEY, {
        profileIds: [],
      });
    }
    await persistTeamLeadState(TEAM_LEAD_SUBMISSION_ACCESS_STATE_KEY, {
      isOpen: nextOpen,
    });
    submissionAccessCache = nextOpen;
    emitTeamLeadEvent(TEAM_LEAD_SUBMISSION_ACCESS_EVENT);
  } catch (error) {
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "영상평가 제출 오픈 상태 저장에 실패했습니다.",
    };
  }

  return {
    ok: true as const,
    isOpen: nextOpen,
    message: nextOpen ? "영상평가 제출을 오픈했습니다." : "영상평가 제출을 닫았습니다.",
  };
}

export async function closeTeamLeadSubmissionAndOpenReviewAccess() {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    return { ok: false as const, message: "영상평가 제출 마감 권한이 없습니다." };
  }

  const selectedProfileIds = await getSelectedReviewerProfileIds();
  if (selectedProfileIds.length === 0) {
    return { ok: false as const, message: "평가자를 먼저 지정해 주세요." };
  }

  const previousActiveProfileIds = await getGrantedReviewerProfileIds();

  try {
    await persistTeamLeadState(TEAM_LEAD_REVIEW_ACCESS_STATE_KEY, {
      profileIds: selectedProfileIds,
    });
    await persistTeamLeadState(TEAM_LEAD_SUBMISSION_ACCESS_STATE_KEY, {
      isOpen: false,
    });
    submissionAccessCache = false;
    emitTeamLeadEvent(TEAM_LEAD_SUBMISSION_ACCESS_EVENT);
  } catch (error) {
    await persistTeamLeadState(TEAM_LEAD_REVIEW_ACCESS_STATE_KEY, {
      profileIds: previousActiveProfileIds,
    }).catch(() => undefined);
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "제출 마감 및 평가 오픈에 실패했습니다.",
    };
  }

  return {
    ok: true as const,
    isOpen: false,
    activeProfileIds: selectedProfileIds,
    message: "제출을 마감하고 지정된 평가자에게 평가 페이지를 오픈했습니다.",
  };
}

export async function closeTeamLeadReviewAccess() {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    return { ok: false as const, message: "영상평가 오픈 취소 권한이 없습니다." };
  }

  try {
    await persistTeamLeadState(TEAM_LEAD_REVIEW_ACCESS_STATE_KEY, {
      profileIds: [],
    });
  } catch (error) {
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "영상평가 오픈 취소에 실패했습니다.",
    };
  }

  return {
    ok: true as const,
    message: "영상평가 평가자 오픈을 닫았습니다.",
  };
}

export async function assignReviewerToSubmission(submissionId: string, reviewerId: string) {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    return { ok: false as const, message: "assignment 관리 권한이 없습니다." };
  }

  const grantedProfileIds = await getGrantedReviewerProfileIds();
  if (!grantedProfileIds.includes(reviewerId)) {
    return { ok: false as const, message: "평가 페이지 권한이 있는 사람만 배정할 수 있습니다." };
  }

  const supabase = await getPrivilegedSupabaseClient();
  const resetAt = new Date().toISOString();
  const { error: resetError } = await supabase
    .from("review_assignments")
    .update({ reset_at: resetAt })
    .eq("submission_id", submissionId)
    .is("reset_at", null);

  if (resetError) {
    return { ok: false as const, message: resetError.message };
  }

  const assignedAt = new Date().toISOString();
  const { error: assignError } = await supabase
    .from("review_assignments")
    .upsert(
      {
        submission_id: submissionId,
        reviewer_id: reviewerId,
        assigned_by: session.id,
        assigned_at: assignedAt,
        reset_at: null,
      },
      { onConflict: "submission_id,reviewer_id" },
    );

  if (assignError) {
    return { ok: false as const, message: assignError.message };
  }

  return { ok: true as const, message: "평가자 배정을 저장했습니다." };
}

export async function resetSubmissionAssignment(submissionId: string) {
  const session = await getPrivilegedPortalSession();
  if (!session || (session.role !== "team_lead" && session.role !== "admin")) {
    return { ok: false as const, message: "assignment 초기화 권한이 없습니다." };
  }

  const supabase = await getPrivilegedSupabaseClient();
  const { error } = await supabase
    .from("review_assignments")
    .update({ reset_at: new Date().toISOString() })
    .eq("submission_id", submissionId)
    .is("reset_at", null);

  if (error) {
    return { ok: false as const, message: error.message };
  }

  return { ok: true as const, message: "assignment를 초기화했습니다." };
}

export async function getAdminWorkspace(): Promise<AdminWorkspace> {
  const session = await getPrivilegedPortalSession();
  if (!session || !hasAdminLikeAccess(session.role)) {
    throw new Error("관리자 권한이 없습니다.");
  }

  const supabase = await getPrivilegedSupabaseClient();
  const { data: profiles, error: profileError } = await supabase
    .from("profiles")
    .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS)
    .order("created_at", { ascending: false })
    .returns<ReviewManagementProfileRow[]>();

  if (profileError) {
    throw new Error(profileError.message);
  }

  // 소속팀은 별도 조회한다. 컬럼이 아직 없으면(SQL 적용 전) 팀 없이 기존처럼 동작한다.
  const { data: teamRows, error: teamError } = await supabase
    .from("profiles")
    .select("id, team")
    .returns<Array<{ id: string; team: number | null }>>();
  const teamByProfileId = new Map(
    (teamError ? [] : teamRows ?? []).map((row) => [row.id, normalizeMemberTeam(row.team)] as const),
  );

  return {
    profiles: (profiles ?? []).map((row) => ({
      ...formatAdminProfile(row),
      team: teamByProfileId.get(row.id) ?? null,
    })),
    teamAvailable: !teamError,
    reviewManagement: await getReviewManagementWorkspaceInternal(),
  };
}

export async function updateAdminProfileAccess(
  profileId: string,
  input: {
    role: AdminProfileItem["role"];
    approved: boolean;
    /** 생략하면 소속팀은 바꾸지 않는다. */
    team?: MemberTeam | null;
  },
) {
  const session = await getPrivilegedPortalSession();
  if (!session || !hasTeamLeadLikeAccess(session.role)) {
    return { ok: false as const, message: "총괄팀장 권한이 필요합니다." };
  }

  const supabase = await getPrivilegedSupabaseClient();
  const { data, error } = await supabase
    .from("profiles")
    .update({
      role: input.role,
      approved: input.approved,
    })
    .eq("id", profileId)
    .select(REVIEW_MANAGEMENT_PROFILE_COLUMNS)
    .single<ReviewManagementProfileRow>();

  if (error || !data) {
    return { ok: false as const, message: error?.message ?? "프로필을 저장하지 못했습니다." };
  }

  // 소속팀은 role 저장과 분리해서 저장한다. 컬럼이 없어도 등급 저장은 그대로 성공한다.
  let team: MemberTeam | null = null;
  if (input.team !== undefined) {
    const { data: teamRow, error: teamError } = await supabase
      .from("profiles")
      .update({ team: input.team })
      .eq("id", profileId)
      .select("id, team")
      .single<{ id: string; team: number | null }>();

    if (teamError || !teamRow) {
      return {
        ok: false as const,
        message: `등급은 저장했지만 소속팀은 저장하지 못했습니다. ${teamError?.message ?? ""}`.trim(),
      };
    }
    team = normalizeMemberTeam(teamRow.team);
  }

  return {
    ok: true as const,
    message: "사용자 권한을 저장했습니다.",
    profile: { ...formatAdminProfile(data), team },
  };
}

/** 회원가입 승인: 승인 대기(approved = false) 계정만 승인한다. 등급은 바꾸지 않는다. */
export async function approveAdminProfile(profileId: string) {
  const session = await getPrivilegedPortalSession();
  if (!session || !hasAdminLikeAccess(session.role)) {
    return { ok: false as const, message: "관리자 권한이 없습니다." };
  }

  const supabase = await getPrivilegedSupabaseClient();
  const { data, error } = await supabase
    .from("profiles")
    .update({ approved: true })
    .eq("id", profileId)
    .eq("approved", false)
    .select("id")
    .maybeSingle<{ id: string }>();

  if (error) {
    return { ok: false as const, message: error.message };
  }
  if (!data) {
    return { ok: false as const, message: "이미 승인되었거나 찾을 수 없는 계정입니다. 새로고침해 주세요." };
  }

  try {
    const authModule = await import("@/lib/auth/storage");
    await authModule.refreshUsers();
  } catch {
    // 사용자 목록 캐시 갱신 실패는 승인 결과에 영향을 주지 않는다.
  }

  return { ok: true as const, message: "가입을 승인했습니다. 이제 로그인할 수 있습니다." };
}

export async function deleteAdminProfile(profileId: string) {
  const session = await getPrivilegedPortalSession();
  if (!session || !hasAdminLikeAccess(session.role)) {
    return { ok: false as const, message: "관리자 권한이 없습니다." };
  }

  if (session.id === profileId) {
    return { ok: false as const, message: "현재 로그인한 관리자 계정은 탈퇴 처리할 수 없습니다." };
  }

  const supabase = await getPrivilegedSupabaseClient();
  const { error } = await supabase
    .from("profiles")
    .delete()
    .eq("id", profileId);

  if (error) {
    return { ok: false as const, message: error.message };
  }

  try {
    const authModule = await import("@/lib/auth/storage");
    await authModule.refreshUsers();
  } catch {
    // Best effort.
  }

  return {
    ok: true as const,
    message: "사용자를 탈퇴 처리했습니다.",
  };
}
