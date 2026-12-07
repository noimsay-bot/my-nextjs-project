import { downloadXlsxFile } from "@/lib/team-lead/schedule-assignment-export";
import { formatMemberTeamLabel } from "@/lib/team-lead/member-teams";
import type {
  TeamLeadFinalCutSummaryRow,
  TeamLeadOverallMemberInfo,
  TeamLeadOverallRankingGroup,
  TeamLeadWeightedQuarterSummaryRow,
} from "@/lib/team-lead/scoreboard";
import { buildSimpleXlsxWorkbook, type SimpleXlsxCell, type SimpleXlsxSheet } from "@/lib/xlsx/simple-xlsx";

// 총괄팀장 종합점수(평가순위) 엑셀. 화면에 이미 계산된 값만 시트로 옮긴다(추가 조회 없음).

function round1(value: number) {
  return Math.round(value * 10) / 10;
}

function formatKind(info: TeamLeadOverallMemberInfo | undefined) {
  if (!info) return "";
  return info.kind === "outlet" ? "출입처" : "팀원";
}

function buildRankingSheet(group: TeamLeadOverallRankingGroup, evaluationLabel: string): SimpleXlsxSheet {
  const rows: SimpleXlsxCell[][] = [
    [`${evaluationLabel} 종합점수 - ${group.label}`],
    ["순위", "이름", "소속팀", "구분", "총점", "정제본", "영상평가", "팀 기여도", "장비/인적 사고", "라이브 무사고"],
    ...group.cards.map((card) => [
      card.rank,
      card.name,
      formatMemberTeamLabel(card.team),
      card.kind === "outlet" ? "출입처" : "팀원",
      round1(card.totalScore),
      round1(card.finalCutScore),
      round1(card.videoReviewScore),
      round1(card.contributionScore),
      round1(card.broadcastAccidentScore),
      round1(card.liveSafetyScore),
    ]),
  ];
  if (group.cards.length === 0) rows.push(["대상자가 없습니다."]);

  return { name: group.label, rows, columnWidths: [8, 14, 10, 10, 10, 10, 10, 11, 14, 13] };
}

function buildWeightedSheet(
  title: string,
  weightLabel: string,
  rows: TeamLeadWeightedQuarterSummaryRow[],
  getMidValue: (row: TeamLeadWeightedQuarterSummaryRow) => number,
  infoByName: Map<string, TeamLeadOverallMemberInfo>,
  evaluationLabel: string,
): SimpleXlsxSheet {
  return {
    name: title,
    rows: [
      [`${evaluationLabel} ${title}`],
      ["순위", "이름", "소속팀", "구분", "12-2월", "3-5월", "중간 합계", "6-8월", "9-11월", "합산", weightLabel],
      ...rows.map((row, index) => {
        const info = infoByName.get(row.name);
        return [
          index + 1,
          row.name,
          formatMemberTeamLabel(info?.team),
          formatKind(info),
          round1(row.quarterScores[0]?.score ?? 0),
          round1(row.quarterScores[1]?.score ?? 0),
          round1(getMidValue(row)),
          round1(row.quarterScores[2]?.score ?? 0),
          round1(row.quarterScores[3]?.score ?? 0),
          round1(row.totalScore),
          round1(row.convertedScore),
        ];
      }),
    ],
    columnWidths: [8, 14, 10, 10, 10, 10, 11, 10, 10, 10, 11],
  };
}

function buildFinalCutSheet(
  rows: TeamLeadFinalCutSummaryRow[],
  infoByName: Map<string, TeamLeadOverallMemberInfo>,
  evaluationLabel: string,
): SimpleXlsxSheet {
  const quarterHeaders = ["12-2", "3-5", "6-8", "9-11"].flatMap((label) => [
    `${label} 일정수`,
    `${label} 정제본`,
    `${label} 수행률(%)`,
  ]);

  return {
    name: "정제본",
    rows: [
      [`${evaluationLabel} 정제본 제작`],
      ["순위", "이름", "소속팀", "구분", ...quarterHeaders, "전체수행률(%)", "10%환산"],
      ...rows.map((row, index) => {
        const info = infoByName.get(row.name);
        return [
          index + 1,
          row.name,
          formatMemberTeamLabel(info?.team),
          formatKind(info),
          ...row.quarterScores.flatMap((item) => [item.itemCount, round1(item.earnedScore), round1(item.ratePercent)]),
          round1(row.overallRatePercent),
          round1(row.convertedScore),
        ];
      }),
    ],
    columnWidths: [8, 14, 10, 10, ...quarterHeaders.map(() => 11), 13, 10],
  };
}

export function downloadOverallScoreXlsx(input: {
  evaluationYear: number;
  rankingGroups: TeamLeadOverallRankingGroup[];
  memberInfoByName: Map<string, TeamLeadOverallMemberInfo>;
  videoReviewRows: TeamLeadWeightedQuarterSummaryRow[];
  contributionRows: TeamLeadWeightedQuarterSummaryRow[];
  finalCutRows: TeamLeadFinalCutSummaryRow[];
}) {
  const evaluationLabel = `${input.evaluationYear}년 평가`;
  const sheets: SimpleXlsxSheet[] = [
    ...input.rankingGroups.map((group) => buildRankingSheet(group, evaluationLabel)),
    buildWeightedSheet(
      "영상평가",
      "20%환산",
      input.videoReviewRows,
      (row) => ((row.quarterScores[0]?.score ?? 0) + (row.quarterScores[1]?.score ?? 0)) * 0.2,
      input.memberInfoByName,
      evaluationLabel,
    ),
    buildWeightedSheet(
      "팀 기여도",
      "30%환산",
      input.contributionRows,
      (row) => (row.quarterScores[0]?.score ?? 0) + (row.quarterScores[1]?.score ?? 0),
      input.memberInfoByName,
      evaluationLabel,
    ),
    buildFinalCutSheet(input.finalCutRows, input.memberInfoByName, evaluationLabel),
  ];

  downloadXlsxFile(buildSimpleXlsxWorkbook(sheets), `종합점수_평가순위_${input.evaluationYear}년.xlsx`);
}
