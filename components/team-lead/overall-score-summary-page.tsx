"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { refreshUsers } from "@/lib/auth/storage";
import { useTeamLeadEvaluationYear } from "@/components/team-lead/use-team-lead-evaluation-year";
import { getTeamLeadEvaluationMonthKeys } from "@/lib/team-lead/evaluation-year";
import { escapeTeamLeadPrintHtml, printTeamLeadDocument, TeamLeadPrintPage } from "@/lib/team-lead/print";
import { refreshScheduleState, SCHEDULE_STATE_EVENT } from "@/lib/schedule/storage";
import {
  getContributionSummaryRows,
  getFinalCutSummaryRows,
  getOverallRankingGroups,
  getOverallScoreMemberInfoMap,
  getOverallUnassignedTeamNames,
  getVideoReviewSummaryRows,
  refreshScoreboardState,
  TEAM_LEAD_SCOREBOARD_EVENT,
  TeamLeadFinalCutSummaryRow,
  TeamLeadOverallRankingGroup,
  TeamLeadOverallScoreCard,
  TeamLeadRankedOverallScoreCard,
  TeamLeadRankingGroupKey,
  TeamLeadWeightedQuarterSummaryRow,
} from "@/lib/team-lead/scoreboard";
import {
  formatMemberTeamLabel,
  getMemberTeamState,
  refreshMemberTeams,
  type MemberTeam,
} from "@/lib/team-lead/member-teams";
import { downloadOverallScoreXlsx } from "@/lib/team-lead/overall-score-export";
import {
  refreshTeamLeadAssignmentMonths,
  TEAM_LEAD_CONTRIBUTION_EVENT,
  TEAM_LEAD_FINAL_CUT_EVENT,
  TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT,
  TEAM_LEAD_STORAGE_STATUS_EVENT,
} from "@/lib/team-lead/storage";

const FOCUS_REFRESH_THROTTLE_MS = 60_000;

// 소속팀 색 구분: 1팀 하늘색, 2팀 주황색, 미지정 회색.
const TEAM_TONES = {
  1: { accent: "#38bdf8", row: "rgba(14,165,233,.07)", text: "#bae6fd", background: "rgba(14,165,233,.16)", border: "rgba(56,189,248,.45)", printText: "#0369a1", printBackground: "#e0f2fe" },
  2: { accent: "#f59e0b", row: "rgba(245,158,11,.07)", text: "#fde68a", background: "rgba(245,158,11,.16)", border: "rgba(251,191,36,.45)", printText: "#b45309", printBackground: "#fef3c7" },
  none: { accent: "#64748b", row: "transparent", text: "#cbd5e1", background: "rgba(148,163,184,.12)", border: "rgba(148,163,184,.35)", printText: "#475569", printBackground: "#f1f5f9" },
} as const;

function getTeamTone(team: MemberTeam | null) {
  return team ? TEAM_TONES[team] : TEAM_TONES.none;
}

function TeamBadge({ team }: { team: MemberTeam | null }) {
  const tone = getTeamTone(team);
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "3px 10px",
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 800,
        whiteSpace: "nowrap",
        color: tone.text,
        background: tone.background,
        border: `1px solid ${tone.border}`,
      }}
    >
      {formatMemberTeamLabel(team)}
    </span>
  );
}

function formatScore(score: number) {
  return score.toFixed(1);
}

function formatPercent(score: number) {
  return `${score.toFixed(1)}%`;
}

function averageOf(cards: TeamLeadOverallScoreCard[], selector: (card: TeamLeadOverallScoreCard) => number) {
  if (cards.length === 0) return 0;
  return cards.reduce((sum, card) => sum + selector(card), 0) / cards.length;
}

