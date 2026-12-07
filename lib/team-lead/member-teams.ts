import { getPortalSession, getPortalSupabaseClient } from "@/lib/supabase/portal";

// 평가순위 집계 전용 소속팀(1팀/2팀).
// profiles.team은 근무표·권한 로직에서 쓰지 않는다. 로그인 세션·사용자 목록 조회(PROFILE_COLUMNS)에도
// 넣지 않아서, DB에 컬럼이 아직 없어도 로그인과 근무표는 그대로 동작한다.

export type MemberTeam = 1 | 2;

export const MEMBER_TEAMS: readonly MemberTeam[] = [1, 2];

export interface MemberTeamState {
  teamByProfileId: Map<string, MemberTeam>;
  /** profiles.team 컬럼이 아직 없거나 조회에 실패했으면 false */
  available: boolean;
  message: string | null;
}

const UNAVAILABLE_MESSAGE =
  "소속팀(1팀/2팀) 정보를 불러오지 못했습니다. DB에 incremental_profiles_member_team.sql 적용이 필요할 수 있습니다.";

let cachedState: MemberTeamState = { teamByProfileId: new Map(), available: false, message: null };
let refreshPromise: Promise<MemberTeamState> | null = null;

export function normalizeMemberTeam(value: unknown): MemberTeam | null {
  const numeric = typeof value === "string" ? Number(value) : value;
  return numeric === 1 || numeric === 2 ? numeric : null;
}

export function formatMemberTeamLabel(team: MemberTeam | null | undefined) {
  return team ? `${team}팀` : "미지정";
}

export function isMemberTeamColumnMissingError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown };
  const message = typeof record.message === "string" ? record.message.toLowerCase() : "";
  return record.code === "42703" || (message.includes("team") && message.includes("does not exist"));
}

export function getMemberTeamState() {
  return cachedState;
}

export async function refreshMemberTeams(): Promise<MemberTeamState> {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    try {
      const session = await getPortalSession();
      if (!session?.approved) {
        cachedState = { teamByProfileId: new Map(), available: false, message: null };
        return cachedState;
      }

      const supabase = await getPortalSupabaseClient();
      const { data, error } = await supabase
        .from("profiles")
        .select("id, team")
        .eq("approved", true)
        .returns<Array<{ id: string; team: number | null }>>();

      if (error || !data) {
        cachedState = { teamByProfileId: new Map(), available: false, message: UNAVAILABLE_MESSAGE };
        return cachedState;
      }

      const teamByProfileId = new Map<string, MemberTeam>();
      data.forEach((row) => {
        const team = normalizeMemberTeam(row.team);
        if (team) teamByProfileId.set(row.id, team);
      });
      cachedState = { teamByProfileId, available: true, message: null };
      return cachedState;
    } catch {
      cachedState = { teamByProfileId: new Map(), available: false, message: UNAVAILABLE_MESSAGE };
      return cachedState;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}
