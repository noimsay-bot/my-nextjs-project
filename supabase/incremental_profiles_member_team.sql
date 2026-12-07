-- Purpose: 평가순위 집계용 소속팀(1팀/2팀)을 profiles.team에 저장한다.
--
-- 원칙
--   - profiles.role(member/outlet/admin/...)은 바꾸지 않는다. 1팀·2팀 모두 role = 'member' 그대로다.
--   - team은 총괄팀장 종합점수(평가순위) 집계와 관리자 페이지 표시에서만 읽는다.
--     근무표·휴가·일정배정·국회 연동·RLS 권한은 team을 보지 않는다.
--   - 소속팀 변경은 등급 변경과 같은 기준으로 총괄팀장만 할 수 있다(guard 트리거).
--
-- 초기값: 팀원·출입처·관리자·평가자 등급의 기존 계정은 모두 1팀으로 채운다. 이후 수동 조정.
--
-- 적용: Supabase SQL Editor에서 전체를 한 번에 실행. 운영 적용 전 사람 승인 필요.
-- 롤백: 파일 맨 아래 주석 참고.

begin;

-- ---------------------------------------------------------------------------
-- 1. 소속팀 컬럼
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column if not exists team smallint;

alter table public.profiles
  drop constraint if exists profiles_team_check;
alter table public.profiles
  add constraint profiles_team_check check (team is null or team in (1, 2));

comment on column public.profiles.team is
  '평가순위 집계용 소속팀(1 또는 2). 권한·근무표에는 쓰지 않는다.';

-- ---------------------------------------------------------------------------
-- 2. 기존 계정 1팀 지정 (SQL Editor 맥락이라 guard 트리거 검사 대상이 아님)
-- ---------------------------------------------------------------------------
update public.profiles
set team = 1
where team is null
  and role in ('member', 'outlet', 'admin', 'reviewer');

-- ---------------------------------------------------------------------------
-- 3. profiles 권한 컬럼 보호 트리거: 소속팀 변경도 총괄팀장만
--    (incremental_restrict_admin_privilege_escalation.sql 정의에 team 검사만 추가)
-- ---------------------------------------------------------------------------
create or replace function public.guard_profile_privileged_changes()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  actor_id uuid := auth.uid();
  actor_role public.app_role;
begin
  -- 서버(service_role)·SQL Editor·가입 트리거처럼 로그인 사용자 맥락이 없는 경우는 통과.
  if actor_id is null then
    return coalesce(new, old);
  end if;

  select role
  into actor_role
  from public.profiles
  where id = actor_id
    and approved = true;

  -- 총괄팀장은 기존과 동일하게 모든 변경 허용.
  if actor_role = 'team_lead' then
    return coalesce(new, old);
  end if;

  if tg_op = 'DELETE' then
    if old.role in ('team_lead', 'admin') then
      raise exception '총괄팀장·관리자 계정은 총괄팀장만 삭제할 수 있습니다.'
        using errcode = '42501';
    end if;
    return old;
  end if;

  if new.id is distinct from old.id then
    raise exception '프로필 ID는 변경할 수 없습니다.'
      using errcode = '42501';
  end if;

  if new.role is distinct from old.role then
    raise exception '권한 등급은 총괄팀장만 변경할 수 있습니다.'
      using errcode = '42501';
  end if;

  if new.team is distinct from old.team then
    raise exception '소속팀은 총괄팀장만 변경할 수 있습니다.'
      using errcode = '42501';
  end if;

  if old.id <> actor_id then
    if old.role in ('team_lead', 'admin') then
      raise exception '총괄팀장·관리자 계정 정보는 총괄팀장만 변경할 수 있습니다.'
        using errcode = '42501';
    end if;

    if new.email is distinct from old.email
      or new.login_id is distinct from old.login_id then
      raise exception '다른 사용자의 이메일·아이디는 총괄팀장만 변경할 수 있습니다.'
        using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

revoke execute on function public.guard_profile_privileged_changes() from public, anon, authenticated;

drop trigger if exists guard_profile_privileged_changes on public.profiles;
create trigger guard_profile_privileged_changes
before update or delete on public.profiles
for each row
execute function public.guard_profile_privileged_changes();

commit;

-- 적용 후 확인(읽기 전용):
--   select role, team, count(*) from public.profiles group by role, team order by role, team;
--
-- 롤백(필요할 때만):
--   incremental_restrict_admin_privilege_escalation.sql의 1번 트리거 함수를 다시 실행한 뒤
--   alter table public.profiles drop constraint if exists profiles_team_check;
--   alter table public.profiles drop column if exists team;