function buildOverallRankingPrintPage(group: TeamLeadOverallRankingGroup) {
  const rows = group.cards
    .map(
      (card) => `
        <tr>
          <td>${card.rank}</td>
          <td><strong>${escapeTeamLeadPrintHtml(card.name)}</strong></td>
          <td style="color:${getTeamTone(card.team).printText};background:${getTeamTone(card.team).printBackground};font-weight:700;-webkit-print-color-adjust:exact;print-color-adjust:exact">${escapeTeamLeadPrintHtml(formatMemberTeamLabel(card.team))}</td>
          <td>${formatScore(card.totalScore)}점</td>
          <td>${formatScore(card.finalCutScore)}점</td>
          <td>${formatScore(card.videoReviewScore)}점</td>
          <td>${formatScore(card.contributionScore)}점</td>
          <td>${formatScore(card.broadcastAccidentScore)}점</td>
          <td>${formatScore(card.liveSafetyScore)}점</td>
        </tr>`,
    )
    .join("");

  return {
    title: `종합점수 - ${group.label}`,
    bodyHtml: `
      <table class="team-lead-print-table">
        <thead>
          <tr>
            <th>순위</th>
            <th>이름</th>
            <th>소속팀</th>
            <th>총점</th>
            <th>정제본</th>
            <th>영상평가</th>
            <th>팀 기여도</th>
            <th>장비/인적 사고</th>
            <th>라이브 무사고</th>
          </tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="9">대상자가 없습니다.</td></tr>'}</tbody>
      </table>`,
    size: "dense",
  } satisfies TeamLeadPrintPage;
}

function buildWeightedPrintPage(
  title: string,
  rows: TeamLeadWeightedQuarterSummaryRow[],
  midLabel: string,
  getMidValue: (row: TeamLeadWeightedQuarterSummaryRow) => number,
) {
  const bodyRows = rows
    .map(
      (row, index) => `
        <tr>
          <td>${index + 1}</td>
          <td><strong>${escapeTeamLeadPrintHtml(row.name)}</strong></td>
          <td>${formatScore(row.quarterScores[0]?.score ?? 0)}</td>
          <td>${formatScore(row.quarterScores[1]?.score ?? 0)}</td>
          <td>${formatScore(getMidValue(row))}</td>
          <td>${formatScore(row.quarterScores[2]?.score ?? 0)}</td>
          <td>${formatScore(row.quarterScores[3]?.score ?? 0)}</td>
          <td>${formatScore(row.totalScore)}</td>
          <td>${formatScore(row.convertedScore)}</td>
        </tr>`,
    )
    .join("");

  return {
    title,
    bodyHtml: `
      <table class="team-lead-print-table">
        <thead>
          <tr>
            <th>순위</th>
            <th>이름</th>
            <th>12-2월</th>
            <th>3-5월</th>
            <th>${escapeTeamLeadPrintHtml(midLabel)}</th>
            <th>6-8월</th>
            <th>9-11월</th>
            <th>합산</th>
            <th>환산</th>
          </tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>`,
    size: "dense",
  } satisfies TeamLeadPrintPage;
}

function buildFinalCutPrintPage(rows: TeamLeadFinalCutSummaryRow[]) {
  const bodyRows = rows
    .map((row, index) => {
      const halfItemCount = row.quarterScores.slice(0, 2).reduce((sum, item) => sum + item.itemCount, 0);
      const halfEarnedScore = row.quarterScores.slice(0, 2).reduce((sum, item) => sum + item.earnedScore, 0);
      const halfRate = halfItemCount > 0 ? (halfEarnedScore / halfItemCount) * 100 : 0;

      return `
        <tr>
          <td>${index + 1}</td>
          <td><strong>${escapeTeamLeadPrintHtml(row.name)}</strong></td>
          <td>${row.quarterScores[0]?.itemCount ?? 0}</td>
          <td>${formatScore(row.quarterScores[0]?.earnedScore ?? 0)}</td>
          <td>${formatPercent(row.quarterScores[0]?.ratePercent ?? 0)}</td>
          <td>${row.quarterScores[1]?.itemCount ?? 0}</td>
          <td>${formatScore(row.quarterScores[1]?.earnedScore ?? 0)}</td>
          <td>${formatPercent(row.quarterScores[1]?.ratePercent ?? 0)}</td>
          <td>${formatPercent(halfRate)}</td>
          <td>${row.quarterScores[2]?.itemCount ?? 0}</td>
          <td>${formatScore(row.quarterScores[2]?.earnedScore ?? 0)}</td>
          <td>${formatPercent(row.quarterScores[2]?.ratePercent ?? 0)}</td>
          <td>${row.quarterScores[3]?.itemCount ?? 0}</td>
          <td>${formatScore(row.quarterScores[3]?.earnedScore ?? 0)}</td>
          <td>${formatPercent(row.quarterScores[3]?.ratePercent ?? 0)}</td>
          <td>${formatPercent(row.overallRatePercent)}</td>
          <td>${formatScore(row.convertedScore)}</td>
        </tr>`;
    })
    .join("");

  return {
    title: "정제본 제작",
    bodyHtml: `
      <table class="team-lead-print-table">
        <thead>
          <tr>
            <th>순위</th>
            <th>이름</th>
            <th>12-2 일정수</th>
            <th>12-2 정제본</th>
            <th>12-2 수행률</th>
            <th>3-5 일정수</th>
            <th>3-5 정제본</th>
            <th>3-5 수행률</th>
            <th>중간 합계</th>
            <th>6-8 일정수</th>
            <th>6-8 정제본</th>
            <th>6-8 수행률</th>
            <th>9-11 일정수</th>
            <th>9-11 정제본</th>
            <th>9-11 수행률</th>
            <th>전체수행률</th>
            <th>10%환산</th>
          </tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>`,
    size: "compact",
  } satisfies TeamLeadPrintPage;
}

function WeightedQuarterSummaryTable({
  title,
  groupLabel,
  weightLabel,
  midLabel,
  getMidValue,
  rows,
}: {
  title: string;
  groupLabel: string;
  weightLabel: string;
  midLabel: string;
  getMidValue: (row: TeamLeadWeightedQuarterSummaryRow) => number;
  rows: TeamLeadWeightedQuarterSummaryRow[];
}) {
  return (
    <article className="panel">
      <div className="panel-pad" style={{ display: "grid", gap: 12 }}>
        <strong style={{ fontSize: 18 }}>{title}</strong>
        <div style={{ overflowX: "auto" }}>
          <table className="table-like team-lead-summary-table" style={{ minWidth: 1120 }}>
            <thead>
              <tr>
                <th rowSpan={2} style={{ minWidth: 72 }}>순위</th>
                <th rowSpan={2} style={{ minWidth: 120 }}>이름</th>
                <th colSpan={7} style={{ textAlign: "center" }}>{groupLabel}</th>
              </tr>
              <tr>
                {["12-2월", "3-5월", midLabel, "6-8월", "9-11월", "합산", weightLabel].map((label) => (
                  <th key={`${title}-${label}`} style={{ textAlign: "center", minWidth: 110 }}>
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={`${title}-${row.name}-${index}`}>
                  <td style={{ fontWeight: 800 }}>{index + 1}</td>
                  <td style={{ fontWeight: 800 }}>{row.name}</td>
                  <td style={{ textAlign: "center", whiteSpace: "nowrap" }}>{formatScore(row.quarterScores[0]?.score ?? 0)}</td>
                  <td style={{ textAlign: "center", whiteSpace: "nowrap" }}>{formatScore(row.quarterScores[1]?.score ?? 0)}</td>
                  <td style={{ textAlign: "center", whiteSpace: "nowrap", fontWeight: 800 }}>{formatScore(getMidValue(row))}</td>
                  <td style={{ textAlign: "center", whiteSpace: "nowrap" }}>{formatScore(row.quarterScores[2]?.score ?? 0)}</td>
                  <td style={{ textAlign: "center", whiteSpace: "nowrap" }}>{formatScore(row.quarterScores[3]?.score ?? 0)}</td>
                  <td style={{ textAlign: "center", whiteSpace: "nowrap" }}>{formatScore(row.totalScore)}</td>
                  <td style={{ textAlign: "center", whiteSpace: "nowrap", fontWeight: 800 }}>
                    {formatScore(row.convertedScore)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </article>
  );
}

function FinalCutSummaryTable({ rows }: { rows: TeamLeadFinalCutSummaryRow[] }) {
  return (
    <article className="panel">
      <div className="panel-pad" style={{ display: "grid", gap: 12 }}>
        <strong style={{ fontSize: 18 }}>정제본 제작</strong>
        <div style={{ overflowX: "hidden" }}>
          <table
            className="table-like team-lead-summary-table team-lead-summary-table--compact"
            style={{ width: "100%", tableLayout: "fixed" }}
          >
            <thead>
              <tr>
                <th rowSpan={3} style={{ width: 48, textAlign: "center" }}>순위</th>
                <th rowSpan={3} style={{ width: 74, textAlign: "center" }}>이름</th>
                <th colSpan={15} style={{ textAlign: "center" }}>정제본 제작</th>
              </tr>
              <tr>
                {["12-2월", "3-5월", "6-8월", "9-11월"].map((label) => (
                  <th key={`final-cut-group-${label}`} colSpan={3} style={{ textAlign: "center" }}>
                    {label}
                  </th>
                )).slice(0, 2)}
                <th rowSpan={2} style={{ textAlign: "center", width: 78 }}>중간 합계</th>
                {["6-8월", "9-11월"].map((label) => (
                  <th key={`final-cut-group-tail-${label}`} colSpan={3} style={{ textAlign: "center" }}>
                    {label}
                  </th>
                ))}
                <th rowSpan={2} style={{ textAlign: "center", width: 72 }}>전체수행률</th>
                <th rowSpan={2} style={{ textAlign: "center", width: 60 }}>10%환산</th>
              </tr>
              <tr>
                {Array.from({ length: 4 }).map((_, groupIndex) =>
                  ["일정수", "정제본", "수행률"].map((label) => (
                    <th
                      key={`final-cut-sub-${groupIndex}-${label}`}
                      style={{ textAlign: "center" }}
                    >
                      {label}
                    </th>
                  )),
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={`final-cut-summary-${row.name}-${index}`}>
                  <td style={{ fontWeight: 800 }}>{index + 1}</td>
                  <td style={{ fontWeight: 800 }}>{row.name}</td>
                  {row.quarterScores.slice(0, 2).flatMap((item) => [
                    <td key={`${row.name}-${item.key}-count`} style={{ textAlign: "center", whiteSpace: "nowrap" }}>
                      {item.itemCount}
                    </td>,
                    <td key={`${row.name}-${item.key}-earned`} style={{ textAlign: "center", whiteSpace: "nowrap" }}>
                      {formatScore(item.earnedScore)}
                    </td>,
                    <td key={`${row.name}-${item.key}-rate`} style={{ textAlign: "center", whiteSpace: "nowrap" }}>
                      {formatPercent(item.ratePercent)}
                    </td>,
                  ])}
                  <td style={{ textAlign: "center", whiteSpace: "nowrap", fontWeight: 800 }}>
                    {formatPercent(
                      (() => {
                        const halfItemCount = row.quarterScores.slice(0, 2).reduce((sum, item) => sum + item.itemCount, 0);
                        const halfEarnedScore = row.quarterScores.slice(0, 2).reduce((sum, item) => sum + item.earnedScore, 0);
                        return halfItemCount > 0 ? (halfEarnedScore / halfItemCount) * 100 : 0;
                      })(),
                    )}
                  </td>
                  {row.quarterScores.slice(2).flatMap((item) => [
                    <td key={`${row.name}-${item.key}-count`} style={{ textAlign: "center", whiteSpace: "nowrap" }}>
                      {item.itemCount}
                    </td>,
                    <td key={`${row.name}-${item.key}-earned`} style={{ textAlign: "center", whiteSpace: "nowrap" }}>
                      {formatScore(item.earnedScore)}
                    </td>,
                    <td key={`${row.name}-${item.key}-rate`} style={{ textAlign: "center", whiteSpace: "nowrap" }}>
                      {formatPercent(item.ratePercent)}
                    </td>,
                  ])}
                  <td style={{ textAlign: "center", whiteSpace: "nowrap" }}>{formatPercent(row.overallRatePercent)}</td>
                  <td style={{ textAlign: "center", whiteSpace: "nowrap", fontWeight: 800 }}>
                    {formatScore(row.convertedScore)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </article>
  );
}

export function OverallScoreSummaryPage() {
  const evaluationYear = useTeamLeadEvaluationYear();
  const [rankingGroups, setRankingGroups] = useState<TeamLeadOverallRankingGroup[]>([]);
  const [selectedGroupKey, setSelectedGroupKey] = useState<TeamLeadRankingGroupKey>("all");
  const [teamMessage, setTeamMessage] = useState<string | null>(null);
  const [unassignedTeamNames, setUnassignedTeamNames] = useState<{ member: string[]; outlet: string[] }>({
    member: [],
    outlet: [],
  });
  const [videoReviewRows, setVideoReviewRows] = useState<TeamLeadWeightedQuarterSummaryRow[]>([]);
  const [contributionRows, setContributionRows] = useState<TeamLeadWeightedQuarterSummaryRow[]>([]);
  const [finalCutRows, setFinalCutRows] = useState<TeamLeadFinalCutSummaryRow[]>([]);
  const [message, setMessage] = useState<{ tone: "ok" | "warn" | "note"; text: string } | null>(null);
  const lastFocusRefreshAtRef = useRef(0);

  const syncFromCache = useCallback(() => {
    setRankingGroups(getOverallRankingGroups(evaluationYear));
    setTeamMessage(getMemberTeamState().message);
    setUnassignedTeamNames(getOverallUnassignedTeamNames());
    setVideoReviewRows(getVideoReviewSummaryRows(evaluationYear));
    setContributionRows(getContributionSummaryRows(evaluationYear));
    setFinalCutRows(getFinalCutSummaryRows(evaluationYear));
  }, [evaluationYear]);

  useEffect(() => {
    const refresh = async () => {
      await Promise.all([refreshUsers(), refreshScheduleState(), refreshScoreboardState(), refreshMemberTeams()]);
      await refreshTeamLeadAssignmentMonths(getTeamLeadEvaluationMonthKeys(evaluationYear));
      syncFromCache();
    };
    const onFocusRefresh = () => {
      const now = Date.now();
      if (now - lastFocusRefreshAtRef.current < FOCUS_REFRESH_THROTTLE_MS) return;
      lastFocusRefreshAtRef.current = now;
      void refresh();
    };
    const onStatus = (event: Event) => {
      const detail = (event as CustomEvent<{ ok: boolean; message: string }>).detail;
      if (!detail || detail.ok) return;
      setMessage({ tone: "warn", text: detail.message });
    };

    void refresh().finally(() => {
      lastFocusRefreshAtRef.current = Date.now();
    });
    window.addEventListener("focus", onFocusRefresh);
    window.addEventListener(SCHEDULE_STATE_EVENT, syncFromCache);
    window.addEventListener(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT, syncFromCache);
    window.addEventListener(TEAM_LEAD_CONTRIBUTION_EVENT, syncFromCache);
    window.addEventListener(TEAM_LEAD_FINAL_CUT_EVENT, syncFromCache);
    window.addEventListener(TEAM_LEAD_SCOREBOARD_EVENT, syncFromCache);
    window.addEventListener(TEAM_LEAD_STORAGE_STATUS_EVENT, onStatus);

    return () => {
      window.removeEventListener("focus", onFocusRefresh);
      window.removeEventListener(SCHEDULE_STATE_EVENT, syncFromCache);
      window.removeEventListener(TEAM_LEAD_SCHEDULE_ASSIGNMENT_EVENT, syncFromCache);
      window.removeEventListener(TEAM_LEAD_CONTRIBUTION_EVENT, syncFromCache);
      window.removeEventListener(TEAM_LEAD_FINAL_CUT_EVENT, syncFromCache);
      window.removeEventListener(TEAM_LEAD_SCOREBOARD_EVENT, syncFromCache);
      window.removeEventListener(TEAM_LEAD_STORAGE_STATUS_EVENT, onStatus);
    };
  }, [evaluationYear, syncFromCache]);

  const selectedGroup = useMemo(
    () => rankingGroups.find((group) => group.key === selectedGroupKey) ?? rankingGroups[0] ?? null,
    [rankingGroups, selectedGroupKey],
  );
  const ranking: TeamLeadRankedOverallScoreCard[] = useMemo(() => selectedGroup?.cards ?? [], [selectedGroup]);
  const cards: TeamLeadOverallScoreCard[] = ranking;
  const hasAnyRankingCards = rankingGroups.some((group) => group.cards.length > 0);
  const topCard = ranking[0] ?? null;
  const bottomCard = ranking[ranking.length - 1] ?? null;

  const averages = useMemo(
    () => ({
      total: averageOf(cards, (card) => card.totalScore),
      finalCut: averageOf(cards, (card) => card.finalCutScore),
      review: averageOf(cards, (card) => card.videoReviewScore),
      contribution: averageOf(cards, (card) => card.contributionScore),
      accident: averageOf(cards, (card) => card.broadcastAccidentScore),
      liveSafety: averageOf(cards, (card) => card.liveSafetyScore),
    }),
    [cards],
  );

  const handlePrint = () => {
    const ok = printTeamLeadDocument("종합점수", [
      ...rankingGroups.map((group) => buildOverallRankingPrintPage(group)),
      buildWeightedPrintPage("영상평가", videoReviewRows, "중간 합계", (row) => ((row.quarterScores[0]?.score ?? 0) + (row.quarterScores[1]?.score ?? 0)) * 0.2),
      buildWeightedPrintPage("팀 기여도", contributionRows, "중간 합계", (row) => (row.quarterScores[0]?.score ?? 0) + (row.quarterScores[1]?.score ?? 0)),
      buildFinalCutPrintPage(finalCutRows),
    ]);

    if (!ok) {
      setMessage({ tone: "warn", text: "인쇄 화면을 준비하지 못했습니다. 잠시 후 다시 시도해 주세요." });
    }
  };

  const handleExcelDownload = () => {
    try {
      downloadOverallScoreXlsx({
        evaluationYear,
        rankingGroups,
        memberInfoByName: getOverallScoreMemberInfoMap(),
        videoReviewRows,
        contributionRows,
        finalCutRows,
      });
    } catch {
      setMessage({ tone: "warn", text: "엑셀 파일을 만들지 못했습니다. 잠시 후 다시 시도해 주세요." });
    }
  };

  return (
    <section style={{ display: "grid", gap: 16 }}>
      <article className="panel">
        <div className="panel-pad" style={{ display: "grid", gap: 10 }}>
          <div className="chip">종합점수</div>
          <strong style={{ fontSize: 24 }}>종합점수</strong>
          <span className="muted" style={{ fontSize: 13 }}>
            {evaluationYear - 1}년 12월 ~ {evaluationYear}년 11월 기준
          </span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn" onClick={handlePrint} disabled={!hasAnyRankingCards}>
              인쇄
            </button>
            <button type="button" className="btn" onClick={handleExcelDownload} disabled={!hasAnyRankingCards}>
              엑셀
            </button>
          </div>
          <div className="status note">
            점수는 전체 인원 기준으로 한 번 계산합니다. 종합순위는 팀원·출입처 전체, 그 밖의 순위는 팀원과 출입처를 나눠 소속팀별로 매깁니다. 평균·최고·최저는 선택한 순위 기준입니다.
          </div>
          {teamMessage ? <div className="status warn">{teamMessage}</div> : null}
          {unassignedTeamNames.outlet.length > 0 || unassignedTeamNames.member.length > 0 ? (
            <div className="status warn" style={{ display: "grid", gap: 4 }}>
              <span>소속팀(1팀/2팀)이 지정되지 않은 인원이 있습니다. 종합순위에는 나오지만 1팀/2팀 순위에서는 빠집니다. 관리자 화면 등급에서 소속팀을 지정해 주세요.</span>
              {unassignedTeamNames.outlet.length > 0 ? (
                <span>출입처: {unassignedTeamNames.outlet.join(", ")}</span>
              ) : null}
              {unassignedTeamNames.member.length > 0 ? (
                <span>팀원: {unassignedTeamNames.member.join(", ")}</span>
              ) : null}
            </div>
          ) : null}
          {message ? <div className={`status ${message.tone}`}>{message.text}</div> : null}
        </div>
      </article>

      <section
        style={{
          display: "grid",
          gap: 12,
          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
        }}
      >
        {[
          { label: "전체", value: averages.total },
          { label: "정제본", value: averages.finalCut },
          { label: "영상평가", value: averages.review },
          { label: "팀 기여도", value: averages.contribution },
          { label: "사고 점수", value: averages.accident },
          { label: "LIVE", value: averages.liveSafety },
        ].map((item) => (
          <article key={item.label} className="panel">
            <div className="panel-pad" style={{ display: "grid", gap: 6 }}>
              <span className="muted" style={{ fontSize: 13 }}>{item.label}</span>
              <strong style={{ fontSize: 24 }}>{formatScore(item.value)}점</strong>
            </div>
          </article>
        ))}
      </section>

      <section
        style={{
          display: "grid",
          gap: 12,
          gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
        }}
      >
        <article className="panel">
          <div className="panel-pad" style={{ display: "grid", gap: 8 }}>
            <span className="muted">최고 점수</span>
            {topCard ? (
              <>
                <strong style={{ fontSize: 22 }}>{topCard.name}</strong>
                <strong style={{ fontSize: 28, color: "#d8fbff" }}>{formatScore(topCard.totalScore)}점</strong>
              </>
            ) : (
              <span className="muted">데이터 없음</span>
            )}
          </div>
        </article>

        <article className="panel">
          <div className="panel-pad" style={{ display: "grid", gap: 8 }}>
            <span className="muted">최저 점수</span>
            {bottomCard ? (
              <>
                <strong style={{ fontSize: 22 }}>{bottomCard.name}</strong>
                <strong style={{ fontSize: 28, color: "#ffd7d7" }}>{formatScore(bottomCard.totalScore)}점</strong>
              </>
            ) : (
              <span className="muted">데이터 없음</span>
            )}
          </div>
        </article>
      </section>

      <article className="panel">
        <div className="panel-pad" style={{ display: "grid", gap: 12 }}>
          <strong style={{ fontSize: 18 }}>{selectedGroup?.label ?? "순위"} 순위</strong>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }} role="tablist" aria-label="순위 구분">
            {rankingGroups.map((group) => (
              <button
                key={group.key}
                type="button"
                role="tab"
                aria-selected={group.key === selectedGroup?.key}
                className={group.key === selectedGroup?.key ? "btn primary" : "btn"}
                onClick={() => setSelectedGroupKey(group.key)}
              >
                {group.label} ({group.cards.length})
              </button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }} className="muted">
            <span style={{ fontSize: 13 }}>소속팀</span>
            <TeamBadge team={1} />
            <TeamBadge team={2} />
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="team-lead-summary-table" style={{ width: "100%", minWidth: 920, borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  {["순위", "이름", "소속팀", "총점", "정제본", "영상평가", "팀 기여도", "장비/인적 사고", "라이브 무사고"].map((label) => (
                    <th
                      key={label}
                      style={{
                        textAlign: "left",
                        padding: "10px 12px",
                        fontSize: 13,
                        color: "#9bb0c7",
                        borderBottom: "1px solid rgba(255,255,255,.1)",
                      }}
                    >
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ranking.length === 0 ? (
                  <tr>
                    <td colSpan={9} style={{ padding: "12px" }} className="muted">
                      대상자가 없습니다.
                    </td>
                  </tr>
                ) : null}
                {ranking.map((card, index) => (
                  <tr key={`overall-summary-${card.name}-${index}`} style={{ background: getTeamTone(card.team).row }}>
                    <td
                      style={{
                        padding: "12px",
                        borderBottom: "1px solid rgba(255,255,255,.07)",
                        borderLeft: `4px solid ${getTeamTone(card.team).accent}`,
                        fontWeight: 800,
                      }}
                    >
                      {card.rank}
                    </td>
                    <td style={{ padding: "12px", borderBottom: "1px solid rgba(255,255,255,.07)", fontWeight: 800, color: getTeamTone(card.team).text }}>
                      {card.name}
                    </td>
                    <td style={{ padding: "12px", borderBottom: "1px solid rgba(255,255,255,.07)" }}>
                      <TeamBadge team={card.team} />
                    </td>
                    <td style={{ padding: "12px", borderBottom: "1px solid rgba(255,255,255,.07)" }}>{formatScore(card.totalScore)}점</td>
                    <td style={{ padding: "12px", borderBottom: "1px solid rgba(255,255,255,.07)" }}>{formatScore(card.finalCutScore)}점</td>
                    <td style={{ padding: "12px", borderBottom: "1px solid rgba(255,255,255,.07)" }}>{formatScore(card.videoReviewScore)}점</td>
                    <td style={{ padding: "12px", borderBottom: "1px solid rgba(255,255,255,.07)" }}>{formatScore(card.contributionScore)}점</td>
                    <td style={{ padding: "12px", borderBottom: "1px solid rgba(255,255,255,.07)" }}>{formatScore(card.broadcastAccidentScore)}점</td>
                    <td style={{ padding: "12px", borderBottom: "1px solid rgba(255,255,255,.07)" }}>{formatScore(card.liveSafetyScore)}점</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </article>

      <WeightedQuarterSummaryTable
        title="영상평가"
        groupLabel="영상평가"
        weightLabel="20%환산"
        midLabel="중간 합계"
        getMidValue={(row) => ((row.quarterScores[0]?.score ?? 0) + (row.quarterScores[1]?.score ?? 0)) * 0.2}
        rows={videoReviewRows}
      />

      <WeightedQuarterSummaryTable
        title="팀 기여도"
        groupLabel="팀 기여도"
        weightLabel="30%환산"
        midLabel="중간 합계"
        getMidValue={(row) => (row.quarterScores[0]?.score ?? 0) + (row.quarterScores[1]?.score ?? 0)}
        rows={contributionRows}
      />

      <FinalCutSummaryTable rows={finalCutRows} />
    </section>
  );
}
