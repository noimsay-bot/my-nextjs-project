create type public.app_role as enum ('member', 'outlet', 'reviewer', 'observer', 'partner', 'desk', 'team_lead', 'admin');

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  login_id text,
  name text not null,
  role public.app_role not null default 'member',
  approved boolean not null default false,
  -- 평가순위 집계용 소속팀(1/2). 권한·근무표에는 쓰지 않는다. (incremental_profiles_member_team.sql)
  team smallint check (team is null or team in (1, 2)),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create unique index if not exists profiles_email_lower_idx on public.profiles (lower(email));
create unique index if not exists profiles_login_id_lower_idx on public.profiles (lower(login_id))
where login_id is not null;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = timezone('utc', now());
  return new;
end;
$$;

create trigger set_profiles_updated_at
before update on public.profiles
for each row
execute function public.set_updated_at();

-- 총괄팀장 · DESK · admin 권한은 2단계 인증(aal2)을 마친 로그인에서만 쓴다.
-- (incremental_privileged_roles_require_mfa.sql)
create or replace function public.current_session_mfa_ok()
returns boolean
language sql
stable
set search_path = public
as $$
  select coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2';
$$;

revoke all on function public.current_session_mfa_ok() from public, anon;
grant execute on function public.current_session_mfa_ok() to authenticated, service_role;

create or replace function public.current_profile_role()
returns public.app_role
language sql
stable
security definer
set search_path = public
as $$
  select case
    when role in ('team_lead', 'desk', 'admin') and not public.current_session_mfa_ok()
      then 'member'::public.app_role
    else role
  end
  from public.profiles
  where id = auth.uid();
$$;

create or replace function public.current_profile_approved()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(approved, false)
  from public.profiles
  where id = auth.uid();
$$;

create or replace function public.find_email_by_login_id(input_login_id text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select email
  from public.profiles
  where lower(login_id) = lower(trim(input_login_id))
  limit 1;
$$;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and role in ('admin', 'team_lead')
      and approved = true
  )
  and public.current_session_mfa_ok();
$$;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  next_name text;
  next_login_id text;
begin
  next_name := coalesce(
    nullif(trim(coalesce(new.raw_user_meta_data ->> 'name', '')), ''),
    split_part(new.email, '@', 1)
  );
  next_login_id := nullif(lower(trim(coalesce(new.raw_user_meta_data ->> 'login_id', ''))), '');

  insert into public.profiles (
    id,
    email,
    login_id,
    name,
    role,
    approved
  )
  values (
    new.id,
    new.email,
    next_login_id,
    next_name,
    'member'::public.app_role,
    -- 새 가입자는 관리자가 승인해야 쓸 수 있다.
    false
  )
  on conflict (id) do update
  set
    email = excluded.email,
    login_id = coalesce(excluded.login_id, public.profiles.login_id),
    name = coalesce(excluded.name, public.profiles.name),
    -- User-controlled metadata must never grant or change an existing role or approval.
    updated_at = timezone('utc', now());

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;

create trigger on_auth_user_created
after insert on auth.users
for each row
execute function public.handle_new_user();

-- admin 등 총괄팀장이 아닌 로그인 사용자가 권한 등급, 총괄팀장·관리자 계정,
-- 다른 사람의 이메일·아이디를 바꾸지 못하게 막는다. (incremental_restrict_admin_privilege_escalation.sql)
-- service_role·SQL Editor처럼 auth.uid()가 없는 맥락은 검사하지 않는다.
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
  if actor_id is null then
    return coalesce(new, old);
  end if;

  select role
  into actor_role
  from public.profiles
  where id = actor_id
    and approved = true;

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

-- Bootstrap administrators by verified auth.users.id through a trusted operator.
-- Never infer privileges from a self-selected login_id or other user metadata.

alter table public.profiles enable row level security;

create policy "profiles_select_own"
on public.profiles
for select
to authenticated
using (auth.uid() = id);

create policy "profiles_select_approved_directory"
on public.profiles
for select
to authenticated
using (approved = true);

create policy "profiles_insert_own"
on public.profiles
for insert
to authenticated
with check (
  auth.uid() = id
  and role = 'member'
  and approved = false
);

create policy "profiles_update_own_basic_fields"
on public.profiles
for update
to authenticated
using (auth.uid() = id)
with check (
  auth.uid() = id
  and role = public.current_profile_role()
  and approved = public.current_profile_approved()
);

create policy "profiles_admin_select_all"
on public.profiles
for select
to authenticated
using (public.is_admin());

create policy "profiles_admin_update_all"
on public.profiles
for update
to authenticated
using (public.is_admin())
with check (public.is_admin());

drop policy if exists "profiles_admin_delete_all" on public.profiles;
create policy "profiles_admin_delete_all"
on public.profiles
for delete
to authenticated
using (public.is_admin());

create table if not exists public.submissions (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null references public.profiles (id) on delete cascade,
  type text not null,
  title text not null default '',
  link text not null default '',
  date date,
  notes text,
  status text not null default 'submitted',
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists submissions_author_id_idx on public.submissions (author_id);
create index if not exists submissions_updated_at_idx on public.submissions (updated_at desc);

drop trigger if exists set_submissions_updated_at on public.submissions;

create trigger set_submissions_updated_at
before update on public.submissions
for each row
execute function public.set_updated_at();

alter table public.submissions enable row level security;

drop policy if exists "submissions_select_own" on public.submissions;
create policy "submissions_select_own"
on public.submissions
for select
to authenticated
using (author_id = auth.uid());

drop policy if exists "submissions_insert_own" on public.submissions;
create policy "submissions_insert_own"
on public.submissions
for insert
to authenticated
with check (
  author_id = auth.uid()
  and public.current_profile_role() <> 'observer'
);

drop policy if exists "submissions_update_own" on public.submissions;
create policy "submissions_update_own"
on public.submissions
for update
to authenticated
using (
  author_id = auth.uid()
  and public.current_profile_role() <> 'observer'
)
with check (
  author_id = auth.uid()
  and public.current_profile_role() <> 'observer'
);

drop policy if exists "submissions_delete_own" on public.submissions;
create policy "submissions_delete_own"
on public.submissions
for delete
to authenticated
using (
  author_id = auth.uid()
  and public.current_profile_role() <> 'observer'
);

drop policy if exists "submissions_select_reviewers_and_leads" on public.submissions;
create policy "submissions_select_reviewers_and_leads"
on public.submissions
for select
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'desk')
  and public.current_profile_approved() = true
);

create table if not exists public.review_assignments (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null references public.submissions (id) on delete cascade,
  reviewer_id uuid not null references public.profiles (id) on delete cascade,
  assigned_by uuid references public.profiles (id) on delete set null,
  assigned_at timestamptz not null default timezone('utc', now()),
  reset_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  unique (submission_id, reviewer_id)
);

create index if not exists review_assignments_submission_id_idx on public.review_assignments (submission_id);
create index if not exists review_assignments_reviewer_id_idx on public.review_assignments (reviewer_id);
create index if not exists review_assignments_active_reviewer_idx on public.review_assignments (reviewer_id, assigned_at desc)
where reset_at is null;
create unique index if not exists review_assignments_one_active_submission_idx on public.review_assignments (submission_id)
where reset_at is null;

drop policy if exists "submissions_select_assigned_reviewer" on public.submissions;
create policy "submissions_select_assigned_reviewer"
on public.submissions
for select
to authenticated
using (
  public.current_profile_role() = 'reviewer'
  and public.current_profile_approved() = true
  and exists (
    select 1
    from public.review_assignments
    where public.review_assignments.submission_id = public.submissions.id
      and public.review_assignments.reviewer_id = auth.uid()
      and public.review_assignments.reset_at is null
  )
);

create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null references public.submissions (id) on delete cascade,
  reviewer_id uuid not null references public.profiles (id) on delete cascade,
  scores jsonb not null default '{}'::jsonb,
  comment text,
  total numeric,
  completed_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  unique (submission_id, reviewer_id)
);

create index if not exists reviews_submission_id_idx on public.reviews (submission_id);
create index if not exists reviews_reviewer_id_idx on public.reviews (reviewer_id);
create index if not exists reviews_completed_at_idx on public.reviews (completed_at desc);

drop trigger if exists set_reviews_updated_at on public.reviews;

create trigger set_reviews_updated_at
before update on public.reviews
for each row
execute function public.set_updated_at();

alter table public.review_assignments enable row level security;
alter table public.reviews enable row level security;

drop policy if exists "review_assignments_select_own" on public.review_assignments;
create policy "review_assignments_select_own"
on public.review_assignments
for select
to authenticated
using (reviewer_id = auth.uid());

drop policy if exists "review_assignments_select_leads" on public.review_assignments;
create policy "review_assignments_select_leads"
on public.review_assignments
for select
to authenticated
using (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
);

drop policy if exists "review_assignments_insert_leads" on public.review_assignments;
create policy "review_assignments_insert_leads"
on public.review_assignments
for insert
to authenticated
with check (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
);

drop policy if exists "review_assignments_update_leads" on public.review_assignments;
create policy "review_assignments_update_leads"
on public.review_assignments
for update
to authenticated
using (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
);

drop policy if exists "review_assignments_delete_leads" on public.review_assignments;
create policy "review_assignments_delete_leads"
on public.review_assignments
for delete
to authenticated
using (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
);

drop policy if exists "reviews_select_own" on public.reviews;
create policy "reviews_select_own"
on public.reviews
for select
to authenticated
using (reviewer_id = auth.uid());

drop policy if exists "reviews_select_privileged" on public.reviews;
create policy "reviews_select_privileged"
on public.reviews
for select
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'desk')
  and public.current_profile_approved() = true
);

drop policy if exists "reviews_insert_assigned_reviewer" on public.reviews;
create policy "reviews_insert_assigned_reviewer"
on public.reviews
for insert
to authenticated
with check (
  reviewer_id = auth.uid()
  and public.current_profile_role() = 'reviewer'
  and public.current_profile_approved() = true
  and exists (
    select 1
    from public.review_assignments
    where public.review_assignments.submission_id = public.reviews.submission_id
      and public.review_assignments.reviewer_id = auth.uid()
      and public.review_assignments.reset_at is null
  )
);

drop policy if exists "reviews_update_assigned_reviewer" on public.reviews;
create policy "reviews_update_assigned_reviewer"
on public.reviews
for update
to authenticated
using (
  reviewer_id = auth.uid()
  and public.current_profile_role() = 'reviewer'
  and public.current_profile_approved() = true
  and exists (
    select 1
    from public.review_assignments
    where public.review_assignments.submission_id = public.reviews.submission_id
      and public.review_assignments.reviewer_id = auth.uid()
      and public.review_assignments.reset_at is null
  )
)
with check (
  reviewer_id = auth.uid()
  and public.current_profile_role() = 'reviewer'
  and public.current_profile_approved() = true
  and exists (
    select 1
    from public.review_assignments
    where public.review_assignments.submission_id = public.reviews.submission_id
      and public.review_assignments.reviewer_id = auth.uid()
      and public.review_assignments.reset_at is null
  )
);

drop policy if exists "reviews_delete_assigned_reviewer" on public.reviews;
create policy "reviews_delete_assigned_reviewer"
on public.reviews
for delete
to authenticated
using (
  reviewer_id = auth.uid()
  and public.current_profile_role() = 'reviewer'
  and public.current_profile_approved() = true
  and exists (
    select 1
    from public.review_assignments
    where public.review_assignments.submission_id = public.reviews.submission_id
      and public.review_assignments.reviewer_id = auth.uid()
      and public.review_assignments.reset_at is null
  )
);

create table if not exists public.schedule_settings (
  key text primary key,
  state jsonb not null default '{}'::jsonb,
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default timezone('utc', now())
);

drop trigger if exists set_schedule_settings_updated_at on public.schedule_settings;

create trigger set_schedule_settings_updated_at
before update on public.schedule_settings
for each row
execute function public.set_updated_at();

alter table public.schedule_settings enable row level security;

drop policy if exists "schedule_settings_select_approved" on public.schedule_settings;
create policy "schedule_settings_select_approved"
on public.schedule_settings
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "schedule_settings_manage_privileged" on public.schedule_settings;
drop policy if exists "schedule_settings_manage_desk_admin" on public.schedule_settings;
create policy "schedule_settings_manage_privileged"
on public.schedule_settings
for all
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

create table if not exists public.portal_user_settings (
  profile_id uuid not null references public.profiles (id) on delete cascade,
  key text not null,
  state jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  primary key (profile_id, key)
);

drop trigger if exists set_portal_user_settings_updated_at on public.portal_user_settings;

create trigger set_portal_user_settings_updated_at
before update on public.portal_user_settings
for each row
execute function public.set_updated_at();

alter table public.portal_user_settings enable row level security;

drop policy if exists "portal_user_settings_select_own" on public.portal_user_settings;
create policy "portal_user_settings_select_own"
on public.portal_user_settings
for select
to authenticated
using (
  profile_id = auth.uid()
  and public.current_profile_approved() = true
);

drop policy if exists "portal_user_settings_insert_own" on public.portal_user_settings;
create policy "portal_user_settings_insert_own"
on public.portal_user_settings
for insert
to authenticated
with check (
  profile_id = auth.uid()
  and public.current_profile_approved() = true
);

drop policy if exists "portal_user_settings_update_own" on public.portal_user_settings;
create policy "portal_user_settings_update_own"
on public.portal_user_settings
for update
to authenticated
using (
  profile_id = auth.uid()
  and public.current_profile_approved() = true
)
with check (
  profile_id = auth.uid()
  and public.current_profile_approved() = true
);

drop policy if exists "portal_user_settings_delete_own" on public.portal_user_settings;
create policy "portal_user_settings_delete_own"
on public.portal_user_settings
for delete
to authenticated
using (
  profile_id = auth.uid()
  and public.current_profile_approved() = true
);

grant select, insert, update, delete on public.portal_user_settings to authenticated;

create table if not exists public.schedule_months (
  month_key text primary key,
  draft_state jsonb,
  published_state jsonb,
  published_at timestamptz,
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists schedule_months_published_at_idx on public.schedule_months (published_at desc);

drop trigger if exists set_schedule_months_updated_at on public.schedule_months;

create trigger set_schedule_months_updated_at
before update on public.schedule_months
for each row
execute function public.set_updated_at();

alter table public.schedule_months enable row level security;

drop policy if exists "schedule_months_select_approved" on public.schedule_months;
create policy "schedule_months_select_approved"
on public.schedule_months
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "schedule_months_manage_privileged" on public.schedule_months;
drop policy if exists "schedule_months_manage_desk_admin" on public.schedule_months;
create policy "schedule_months_manage_privileged"
on public.schedule_months
for all
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

create table if not exists public.schedule_assembly_sync_logs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default timezone('utc', now()),
  trigger_type text not null check (trigger_type in ('hub_publish', 'assembly_webhook')),
  target_month text not null,
  source text not null default 'assembly_export_api',
  total_source_count integer not null default 0 check (total_source_count >= 0),
  inserted_count integer not null default 0 check (inserted_count >= 0),
  updated_count integer not null default 0 check (updated_count >= 0),
  deleted_count integer not null default 0 check (deleted_count >= 0),
  skipped_count integer not null default 0 check (skipped_count >= 0),
  error_count integer not null default 0 check (error_count >= 0),
  error_details jsonb
);

create index if not exists schedule_assembly_sync_logs_month_created_idx
on public.schedule_assembly_sync_logs (target_month, created_at desc);

create index if not exists schedule_assembly_sync_logs_trigger_created_idx
on public.schedule_assembly_sync_logs (trigger_type, created_at desc);

alter table public.schedule_assembly_sync_logs enable row level security;

create table if not exists public.schedule_assembly_leave_push_logs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default timezone('utc', now()),
  action text not null check (action in ('upsert', 'delete')),
  date text not null check (date ~ '^\d{4}-\d{2}-\d{2}$'),
  member_name text not null default '',
  request_id text not null,
  success boolean not null default false,
  error_message text
);

create index if not exists schedule_assembly_leave_push_logs_request_created_idx
on public.schedule_assembly_leave_push_logs (request_id, created_at desc);

create index if not exists schedule_assembly_leave_push_logs_date_created_idx
on public.schedule_assembly_leave_push_logs (date, created_at desc);

alter table public.schedule_assembly_leave_push_logs enable row level security;

create table if not exists public.schedule_change_requests (
  id uuid primary key default gen_random_uuid(),
  month_key text not null,
  requester_id uuid not null references public.profiles (id) on delete cascade,
  requester_name text not null default '',
  source_ref jsonb,
  target_ref jsonb,
  route jsonb not null default '[]'::jsonb,
  status text not null default 'pending',
  has_conflict_warning boolean not null default false,
  applied_state jsonb,
  history jsonb not null default '[]'::jsonb,
  resolved_by uuid references public.profiles (id) on delete set null,
  rolled_back_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  resolved_at timestamptz,
  rolled_back_at timestamptz
);

create index if not exists schedule_change_requests_month_key_idx on public.schedule_change_requests (month_key);
create index if not exists schedule_change_requests_requester_id_idx on public.schedule_change_requests (requester_id);
create index if not exists schedule_change_requests_status_idx on public.schedule_change_requests (status, created_at desc);

alter table public.schedule_change_requests enable row level security;

drop policy if exists "schedule_change_requests_select_requester" on public.schedule_change_requests;
create policy "schedule_change_requests_select_requester"
on public.schedule_change_requests
for select
to authenticated
using (requester_id = auth.uid());

drop policy if exists "schedule_change_requests_select_managers" on public.schedule_change_requests;
create policy "schedule_change_requests_select_managers"
on public.schedule_change_requests
for select
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

drop policy if exists "schedule_change_requests_insert_requester" on public.schedule_change_requests;
create policy "schedule_change_requests_insert_requester"
on public.schedule_change_requests
for insert
to authenticated
with check (
  requester_id = auth.uid()
  and public.current_profile_approved() = true
);

drop policy if exists "schedule_change_requests_update_managers" on public.schedule_change_requests;
create policy "schedule_change_requests_update_managers"
on public.schedule_change_requests
for update
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

drop policy if exists "schedule_change_requests_delete_managers" on public.schedule_change_requests;
create policy "schedule_change_requests_delete_managers"
on public.schedule_change_requests
for delete
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

drop policy if exists "schedule_change_requests_delete_requester_pending" on public.schedule_change_requests;
create policy "schedule_change_requests_delete_requester_pending"
on public.schedule_change_requests
for delete
to authenticated
using (
  requester_id = auth.uid()
  and status = 'pending'
  and public.current_profile_approved() = true
);

create table if not exists public.home_popup_notice_state (
  key text primary key,
  notice_id uuid not null default gen_random_uuid(),
  title text not null default '',
  body text not null default '',
  is_active boolean not null default false,
  expires_at timestamptz,
  created_by uuid references public.profiles (id) on delete set null,
  updated_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

drop trigger if exists set_home_popup_notice_state_updated_at on public.home_popup_notice_state;
create trigger set_home_popup_notice_state_updated_at
before update on public.home_popup_notice_state
for each row
execute function public.set_updated_at();

alter table public.home_popup_notice_state enable row level security;

drop policy if exists "home_popup_notice_state_select_active_approved" on public.home_popup_notice_state;
create policy "home_popup_notice_state_select_active_approved"
on public.home_popup_notice_state
for select
to authenticated
using (
  public.current_profile_approved() = true
);

drop policy if exists "home_popup_notice_state_select_managers" on public.home_popup_notice_state;
create policy "home_popup_notice_state_select_managers"
on public.home_popup_notice_state
for select
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

drop policy if exists "home_popup_notice_state_manage_privileged" on public.home_popup_notice_state;
create policy "home_popup_notice_state_manage_privileged"
on public.home_popup_notice_state
for all
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

create table if not exists public.home_popup_notice_applications (
  id uuid primary key default gen_random_uuid(),
  notice_id uuid not null,
  applicant_id uuid not null references public.profiles (id) on delete cascade,
  applicant_name text not null default '',
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists home_popup_notice_applications_notice_id_idx
  on public.home_popup_notice_applications (notice_id, created_at desc);
create index if not exists home_popup_notice_applications_applicant_id_idx
  on public.home_popup_notice_applications (applicant_id, created_at desc);
create unique index if not exists home_popup_notice_applications_notice_applicant_uidx
  on public.home_popup_notice_applications (notice_id, applicant_id);

alter table public.home_popup_notice_applications enable row level security;

drop policy if exists "home_popup_notice_applications_select_managers" on public.home_popup_notice_applications;
create policy "home_popup_notice_applications_select_managers"
on public.home_popup_notice_applications
for select
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

drop policy if exists "home_popup_notice_applications_select_own" on public.home_popup_notice_applications;
create policy "home_popup_notice_applications_select_own"
on public.home_popup_notice_applications
for select
to authenticated
using (
  applicant_id = auth.uid()
  and public.current_profile_approved() = true
);

drop policy if exists "home_popup_notice_applications_insert_own" on public.home_popup_notice_applications;
create policy "home_popup_notice_applications_insert_own"
on public.home_popup_notice_applications
for insert
to authenticated
with check (
  applicant_id = auth.uid()
  and public.current_profile_approved() = true
  and public.current_profile_role() <> 'observer'
);

drop policy if exists "home_popup_notice_applications_manage_privileged" on public.home_popup_notice_applications;
create policy "home_popup_notice_applications_manage_privileged"
on public.home_popup_notice_applications
for all
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

create table if not exists public.home_notice_poll_votes (
  id uuid primary key default gen_random_uuid(),
  notice_id uuid not null,
  poll_id uuid not null,
  option_id uuid not null,
  voter_id uuid not null references public.profiles (id) on delete cascade,
  voter_name text,
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists home_notice_poll_votes_notice_poll_idx
  on public.home_notice_poll_votes (notice_id, poll_id, created_at desc);
create index if not exists home_notice_poll_votes_option_idx
  on public.home_notice_poll_votes (notice_id, poll_id, option_id);
create index if not exists home_notice_poll_votes_voter_idx
  on public.home_notice_poll_votes (voter_id, created_at desc);
create unique index if not exists home_notice_poll_votes_once_uidx
  on public.home_notice_poll_votes (notice_id, poll_id, voter_id);

alter table public.home_notice_poll_votes enable row level security;

drop policy if exists "home_notice_poll_votes_select_own" on public.home_notice_poll_votes;
create policy "home_notice_poll_votes_select_own"
on public.home_notice_poll_votes
for select
to authenticated
using (
  voter_id = auth.uid()
  and public.current_profile_approved() = true
);

drop policy if exists "home_notice_poll_votes_insert_own" on public.home_notice_poll_votes;
create policy "home_notice_poll_votes_insert_own"
on public.home_notice_poll_votes
for insert
to authenticated
with check (
  voter_id = auth.uid()
  and public.current_profile_approved() = true
  and public.current_profile_role() <> 'observer'
);

drop policy if exists "home_notice_poll_votes_delete_privileged" on public.home_notice_poll_votes;
create policy "home_notice_poll_votes_delete_privileged"
on public.home_notice_poll_votes
for delete
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

create table if not exists public.vacation_requests (
  id uuid primary key default gen_random_uuid(),
  requester_id uuid not null references public.profiles (id) on delete cascade,
  requester_name text not null default '',
  type text not null,
  year integer not null,
  month integer not null,
  month_key text not null,
  requested_dates jsonb not null default '[]'::jsonb,
  raw_dates text not null default '',
  status text not null default 'submitted',
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists vacation_requests_requester_id_idx on public.vacation_requests (requester_id);
create index if not exists vacation_requests_month_key_idx on public.vacation_requests (month_key, created_at desc);

drop trigger if exists set_vacation_requests_updated_at on public.vacation_requests;

create trigger set_vacation_requests_updated_at
before update on public.vacation_requests
for each row
execute function public.set_updated_at();

alter table public.vacation_requests enable row level security;

drop policy if exists "vacation_requests_select_own" on public.vacation_requests;
create policy "vacation_requests_select_own"
on public.vacation_requests
for select
to authenticated
using (requester_id = auth.uid());

drop policy if exists "vacation_requests_select_approved" on public.vacation_requests;
create policy "vacation_requests_select_approved"
on public.vacation_requests
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "vacation_requests_select_managers" on public.vacation_requests;
create policy "vacation_requests_select_managers"
on public.vacation_requests
for select
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

drop policy if exists "vacation_requests_insert_own" on public.vacation_requests;
create policy "vacation_requests_insert_own"
on public.vacation_requests
for insert
to authenticated
with check (
  requester_id = auth.uid()
  and public.current_profile_approved() = true
  and public.current_profile_role() <> 'observer'
);

drop policy if exists "vacation_requests_update_own" on public.vacation_requests;
create policy "vacation_requests_update_own"
on public.vacation_requests
for update
to authenticated
using (
  requester_id = auth.uid()
  and public.current_profile_role() <> 'observer'
)
with check (
  requester_id = auth.uid()
  and public.current_profile_role() <> 'observer'
);

drop policy if exists "vacation_requests_delete_own" on public.vacation_requests;
create policy "vacation_requests_delete_own"
on public.vacation_requests
for delete
to authenticated
using (
  requester_id = auth.uid()
  and public.current_profile_role() <> 'observer'
);

create table if not exists public.vacation_months (
  month_key text primary key,
  managed_date_keys jsonb not null default '[]'::jsonb,
  limits jsonb not null default '{}'::jsonb,
  annual_winners jsonb not null default '{}'::jsonb,
  compensatory_winners jsonb not null default '{}'::jsonb,
  applied_at timestamptz,
  updated_at timestamptz not null default timezone('utc', now())
);

drop trigger if exists set_vacation_months_updated_at on public.vacation_months;

create trigger set_vacation_months_updated_at
before update on public.vacation_months
for each row
execute function public.set_updated_at();

alter table public.vacation_months enable row level security;

drop policy if exists "vacation_months_select_approved" on public.vacation_months;
create policy "vacation_months_select_approved"
on public.vacation_months
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "vacation_months_manage_privileged" on public.vacation_months;
drop policy if exists "vacation_months_manage_desk_admin" on public.vacation_months;
create policy "vacation_months_manage_privileged"
on public.vacation_months
for all
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

create table if not exists public.vacation_settings (
  id text primary key,
  is_request_open boolean not null default false,
  updated_at timestamptz not null default timezone('utc', now())
);

drop trigger if exists set_vacation_settings_updated_at on public.vacation_settings;

create trigger set_vacation_settings_updated_at
before update on public.vacation_settings
for each row
execute function public.set_updated_at();

alter table public.vacation_settings enable row level security;

drop policy if exists "vacation_settings_select_approved" on public.vacation_settings;
create policy "vacation_settings_select_approved"
on public.vacation_settings
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "vacation_settings_manage_privileged" on public.vacation_settings;
create policy "vacation_settings_manage_privileged"
on public.vacation_settings
for all
to authenticated
using (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and public.current_profile_approved() = true
);

insert into public.vacation_settings (id, is_request_open)
values ('vacation_request_access', false)
on conflict (id) do nothing;

create table if not exists public.team_lead_schedule_assignments (
  month_key text primary key,
  entries jsonb not null default '{}'::jsonb,
  rows jsonb not null default '{}'::jsonb,
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default timezone('utc', now())
);

drop trigger if exists set_team_lead_schedule_assignments_updated_at on public.team_lead_schedule_assignments;

create trigger set_team_lead_schedule_assignments_updated_at
before update on public.team_lead_schedule_assignments
for each row
execute function public.set_updated_at();

alter table public.team_lead_schedule_assignments enable row level security;

drop policy if exists "team_lead_schedule_assignments_select_managers" on public.team_lead_schedule_assignments;
create policy "team_lead_schedule_assignments_select_managers"
on public.team_lead_schedule_assignments
for select
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
);

drop policy if exists "team_lead_schedule_assignments_manage_privileged" on public.team_lead_schedule_assignments;
drop policy if exists "team_lead_schedule_assignments_manage_team_lead_admin" on public.team_lead_schedule_assignments;
create policy "team_lead_schedule_assignments_manage_privileged"
on public.team_lead_schedule_assignments
for all
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
);

create table if not exists public.team_lead_schedule_assignment_backups (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'daily' check (kind in ('daily')),
  month_key text not null,
  backup_date date not null,
  label text not null default '',
  entries jsonb not null default '{}'::jsonb,
  rows jsonb not null default '{}'::jsonb,
  entry_count integer not null default 0 check (entry_count >= 0),
  row_change_count integer not null default 0 check (row_change_count >= 0),
  created_by uuid references public.profiles (id) on delete set null,
  updated_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint team_lead_schedule_assignment_backups_daily_unique unique (kind, month_key, backup_date)
);

create index if not exists team_lead_schedule_assignment_backups_month_date_idx
on public.team_lead_schedule_assignment_backups (month_key, backup_date desc);

drop trigger if exists set_team_lead_schedule_assignment_backups_updated_at on public.team_lead_schedule_assignment_backups;

create trigger set_team_lead_schedule_assignment_backups_updated_at
before update on public.team_lead_schedule_assignment_backups
for each row
execute function public.set_updated_at();

create or replace function public.prune_team_lead_schedule_assignment_backups()
returns trigger
language plpgsql
as $$
begin
  delete from public.team_lead_schedule_assignment_backups backups
  where backups.kind = new.kind
    and backups.month_key = new.month_key
    and backups.backup_date < new.backup_date - 9;

  delete from public.team_lead_schedule_assignment_backups backups
  where backups.id in (
    select ranked.id
    from (
      select
        id,
        row_number() over (
          partition by kind, month_key
          order by backup_date desc, updated_at desc, id desc
        ) as backup_rank
      from public.team_lead_schedule_assignment_backups
      where kind = new.kind
        and month_key = new.month_key
    ) ranked
    where ranked.backup_rank > 10
  );

  return new;
end;
$$;

drop trigger if exists prune_team_lead_schedule_assignment_backups on public.team_lead_schedule_assignment_backups;

create trigger prune_team_lead_schedule_assignment_backups
after insert or update on public.team_lead_schedule_assignment_backups
for each row
execute function public.prune_team_lead_schedule_assignment_backups();

alter table public.team_lead_schedule_assignment_backups enable row level security;

drop policy if exists "team_lead_schedule_assignment_backups_select_managers" on public.team_lead_schedule_assignment_backups;
create policy "team_lead_schedule_assignment_backups_select_managers"
on public.team_lead_schedule_assignment_backups
for select
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
);

drop policy if exists "team_lead_schedule_assignment_backups_manage_privileged" on public.team_lead_schedule_assignment_backups;
create policy "team_lead_schedule_assignment_backups_manage_privileged"
on public.team_lead_schedule_assignment_backups
for all
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
);

create table if not exists public.schedule_partner_entries (
  id uuid primary key default gen_random_uuid(),
  schedule_date date not null,
  schedule_item_id text not null,
  photographer_profile_id uuid references public.profiles (id) on delete set null,
  photographer_name text not null default '',
  schedule_content text not null default '',
  audio_man_name text,
  senior_name text,
  memo_text text,
  final_cut_completed boolean not null default false,
  partner_profile_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create unique index if not exists schedule_partner_entries_schedule_item_idx
  on public.schedule_partner_entries (schedule_item_id);
create index if not exists schedule_partner_entries_date_idx
  on public.schedule_partner_entries (schedule_date);
create index if not exists schedule_partner_entries_photographer_idx
  on public.schedule_partner_entries (photographer_profile_id, schedule_date);

drop trigger if exists set_schedule_partner_entries_updated_at on public.schedule_partner_entries;
create trigger set_schedule_partner_entries_updated_at
before update on public.schedule_partner_entries
for each row
execute function public.set_updated_at();

alter table public.schedule_partner_entries enable row level security;

drop policy if exists "schedule_partner_entries_select_scoped" on public.schedule_partner_entries;
create policy "schedule_partner_entries_select_scoped"
on public.schedule_partner_entries
for select
to authenticated
using (
  public.current_profile_approved() = true
  and (
    photographer_profile_id = auth.uid()
    or public.current_profile_role() in ('partner', 'team_lead', 'admin')
  )
);

drop policy if exists "schedule_partner_entries_insert_partner" on public.schedule_partner_entries;
create policy "schedule_partner_entries_insert_partner"
on public.schedule_partner_entries
for insert
to authenticated
with check (
  public.current_profile_role() = 'partner'
  and public.current_profile_approved() = true
  and partner_profile_id = auth.uid()
);

drop policy if exists "schedule_partner_entries_update_partner" on public.schedule_partner_entries;
create policy "schedule_partner_entries_update_partner"
on public.schedule_partner_entries
for update
to authenticated
using (
  public.current_profile_role() = 'partner'
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() = 'partner'
  and public.current_profile_approved() = true
  and partner_profile_id = auth.uid()
);

create or replace function public.get_my_schedule_assignment_items(
  p_month_key text
)
returns table (
  schedule_date date,
  schedule_item_id text,
  photographer_profile_id uuid,
  photographer_name text,
  schedule_content text
)
language sql
stable
security definer
set search_path = public
as $$
  with current_profile as (
    select id, name
    from public.profiles
    where id = auth.uid()
      and approved = true
      and role <> 'partner'
      and role <> 'observer'
  ),
  requested_month as (
    select trim(coalesce(p_month_key, '')) as month_key
  ),
  requested_window as (
    select
      requested_month.month_key,
      (requested_month.month_key || '-01')::date as first_day
    from requested_month
    where requested_month.month_key ~ '^\d{4}-\d{2}$'
  ),
  assignment_month as (
    select
      t.month_key,
      coalesce(t.entries, '{}'::jsonb) as entries,
      coalesce(t.rows, '{}'::jsonb) as rows,
      requested_window.month_key as requested_month_key
    from public.team_lead_schedule_assignments t
    join requested_window on t.month_key in (
      to_char(requested_window.first_day - interval '1 month', 'YYYY-MM'),
      requested_window.month_key,
      to_char(requested_window.first_day + interval '1 month', 'YYYY-MM')
    )
  ),
  entry_items as (
    select
      assignment_month.month_key,
      assignment_month.requested_month_key,
      assignment_month.rows,
      entry_item.key as row_key,
      schedule_item.content,
      schedule_item.ordinality
    from assignment_month
    cross join lateral jsonb_each(assignment_month.entries) as entry_item(key, value)
    cross join lateral jsonb_array_elements_text(coalesce(entry_item.value -> 'schedules', '[]'::jsonb)) with ordinality as schedule_item(content, ordinality)
  ),
  parsed_entry_items as (
    select
      entry_items.month_key,
      entry_items.rows,
      entry_items.row_key,
      entry_items.ordinality,
      split_part(entry_items.row_key, '::', 1) as date_key,
      split_part(entry_items.row_key, '::', 2) as row_type,
      split_part(entry_items.row_key, '::', 3) as row_ref,
      nullif(trim(split_part(entry_items.row_key, '::', 4)), '') as base_name,
      trim(entry_items.content) as schedule_content,
      case
        when entry_items.month_key = substring(split_part(entry_items.row_key, '::', 1) from 1 for 7) then 0
        when entry_items.month_key = entry_items.requested_month_key then 1
        else 2
      end as source_rank
    from entry_items
    where split_part(entry_items.row_key, '::', 1) like entry_items.requested_month_key || '-__'
      and split_part(entry_items.row_key, '::', 1) ~ '^\d{4}-\d{2}-\d{2}$'
      and split_part(entry_items.row_key, '::', 2) <> '휴가'
      and split_part(entry_items.row_key, '::', 2) <> '제크'
      and trim(entry_items.content) <> ''
      and not exists (
        select 1
        from jsonb_array_elements_text(coalesce(entry_items.rows -> split_part(entry_items.row_key, '::', 1) -> 'deletedRowKeys', '[]'::jsonb)) as deleted(row_key)
        where deleted.row_key = entry_items.row_key
      )
  ),
  visible_items as (
    select
      parsed_entry_items.date_key,
      concat(parsed_entry_items.row_key, '::schedule::', parsed_entry_items.ordinality::text) as schedule_item_id,
      parsed_entry_items.row_key,
      parsed_entry_items.ordinality,
      parsed_entry_items.schedule_content,
      parsed_entry_items.source_rank,
      case when partner_entry.id is null then 1 else 0 end as partner_rank,
      coalesce(
        nullif(trim(parsed_entry_items.rows -> parsed_entry_items.date_key -> 'rowOverrides' -> parsed_entry_items.row_key ->> 'name'), ''),
        nullif(trim(custom_row.value ->> 'name'), ''),
        parsed_entry_items.base_name
      ) as photographer_name
    from parsed_entry_items
    left join lateral jsonb_array_elements(
      case
        when parsed_entry_items.row_type = 'custom'
          and jsonb_typeof(parsed_entry_items.rows -> parsed_entry_items.date_key -> 'addedRows') = 'array'
          then parsed_entry_items.rows -> parsed_entry_items.date_key -> 'addedRows'
        else '[]'::jsonb
      end
    ) as custom_row(value)
      on parsed_entry_items.row_type = 'custom'
     and custom_row.value ->> 'id' = parsed_entry_items.row_ref
    left join public.schedule_partner_entries partner_entry
      on partner_entry.schedule_item_id = concat(parsed_entry_items.row_key, '::schedule::', parsed_entry_items.ordinality::text)
  ),
  deduped_items as (
    select *
    from (
      select
        visible_items.*,
        row_number() over (
          partition by visible_items.date_key, visible_items.photographer_name, visible_items.schedule_content
          order by visible_items.partner_rank, visible_items.source_rank, visible_items.schedule_item_id
        ) as duplicate_rank
      from visible_items
    ) ranked_items
    where ranked_items.duplicate_rank = 1
  )
  select
    deduped_items.date_key::date as schedule_date,
    deduped_items.schedule_item_id as schedule_item_id,
    current_profile.id as photographer_profile_id,
    current_profile.name as photographer_name,
    deduped_items.schedule_content as schedule_content
  from deduped_items
  join current_profile on deduped_items.photographer_name = current_profile.name
  order by schedule_date, schedule_item_id;
$$;

create or replace function public.get_partner_schedule_assignment_items(
  p_schedule_date date
)
returns table (
  schedule_date date,
  schedule_item_id text,
  photographer_profile_id uuid,
  photographer_name text,
  schedule_content text
)
language sql
stable
security definer
set search_path = public
as $$
  with allowed as (
    select public.current_profile_approved() = true
      and public.current_profile_role() = 'partner' as ok
  ),
  target_date as (
    select
      p_schedule_date as schedule_date,
      to_char(p_schedule_date, 'YYYY-MM') as month_key,
      date_trunc('month', p_schedule_date)::date as first_day
    where p_schedule_date is not null
  ),
  assignment_month as (
    select
      t.month_key,
      coalesce(t.entries, '{}'::jsonb) as entries,
      coalesce(t.rows, '{}'::jsonb) as rows,
      target_date.schedule_date
    from public.team_lead_schedule_assignments t
    cross join allowed
    join target_date on t.month_key in (
      to_char(target_date.first_day - interval '1 month', 'YYYY-MM'),
      target_date.month_key,
      to_char(target_date.first_day + interval '1 month', 'YYYY-MM')
    )
    where allowed.ok
  ),
  entry_items as (
    select
      assignment_month.month_key,
      assignment_month.rows,
      assignment_month.schedule_date,
      entry_item.key as row_key,
      schedule_item.content,
      schedule_item.ordinality
    from assignment_month
    cross join lateral jsonb_each(assignment_month.entries) as entry_item(key, value)
    cross join lateral jsonb_array_elements_text(coalesce(entry_item.value -> 'schedules', '[]'::jsonb)) with ordinality as schedule_item(content, ordinality)
  ),
  parsed_entry_items as (
    select
      entry_items.month_key,
      entry_items.rows,
      entry_items.row_key,
      entry_items.ordinality,
      split_part(entry_items.row_key, '::', 1) as date_key,
      split_part(entry_items.row_key, '::', 2) as row_type,
      split_part(entry_items.row_key, '::', 3) as row_ref,
      nullif(trim(split_part(entry_items.row_key, '::', 4)), '') as base_name,
      trim(entry_items.content) as schedule_content,
      case
        when entry_items.month_key = substring(split_part(entry_items.row_key, '::', 1) from 1 for 7) then 0
        else 1
      end as source_rank
    from entry_items
    where split_part(entry_items.row_key, '::', 1) = entry_items.schedule_date::text
      and split_part(entry_items.row_key, '::', 1) ~ '^\d{4}-\d{2}-\d{2}$'
      and split_part(entry_items.row_key, '::', 2) <> '휴가'
      and split_part(entry_items.row_key, '::', 2) <> '제크'
      and trim(entry_items.content) <> ''
      and not exists (
        select 1
        from jsonb_array_elements_text(coalesce(entry_items.rows -> split_part(entry_items.row_key, '::', 1) -> 'deletedRowKeys', '[]'::jsonb)) as deleted(row_key)
        where deleted.row_key = entry_items.row_key
      )
  ),
  visible_items as (
    select
      parsed_entry_items.date_key,
      concat(parsed_entry_items.row_key, '::schedule::', parsed_entry_items.ordinality::text) as schedule_item_id,
      parsed_entry_items.row_key,
      parsed_entry_items.ordinality,
      parsed_entry_items.schedule_content,
      parsed_entry_items.source_rank,
      case when partner_entry.id is null then 1 else 0 end as partner_rank,
      coalesce(
        nullif(trim(parsed_entry_items.rows -> parsed_entry_items.date_key -> 'rowOverrides' -> parsed_entry_items.row_key ->> 'name'), ''),
        nullif(trim(custom_row.value ->> 'name'), ''),
        parsed_entry_items.base_name
      ) as photographer_name
    from parsed_entry_items
    left join lateral jsonb_array_elements(
      case
        when parsed_entry_items.row_type = 'custom'
          and jsonb_typeof(parsed_entry_items.rows -> parsed_entry_items.date_key -> 'addedRows') = 'array'
          then parsed_entry_items.rows -> parsed_entry_items.date_key -> 'addedRows'
        else '[]'::jsonb
      end
    ) as custom_row(value)
      on parsed_entry_items.row_type = 'custom'
     and custom_row.value ->> 'id' = parsed_entry_items.row_ref
    left join public.schedule_partner_entries partner_entry
      on partner_entry.schedule_item_id = concat(parsed_entry_items.row_key, '::schedule::', parsed_entry_items.ordinality::text)
  ),
  deduped_items as (
    select *
    from (
      select
        visible_items.*,
        row_number() over (
          partition by visible_items.date_key, visible_items.photographer_name, visible_items.schedule_content
          order by visible_items.partner_rank, visible_items.source_rank, visible_items.schedule_item_id
        ) as duplicate_rank
      from visible_items
    ) ranked_items
    where ranked_items.duplicate_rank = 1
  )
  select
    deduped_items.date_key::date as schedule_date,
    deduped_items.schedule_item_id as schedule_item_id,
    photographer.id as photographer_profile_id,
    deduped_items.photographer_name as photographer_name,
    deduped_items.schedule_content as schedule_content
  from deduped_items
  left join public.profiles photographer
    on photographer.approved = true
   and photographer.name = deduped_items.photographer_name
  where deduped_items.photographer_name is not null
  order by photographer_name, schedule_item_id;
$$;

create or replace function public.upsert_my_schedule_partner_entry(
  p_schedule_date date,
  p_schedule_item_id text,
  p_audio_man_name text default null,
  p_senior_name text default null,
  p_memo_text text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  target_assignment record;
begin
  select *
  into target_assignment
  from public.get_my_schedule_assignment_items(to_char(p_schedule_date, 'YYYY-MM'))
  where schedule_date = p_schedule_date
    and schedule_item_id = trim(coalesce(p_schedule_item_id, ''))
    and photographer_profile_id = auth.uid()
  limit 1;

  if not found then
    raise exception '수정할 수 있는 내 일정을 찾을 수 없습니다.';
  end if;

  insert into public.schedule_partner_entries (
    schedule_date,
    schedule_item_id,
    photographer_profile_id,
    photographer_name,
    schedule_content,
    audio_man_name,
    senior_name,
    memo_text,
    partner_profile_id
  )
  values (
    target_assignment.schedule_date,
    target_assignment.schedule_item_id,
    target_assignment.photographer_profile_id,
    target_assignment.photographer_name,
    target_assignment.schedule_content,
    nullif(trim(coalesce(p_audio_man_name, '')), ''),
    nullif(trim(coalesce(p_senior_name, '')), ''),
    nullif(trim(coalesce(p_memo_text, '')), ''),
    null
  )
  on conflict (schedule_item_id) do update
  set
    schedule_date = excluded.schedule_date,
    photographer_profile_id = excluded.photographer_profile_id,
    photographer_name = excluded.photographer_name,
    schedule_content = excluded.schedule_content,
    audio_man_name = excluded.audio_man_name,
    senior_name = excluded.senior_name,
    memo_text = excluded.memo_text;
end;
$$;

create or replace function public.update_my_schedule_final_cut_status(
  p_schedule_date date,
  p_schedule_item_id text,
  p_final_cut_completed boolean default false
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  target_assignment record;
begin
  select *
  into target_assignment
  from public.get_my_schedule_assignment_items(to_char(p_schedule_date, 'YYYY-MM'))
  where schedule_date = p_schedule_date
    and schedule_item_id = trim(coalesce(p_schedule_item_id, ''))
    and photographer_profile_id = auth.uid()
  limit 1;

  if not found then
    raise exception '정제본 생성완료 처리할 내 일정을 찾을 수 없습니다.';
  end if;

  insert into public.schedule_partner_entries (
    schedule_date,
    schedule_item_id,
    photographer_profile_id,
    photographer_name,
    schedule_content,
    final_cut_completed,
    partner_profile_id
  )
  values (
    target_assignment.schedule_date,
    target_assignment.schedule_item_id,
    target_assignment.photographer_profile_id,
    target_assignment.photographer_name,
    target_assignment.schedule_content,
    coalesce(p_final_cut_completed, false),
    null
  )
  on conflict (schedule_item_id) do update
  set
    schedule_date = excluded.schedule_date,
    photographer_profile_id = excluded.photographer_profile_id,
    photographer_name = excluded.photographer_name,
    schedule_content = excluded.schedule_content,
    final_cut_completed = excluded.final_cut_completed;
end;
$$;

revoke execute on function public.get_my_schedule_assignment_items(text) from public, anon;
revoke execute on function public.get_partner_schedule_assignment_items(date) from public, anon;
revoke execute on function public.upsert_my_schedule_partner_entry(date, text, text, text, text) from public, anon;
revoke execute on function public.update_my_schedule_final_cut_status(date, text, boolean) from public, anon;
grant execute on function public.get_my_schedule_assignment_items(text) to authenticated;
grant execute on function public.get_partner_schedule_assignment_items(date) to authenticated;
grant execute on function public.upsert_my_schedule_partner_entry(date, text, text, text, text) to authenticated;
grant execute on function public.update_my_schedule_final_cut_status(date, text, boolean) to authenticated;

notify pgrst, 'reload schema';

-- Atomic news composition/publication and live equipment board writes.
-- Apply this file in Supabase SQL Editor BEFORE deploying its RPC callers.
-- Does not create/change existing tables or RLS. News issue tables must already
-- exist in environments using the issue-set feature (their DDL is not in this repo).
-- Invoker functions preserve table permissions/RLS; equipment RPC is server-only.

create or replace function public.save_news_issue_set_items_atomic(
  p_issue_set_id uuid, p_briefing_ids uuid[]
)
returns void
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_set record;
  v_count integer;
begin
  if auth.uid() is null or public.is_admin() is distinct from true then
    raise exception '발행 세트 관리자 권한이 없습니다.' using errcode = '42501';
  end if;
  if p_briefing_ids is null or cardinality(p_briefing_ids) > 3
     or exists (select 1 from unnest(p_briefing_ids) id where id is null)
     or cardinality(p_briefing_ids) <> (select count(distinct id) from unnest(p_briefing_ids) id) then
    raise exception '발행 세트에는 중복 없이 최대 3개까지만 담을 수 있습니다.' using errcode = '22023';
  end if;
  select id, status into v_set from public.home_news_issue_sets
    where id = p_issue_set_id for update;
  if not found then
    raise exception '발행 세트를 찾지 못했습니다.';
  end if;
  if v_set.status <> 'draft' then
    raise exception '초안 상태의 발행 세트만 구성할 수 있습니다.';
  end if;
  delete from public.home_news_issue_set_items where issue_set_id = p_issue_set_id;
  -- A restrictive DELETE policy must not silently preserve hidden items.
  if exists (select 1 from public.home_news_issue_set_items where issue_set_id = p_issue_set_id) then
    raise exception '발행 세트 구성 삭제 권한이 없습니다.' using errcode = '42501';
  end if;
  insert into public.home_news_issue_set_items (issue_set_id, briefing_id, display_order)
    select p_issue_set_id, id, ord::integer from unnest(p_briefing_ids) with ordinality as ids(id, ord);
  update public.home_news_issue_sets set updated_by = auth.uid() where id = p_issue_set_id;
  get diagnostics v_count = row_count;
  if v_count <> 1 then
    raise exception '발행 세트 저장 권한이 없습니다.' using errcode = '42501';
  end if;
end;
$$;

create or replace function public.publish_news_issue_set_atomic(p_issue_set_id uuid)
returns void
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_set record;
  v_count integer;
  v_expected integer;
begin
  if auth.uid() is null or public.is_admin() is distinct from true then
    raise exception '발행 세트 관리자 권한이 없습니다.' using errcode = '42501';
  end if;
  -- Serialize publishers before row locks: two drafts for the same slot must
  -- not both become official. Composition uses the same target row lock.
  perform pg_advisory_xact_lock(728410, 1);
  select id, status, issue_date, briefing_slot into v_set
    from public.home_news_issue_sets where id = p_issue_set_id for update;
  if not found then
    raise exception '발행 세트를 찾지 못했습니다.';
  end if;
  if v_set.status not in ('draft', 'published') then
    raise exception '잠금되거나 보관된 발행 세트는 다시 발행할 수 없습니다.';
  end if;
  if (select count(*) from public.home_news_issue_set_items where issue_set_id = p_issue_set_id) > 3 then
    raise exception '발행 세트에는 최대 3개까지만 담을 수 있습니다.';
  end if;
  perform id from public.home_news_issue_sets
    where issue_date = v_set.issue_date and briefing_slot = v_set.briefing_slot
      and id <> p_issue_set_id and status in ('published', 'locked')
    order by id for update;
  select count(*) into v_expected from public.home_news_issue_sets
    where issue_date = v_set.issue_date and briefing_slot = v_set.briefing_slot
      and id <> p_issue_set_id and status in ('published', 'locked');
  update public.home_news_issue_sets set status = 'archived', updated_by = auth.uid()
    where issue_date = v_set.issue_date and briefing_slot = v_set.briefing_slot
      and id <> p_issue_set_id and status in ('published', 'locked');
  get diagnostics v_count = row_count;
  if v_count <> v_expected then
    raise exception '기존 발행 세트 보관 권한이 없습니다.' using errcode = '42501';
  end if;
  update public.home_news_issue_sets
    set status = 'published', published_at = now(), updated_by = auth.uid()
    where id = p_issue_set_id;
  get diagnostics v_count = row_count;
  if v_count <> 1 then
    raise exception '발행 세트 저장 권한이 없습니다.' using errcode = '42501';
  end if;
end;
$$;

create or replace function public.save_live_equipment_status_atomic(p_actor_id uuid, p_entries jsonb)
returns void
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_entry record;
  v_item record;
  v_loan_id uuid;
  v_now timestamptz := now();
  v_borrowable boolean;
  v_has_content boolean;
  v_updated uuid[] := array[]::uuid[];
  v_returned uuid[] := array[]::uuid[];
  v_initial_loans jsonb;
begin
  -- EXECUTE is service_role-only. The API resolves actor_id from getUser(),
  -- never request JSON; recheck the actor's current approval and role here.
  if not exists (select 1 from public.profiles
    where id = p_actor_id and approved = true and role in ('desk', 'team_lead', 'admin')) then
    raise exception '라이브장비 현황판 저장 권한이 없습니다.' using errcode = '42501';
  end if;
  if p_entries is null or jsonb_typeof(p_entries) <> 'array' then
    raise exception '장비 목록이 올바르지 않습니다.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_entries) = 0 or jsonb_array_length(p_entries) > 1000 then
    raise exception '저장할 장비 목록의 크기가 올바르지 않습니다.' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_entries) e where jsonb_typeof(e) <> 'object') then
    raise exception '장비 목록이 올바르지 않습니다.' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_entries) as e(
      equipment_item_id uuid, live_trs text, live_camera_reporter text,
      live_audio_man text, live_location text, live_note text)
    where equipment_item_id is null or length(live_trs) > 120
      or length(live_camera_reporter) > 120 or length(live_audio_man) > 120
      or length(live_location) > 160 or length(live_note) > 240
  ) or (select count(distinct e.equipment_item_id)
    from jsonb_to_recordset(p_entries) as e(equipment_item_id uuid)) <> jsonb_array_length(p_entries) then
    raise exception '중복되거나 올바르지 않은 장비 현황입니다.' using errcode = '22023';
  end if;
  if exists (
    select trim(trs) from jsonb_to_recordset(p_entries) as e(equipment_item_id uuid, live_trs text)
      cross join lateral unnest(string_to_array(e.live_trs, ',')) trs
    where trim(trs) <> '' group by trim(trs) having count(distinct e.equipment_item_id) > 1
  ) then
    raise exception '이미 다른 라이브장비에 입력된 TRS입니다.' using errcode = '22023';
  end if;

  -- Existing borrow/return RPCs do not take an advisory lock. Table write locks
  -- also serialize those paths; readers are unaffected. A deadlock/timeout aborts
  -- the entire request instead of leaving a partially returned parent/child.
  lock table public.equipment_loans, public.equipment_loan_items,
    public.live_equipment_status_board in share row exclusive mode;
  perform i.id from public.equipment_items i
    join jsonb_to_recordset(p_entries) as e(equipment_item_id uuid) on e.equipment_item_id = i.id
    order by i.id for update of i;
  if (select count(*) from public.equipment_items i
    join jsonb_to_recordset(p_entries) as e(equipment_item_id uuid) on e.equipment_item_id = i.id)
    <> jsonb_array_length(p_entries) then
    raise exception '존재하지 않는 장비가 포함되어 있습니다.' using errcode = '22023';
  end if;

  select coalesce(jsonb_object_agg(li.equipment_item_id::text, li.loan_id::text), '{}'::jsonb)
    into v_initial_loans
    from public.equipment_loan_items li join public.equipment_loans l on l.id = li.loan_id
    where li.status = 'borrowed' and l.status = 'borrowed'
      and li.equipment_item_id in (select e.equipment_item_id
        from jsonb_to_recordset(p_entries) as e(equipment_item_id uuid));
  for v_entry in
    select * from jsonb_to_recordset(p_entries) as e(
      equipment_item_id uuid, live_trs text, live_camera_reporter text,
      live_audio_man text, live_location text, live_note text)
  loop
    select is_active, metadata into v_item from public.equipment_items where id = v_entry.equipment_item_id;
    v_borrowable := coalesce(v_item.is_active, false)
      and coalesce(v_item.metadata ->> 'is_under_repair', 'false') <> 'true'
      and coalesce(v_item.metadata ->> 'borrowable', 'true') <> 'false';
    v_has_content := coalesce(v_entry.live_trs, '') <> '' or coalesce(v_entry.live_camera_reporter, '') <> ''
      or coalesce(v_entry.live_audio_man, '') <> '' or coalesce(v_entry.live_location, '') <> ''
      or coalesce(v_entry.live_note, '') <> '';
    v_loan_id := (v_initial_loans ->> v_entry.equipment_item_id::text)::uuid;
    if not v_borrowable then
      if v_has_content then
        insert into public.live_equipment_status_board (
          equipment_item_id, live_trs, live_camera_reporter, live_audio_man, live_location, live_note, updated_by)
        values (v_entry.equipment_item_id, v_entry.live_trs, v_entry.live_camera_reporter,
          v_entry.live_audio_man, v_entry.live_location, v_entry.live_note, p_actor_id)
        on conflict (equipment_item_id) do update set
          live_trs = excluded.live_trs, live_camera_reporter = excluded.live_camera_reporter,
          live_audio_man = excluded.live_audio_man, live_location = excluded.live_location,
          live_note = excluded.live_note, updated_by = excluded.updated_by;
      else
        delete from public.live_equipment_status_board where equipment_item_id = v_entry.equipment_item_id;
      end if;
      continue;
    end if;

    if not v_has_content then
      if v_loan_id is not null and not (v_loan_id = any(v_returned)) then
        update public.equipment_loan_items set status = 'returned', returned_at = v_now
          where loan_id = v_loan_id and status = 'borrowed';
        update public.equipment_loans set status = 'returned', returned_at = v_now where id = v_loan_id;
        v_returned := array_append(v_returned, v_loan_id);
      end if;
    elsif v_loan_id is null then
      insert into public.equipment_loans (
        borrower_profile_id, borrowed_at, status, loan_type, live_trs,
        live_camera_reporter, live_audio_man, live_location, live_note)
      values (p_actor_id, v_now, 'borrowed', 'live', v_entry.live_trs,
        v_entry.live_camera_reporter, v_entry.live_audio_man, v_entry.live_location, v_entry.live_note)
      returning id into v_loan_id;
      insert into public.equipment_loan_items (loan_id, equipment_item_id, borrowed_at, status)
        values (v_loan_id, v_entry.equipment_item_id, v_now, 'borrowed');
      v_updated := array_append(v_updated, v_loan_id);
    elsif not (v_loan_id = any(v_updated)) then
      update public.equipment_loans set live_trs = v_entry.live_trs,
        live_camera_reporter = v_entry.live_camera_reporter, live_audio_man = v_entry.live_audio_man,
        live_location = v_entry.live_location, live_note = v_entry.live_note
        where id = v_loan_id and status = 'borrowed';
      v_updated := array_append(v_updated, v_loan_id);
    end if;
    delete from public.live_equipment_status_board where equipment_item_id = v_entry.equipment_item_id;
  end loop;
end;
$$;

revoke all on function public.save_news_issue_set_items_atomic(uuid, uuid[]) from public, anon, service_role;
revoke all on function public.publish_news_issue_set_atomic(uuid) from public, anon, service_role;
grant execute on function public.save_news_issue_set_items_atomic(uuid, uuid[]) to authenticated;
grant execute on function public.publish_news_issue_set_atomic(uuid) to authenticated;
revoke all on function public.save_live_equipment_status_atomic(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.save_live_equipment_status_atomic(uuid, jsonb) to service_role;

notify pgrst, 'reload schema';

create table if not exists public.team_lead_schedule_assignment_cell_locks (
  cell_key text primary key,
  month_key text not null,
  date_key text not null,
  row_key text not null,
  field_key text not null,
  locked_by uuid references public.profiles (id) on delete cascade,
  locked_by_name text not null default '',
  claim_token text not null,
  expires_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists team_lead_schedule_assignment_cell_locks_month_idx
  on public.team_lead_schedule_assignment_cell_locks (month_key, expires_at);

drop trigger if exists set_team_lead_schedule_assignment_cell_locks_updated_at on public.team_lead_schedule_assignment_cell_locks;

create trigger set_team_lead_schedule_assignment_cell_locks_updated_at
before update on public.team_lead_schedule_assignment_cell_locks
for each row
execute function public.set_updated_at();

alter table public.team_lead_schedule_assignment_cell_locks enable row level security;

drop policy if exists "team_lead_schedule_assignment_cell_locks_select_managers" on public.team_lead_schedule_assignment_cell_locks;
create policy "team_lead_schedule_assignment_cell_locks_select_managers"
on public.team_lead_schedule_assignment_cell_locks
for select
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
);

drop policy if exists "team_lead_schedule_assignment_cell_locks_manage_privileged" on public.team_lead_schedule_assignment_cell_locks;
create policy "team_lead_schedule_assignment_cell_locks_manage_privileged"
on public.team_lead_schedule_assignment_cell_locks
for all
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
);

create or replace function public.acquire_team_lead_schedule_assignment_cell_lock(
  p_month_key text,
  p_date_key text,
  p_row_key text,
  p_field_key text,
  p_claim_token text,
  p_duration_seconds integer default 8
)
returns table (
  ok boolean,
  cell_key text,
  month_key text,
  date_key text,
  row_key text,
  field_key text,
  locked_by uuid,
  locked_by_name text,
  expires_at timestamptz,
  updated_at timestamptz
)
language plpgsql
set search_path = public
as $$
declare
  v_cell_key text := concat_ws('::', p_month_key, p_date_key, p_row_key, p_field_key);
  v_user_id uuid := auth.uid();
  v_user_name text := '';
  v_lock_row public.team_lead_schedule_assignment_cell_locks%rowtype;
begin
  if v_user_id is null then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  if public.current_profile_approved() is distinct from true
     or public.current_profile_role() not in ('team_lead', 'admin', 'desk') then
    raise exception '권한이 없습니다.';
  end if;

  select coalesce(name, '')
  into v_user_name
  from public.profiles
  where id = v_user_id;

  insert into public.team_lead_schedule_assignment_cell_locks (
    cell_key,
    month_key,
    date_key,
    row_key,
    field_key,
    locked_by,
    locked_by_name,
    claim_token,
    expires_at
  )
  values (
    v_cell_key,
    p_month_key,
    p_date_key,
    p_row_key,
    p_field_key,
    v_user_id,
    v_user_name,
    p_claim_token,
    timezone('utc', now()) + make_interval(secs => greatest(coalesce(p_duration_seconds, 8), 2))
  )
  on conflict (cell_key) do update
  set
    month_key = excluded.month_key,
    date_key = excluded.date_key,
    row_key = excluded.row_key,
    field_key = excluded.field_key,
    locked_by = excluded.locked_by,
    locked_by_name = excluded.locked_by_name,
    claim_token = excluded.claim_token,
    expires_at = excluded.expires_at
  where
    public.team_lead_schedule_assignment_cell_locks.expires_at <= timezone('utc', now())
    or public.team_lead_schedule_assignment_cell_locks.locked_by = v_user_id
  returning *
  into v_lock_row;

  if found then
    return query
    select
      true,
      v_lock_row.cell_key,
      v_lock_row.month_key,
      v_lock_row.date_key,
      v_lock_row.row_key,
      v_lock_row.field_key,
      v_lock_row.locked_by,
      v_lock_row.locked_by_name,
      v_lock_row.expires_at,
      v_lock_row.updated_at;
    return;
  end if;

  select *
  into v_lock_row
  from public.team_lead_schedule_assignment_cell_locks
  where public.team_lead_schedule_assignment_cell_locks.cell_key = v_cell_key;

  return query
  select
    false,
    v_lock_row.cell_key,
    v_lock_row.month_key,
    v_lock_row.date_key,
    v_lock_row.row_key,
    v_lock_row.field_key,
    v_lock_row.locked_by,
    v_lock_row.locked_by_name,
    v_lock_row.expires_at,
    v_lock_row.updated_at;
end;
$$;

create or replace function public.release_team_lead_schedule_assignment_cell_lock(
  p_cell_key text,
  p_claim_token text
)
returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    return false;
  end if;

  delete from public.team_lead_schedule_assignment_cell_locks
  where public.team_lead_schedule_assignment_cell_locks.cell_key = p_cell_key
    and public.team_lead_schedule_assignment_cell_locks.locked_by = v_user_id
    and public.team_lead_schedule_assignment_cell_locks.claim_token = p_claim_token;

  return found;
end;
$$;

create table if not exists public.team_lead_state (
  key text primary key,
  state jsonb not null default '{}'::jsonb,
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default timezone('utc', now())
);

drop trigger if exists set_team_lead_state_updated_at on public.team_lead_state;

create trigger set_team_lead_state_updated_at
before update on public.team_lead_state
for each row
execute function public.set_updated_at();

-- 총괄팀장 보호 데이터 평문 덮어쓰기 방지와 열쇠 세대 검사 (incremental_team_lead_e2e_plaintext_guard.sql, incremental_team_lead_e2e_key_version_guard.sql)
create or replace function public.guard_team_lead_protected_state()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_enabled boolean;
  v_current_version integer;
begin
  if tg_op = 'DELETE' then
    if old.key = 'crypto_meta_v1' and coalesce(old.state -> 'enabled' = 'true'::jsonb, false) then
      raise exception using
        errcode = '22023',
        message = '총괄팀장 데이터 암호화 설정은 지울 수 없습니다.';
    end if;
    return old;
  end if;

  if new.key = 'crypto_meta_v1' then
    if tg_op = 'UPDATE'
      and coalesce(old.state -> 'enabled' = 'true'::jsonb, false)
      and not coalesce(new.state -> 'enabled' = 'true'::jsonb, false) then
      raise exception using
        errcode = '22023',
        message = '한 번 켠 총괄팀장 데이터 암호화는 끌 수 없습니다.';
    end if;
    if tg_op = 'UPDATE'
      and jsonb_typeof(old.state -> 'currentKeyVersion') = 'number'
      and (jsonb_typeof(new.state -> 'currentKeyVersion') is distinct from 'number'
        or (new.state ->> 'currentKeyVersion')::numeric < (old.state ->> 'currentKeyVersion')::numeric) then
      raise exception using
        errcode = '22023',
        message = '총괄팀장 데이터 열쇠 세대는 되돌릴 수 없습니다.';
    end if;
    return new;
  end if;

  if new.key not in ('scoreboard_v1', 'reference_notes_v1', 'contribution_manual_v1', 'best_report_quarters_v1') then
    return new;
  end if;

  select
    coalesce(state -> 'enabled' = 'true'::jsonb, false),
    case when jsonb_typeof(state -> 'currentKeyVersion') = 'number'
      then (state ->> 'currentKeyVersion')::numeric::integer end
  into v_enabled, v_current_version
  from public.team_lead_state
  where key = 'crypto_meta_v1';

  if not coalesce(v_enabled, false) then
    return new;
  end if;

  if jsonb_typeof(new.state) = 'object'
    and new.state ->> 'enc' = 'tl-e2e-v1'
    and jsonb_typeof(new.state -> 'keyVersion') = 'number'
    and jsonb_typeof(new.state -> 'iv') = 'string'
    and jsonb_typeof(new.state -> 'ct') = 'string' then
    if v_current_version is not null and (new.state ->> 'keyVersion')::numeric <> v_current_version then
      raise exception using
        errcode = '22023',
        message = '예전 열쇠로 잠근 데이터는 저장할 수 없습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.';
    end if;
    return new;
  end if;

  raise exception using
    errcode = '22023',
    message = '보호 대상 총괄팀장 데이터는 암호문으로만 저장할 수 있습니다. 보안 열쇠 화면에서 이 기기를 연 뒤 다시 시도해 주세요.';
end;
$$;

drop trigger if exists guard_team_lead_protected_state on public.team_lead_state;

create trigger guard_team_lead_protected_state
before insert or update or delete on public.team_lead_state
for each row
execute function public.guard_team_lead_protected_state();

alter table public.team_lead_state enable row level security;

drop policy if exists "team_lead_state_select_managers" on public.team_lead_state;
create policy "team_lead_state_select_managers"
on public.team_lead_state
for select
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'desk')
  and public.current_profile_approved() = true
);

drop policy if exists "team_lead_state_select_submission_access_approved" on public.team_lead_state;
create policy "team_lead_state_select_submission_access_approved"
on public.team_lead_state
for select
to authenticated
using (
  key in ('submission_access_v1', 'best_report_current_v1')
  and public.current_profile_approved() = true
);

-- admin은 총괄팀장 데이터(점수판·참고 메모·평가 권한 명단 등)에 접근하지 못한다.
-- DESK 최종컷(final_cut_v1)만 admin에게 허용한다.
drop policy if exists "team_lead_state_manage_team_lead_admin" on public.team_lead_state;
drop policy if exists "team_lead_state_manage_team_lead" on public.team_lead_state;
create policy "team_lead_state_manage_team_lead"
on public.team_lead_state
for all
to authenticated
using (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
);

drop policy if exists "team_lead_state_manage_admin_final_cut" on public.team_lead_state;
create policy "team_lead_state_manage_admin_final_cut"
on public.team_lead_state
for all
to authenticated
using (
  public.current_profile_role() = 'admin'
  and public.current_profile_approved() = true
  and key = 'final_cut_v1'
)
with check (
  public.current_profile_role() = 'admin'
  and public.current_profile_approved() = true
  and key = 'final_cut_v1'
);

drop policy if exists "team_lead_state_manage_desk_final_cut" on public.team_lead_state;
create policy "team_lead_state_manage_desk_final_cut"
on public.team_lead_state
for all
to authenticated
using (
  public.current_profile_role() = 'desk'
  and public.current_profile_approved() = true
  and key = 'final_cut_v1'
)
with check (
  public.current_profile_role() = 'desk'
  and public.current_profile_approved() = true
  and key = 'final_cut_v1'
);

-- 총괄팀장 데이터 종단간 암호화 열쇠 보관 (incremental_team_lead_e2e_keys.sql)
create table if not exists public.team_lead_key_holders (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('device', 'recovery')),
  profile_id uuid references public.profiles (id) on delete cascade,
  label text not null default '' check (char_length(label) <= 120),
  public_key text not null check (char_length(public_key) between 100 and 2000),
  fingerprint text not null check (fingerprint ~ '^[0-9]{6}$'),
  wrapped_private_key text,
  kdf jsonb,
  status text not null default 'pending' check (status in ('pending', 'active', 'revoked')),
  created_by uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at timestamptz not null default timezone('utc', now()),
  approved_by uuid references public.profiles (id) on delete set null,
  approved_at timestamptz,
  revoked_at timestamptz,
  updated_at timestamptz not null default timezone('utc', now()),
  constraint team_lead_key_holders_kind_shape check (
    (
      kind = 'device'
      and profile_id is not null
      and wrapped_private_key is null
      and kdf is null
    )
    or (
      kind = 'recovery'
      and profile_id is null
      and wrapped_private_key is not null
      and kdf is not null
    )
  ),
  constraint team_lead_key_holders_revoked_at check (
    (status = 'revoked') = (revoked_at is not null)
  )
);

create index if not exists team_lead_key_holders_profile_idx
  on public.team_lead_key_holders (profile_id);

create index if not exists team_lead_key_holders_status_idx
  on public.team_lead_key_holders (status, kind);

drop trigger if exists set_team_lead_key_holders_updated_at on public.team_lead_key_holders;
create trigger set_team_lead_key_holders_updated_at
before update on public.team_lead_key_holders
for each row
execute function public.set_updated_at();

create table if not exists public.team_lead_key_envelopes (
  holder_id uuid not null references public.team_lead_key_holders (id) on delete cascade,
  key_version integer not null check (key_version >= 1),
  wrapped_dek text not null check (char_length(wrapped_dek) between 100 and 2000),
  created_by uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at timestamptz not null default timezone('utc', now()),
  primary key (holder_id, key_version)
);

create index if not exists team_lead_key_envelopes_version_idx
  on public.team_lead_key_envelopes (key_version);

alter table public.team_lead_key_holders enable row level security;
alter table public.team_lead_key_envelopes enable row level security;

drop policy if exists "team_lead_key_holders_select_team_lead" on public.team_lead_key_holders;
create policy "team_lead_key_holders_select_team_lead"
on public.team_lead_key_holders
for select
to authenticated
using (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
);

-- 기기는 본인 것만 pending으로 등록한다. 복구 코드 보관자는 팀장이 바로 active로 만든다.
drop policy if exists "team_lead_key_holders_insert_team_lead" on public.team_lead_key_holders;
create policy "team_lead_key_holders_insert_team_lead"
on public.team_lead_key_holders
for insert
to authenticated
with check (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
  and (
    (kind = 'device' and profile_id = auth.uid() and status = 'pending')
    or (kind = 'recovery' and status = 'active')
  )
);

drop policy if exists "team_lead_key_holders_update_team_lead" on public.team_lead_key_holders;
create policy "team_lead_key_holders_update_team_lead"
on public.team_lead_key_holders
for update
to authenticated
using (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
);

drop policy if exists "team_lead_key_holders_delete_team_lead" on public.team_lead_key_holders;
create policy "team_lead_key_holders_delete_team_lead"
on public.team_lead_key_holders
for delete
to authenticated
using (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
);

drop policy if exists "team_lead_key_envelopes_manage_team_lead" on public.team_lead_key_envelopes;
create policy "team_lead_key_envelopes_manage_team_lead"
on public.team_lead_key_envelopes
for all
to authenticated
using (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() = 'team_lead'
  and public.current_profile_approved() = true
);

revoke all on table public.team_lead_key_holders from anon;
revoke all on table public.team_lead_key_envelopes from anon;
grant select, insert, update, delete on table public.team_lead_key_holders to authenticated, service_role;
grant select, insert, update, delete on table public.team_lead_key_envelopes to authenticated, service_role;

-- team_lead에서 내려간 사람의 기기 열쇠를 자동으로 해제한다.
-- 앱 화면이 아닌 DB에서 처리하므로 어떤 경로로 등급을 바꿔도 적용된다.
create or replace function public.revoke_team_lead_key_holders_on_demotion()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.role = 'team_lead' and new.role is distinct from 'team_lead' then
    delete from public.team_lead_key_envelopes
    where holder_id in (
      select id
      from public.team_lead_key_holders
      where profile_id = new.id
        and kind = 'device'
    );

    update public.team_lead_key_holders
    set
      status = 'revoked',
      revoked_at = coalesce(revoked_at, timezone('utc', now()))
    where profile_id = new.id
      and kind = 'device'
      and status <> 'revoked';
  end if;

  return new;
end;
$$;

revoke execute on function public.revoke_team_lead_key_holders_on_demotion() from public, anon, authenticated;

drop trigger if exists revoke_team_lead_key_holders_on_demotion on public.profiles;
create trigger revoke_team_lead_key_holders_on_demotion
after update of role on public.profiles
for each row
execute function public.revoke_team_lead_key_holders_on_demotion();

-- 총괄팀장 보호 데이터 삭제 방지 · 암호문 백업 (incremental_team_lead_e2e_delete_guard.sql)
-- 1) 암호화가 켜진 뒤에는 보호 데이터 4개 행을 지울 수 없다.
create or replace function public.block_team_lead_protected_state_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.key in ('scoreboard_v1', 'reference_notes_v1', 'contribution_manual_v1', 'best_report_quarters_v1')
    and exists (
      select 1 from public.team_lead_state
      where key = 'crypto_meta_v1' and coalesce(state -> 'enabled' = 'true'::jsonb, false)
    ) then
    raise exception using
      errcode = '22023',
      message = '암호화된 총괄팀장 데이터는 지울 수 없습니다.';
  end if;
  return old;
end;
$$;

drop trigger if exists block_team_lead_protected_state_delete on public.team_lead_state;
create trigger block_team_lead_protected_state_delete
before delete on public.team_lead_state
for each row
execute function public.block_team_lead_protected_state_delete();

-- 2) 열쇠 세대는 활성 복구 코드가 그 세대 사본을 가진 번호로만 올릴 수 있다.
--    (열쇠 새로 고치기는 사본을 먼저 만든 뒤 세대를 올리므로 그대로 동작한다.)
create or replace function public.guard_team_lead_key_version_bump()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_new integer;
begin
  if new.key <> 'crypto_meta_v1' or jsonb_typeof(new.state -> 'currentKeyVersion') is distinct from 'number' then
    return new;
  end if;
  v_new := (new.state ->> 'currentKeyVersion')::numeric::integer;
  if tg_op = 'UPDATE'
    and jsonb_typeof(old.state -> 'currentKeyVersion') = 'number'
    and v_new = (old.state ->> 'currentKeyVersion')::numeric::integer then
    return new;
  end if;
  if tg_op = 'INSERT' and not coalesce(new.state -> 'enabled' = 'true'::jsonb, false) then
    -- 최초 설정(아직 잠그기 전)은 복구 코드 사본과 같은 순서로 만들어진다.
    return new;
  end if;
  if not exists (
    select 1
    from public.team_lead_key_envelopes e
    join public.team_lead_key_holders h on h.id = e.holder_id
    where h.kind = 'recovery' and h.status = 'active' and e.key_version = v_new
  ) then
    raise exception using
      errcode = '22023',
      message = '복구 코드 사본이 없는 열쇠 세대로는 바꿀 수 없습니다.';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_team_lead_key_version_bump on public.team_lead_state;
create trigger guard_team_lead_key_version_bump
before insert or update on public.team_lead_state
for each row
execute function public.guard_team_lead_key_version_bump();

-- 3) 열쇠 보관자: 열쇠 값은 바꿀 수 없고, 해제된 열쇠는 되살릴 수 없고,
--    암호화 설정 뒤에는 마지막 활성 복구 코드를 지우거나 해제할 수 없다(먼저 새 복구 코드를 발급해야 한다).
create or replace function public.guard_team_lead_key_holder_change()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if new.kind is distinct from old.kind
      or new.profile_id is distinct from old.profile_id
      or new.public_key is distinct from old.public_key
      or new.fingerprint is distinct from old.fingerprint
      or new.wrapped_private_key is distinct from old.wrapped_private_key
      or new.kdf is distinct from old.kdf then
      raise exception using
        errcode = '22023',
        message = '등록된 열쇠 자체는 바꿀 수 없습니다. 해제하고 새로 등록해 주세요.';
    end if;
    if old.status = 'revoked' and new.status <> 'revoked' then
      raise exception using
        errcode = '22023',
        message = '해제한 열쇠는 다시 쓸 수 없습니다. 새로 등록해 주세요.';
    end if;
  end if;

  if old.kind = 'recovery'
    and old.status = 'active'
    and (tg_op = 'DELETE' or new.status <> 'active')
    and exists (select 1 from public.team_lead_state where key = 'crypto_meta_v1')
    and not exists (
      select 1 from public.team_lead_key_holders h
      where h.kind = 'recovery' and h.status = 'active' and h.id <> old.id
    ) then
    raise exception using
      errcode = '22023',
      message = '마지막 복구 코드는 지우거나 해제할 수 없습니다. 복구 코드 다시 발급을 이용해 주세요.';
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists guard_team_lead_key_holder_change on public.team_lead_key_holders;
create trigger guard_team_lead_key_holder_change
before update or delete on public.team_lead_key_holders
for each row
execute function public.guard_team_lead_key_holder_change();

-- 4) 키 봉투: 현재 세대의 마지막 복구 코드 사본은 지우거나 바꿔치기할 수 없다.
--    (다시 발급은 새 복구 코드 사본을 먼저 만들고, 새로 고치기는 이전 세대만 지우므로 그대로 동작한다.)
create or replace function public.guard_team_lead_key_envelope_change()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_current integer;
begin
  select case when jsonb_typeof(state -> 'currentKeyVersion') = 'number'
    then (state ->> 'currentKeyVersion')::numeric::integer end
  into v_current
  from public.team_lead_state
  where key = 'crypto_meta_v1';

  if v_current is null
    or old.key_version <> v_current
    or not exists (
      select 1 from public.team_lead_key_holders h
      where h.id = old.holder_id and h.kind = 'recovery' and h.status = 'active'
    ) then
    return coalesce(new, old);
  end if;

  if tg_op = 'UPDATE' then
    if new.holder_id is not distinct from old.holder_id
      and new.key_version is not distinct from old.key_version
      and new.wrapped_dek is not distinct from old.wrapped_dek then
      return new;
    end if;
    raise exception using
      errcode = '22023',
      message = '복구 코드 사본은 바꿀 수 없습니다.';
  end if;

  if not exists (
    select 1
    from public.team_lead_key_envelopes e
    join public.team_lead_key_holders h on h.id = e.holder_id
    where h.kind = 'recovery' and h.status = 'active' and e.key_version = v_current and e.holder_id <> old.holder_id
  ) then
    raise exception using
      errcode = '22023',
      message = '마지막 복구 코드 사본은 지울 수 없습니다. 복구 코드 다시 발급을 이용해 주세요.';
  end if;
  return old;
end;
$$;

drop trigger if exists guard_team_lead_key_envelope_change on public.team_lead_key_envelopes;
create trigger guard_team_lead_key_envelope_change
before update or delete on public.team_lead_key_envelopes
for each row
execute function public.guard_team_lead_key_envelope_change();

-- 5) 암호문 매일 백업. 서버(service role) cron만 쓰고 읽는다. 화면 사용자는 접근할 수 없다.
--    백업에는 암호문, 암호화 설정, 활성 복구 코드의 사본만 넣는다(기기 사본은 넣지 않는다).
create table if not exists public.team_lead_protected_backups (
  id bigint generated always as identity primary key,
  backed_up_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null
);

create index if not exists team_lead_protected_backups_backed_up_at_idx
  on public.team_lead_protected_backups (backed_up_at desc);

alter table public.team_lead_protected_backups enable row level security;
revoke all on table public.team_lead_protected_backups from public, anon, authenticated;
grant select, insert, delete on table public.team_lead_protected_backups to service_role;

create or replace function public.backup_team_lead_protected_state(p_keep_days integer default 35)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rows integer;
begin
  insert into public.team_lead_protected_backups (payload)
  select jsonb_build_object(
    'state_rows', coalesce((
      select jsonb_agg(jsonb_build_object('key', key, 'state', state, 'updated_at', updated_at) order by key)
      from public.team_lead_state
      where key in ('crypto_meta_v1', 'scoreboard_v1', 'reference_notes_v1', 'contribution_manual_v1', 'best_report_quarters_v1')
    ), '[]'::jsonb),
    'recovery_holders', coalesce((
      select jsonb_agg(to_jsonb(h) order by h.created_at)
      from public.team_lead_key_holders h
      where h.kind = 'recovery' and h.status = 'active'
    ), '[]'::jsonb),
    'recovery_envelopes', coalesce((
      select jsonb_agg(to_jsonb(e) order by e.key_version)
      from public.team_lead_key_envelopes e
      join public.team_lead_key_holders h on h.id = e.holder_id
      where h.kind = 'recovery' and h.status = 'active'
    ), '[]'::jsonb)
  );
  get diagnostics v_rows = row_count;

  delete from public.team_lead_protected_backups
  where backed_up_at < timezone('utc', now()) - make_interval(days => greatest(coalesce(p_keep_days, 35), 7));

  return v_rows;
end;
$$;

revoke all on function public.backup_team_lead_protected_state(integer) from public, anon, authenticated;
grant execute on function public.backup_team_lead_protected_state(integer) to service_role;

create table if not exists public.team_lead_final_cut_decision_history (
  id bigint generated by default as identity primary key,
  item_id text not null,
  legacy_item_id text,
  previous_decision text check (previous_decision is null or previous_decision in ('circle', 'triangle', 'cross')),
  decision text check (decision is null or decision in ('circle', 'triangle', 'cross')),
  changed_by uuid references public.profiles (id) on delete set null,
  changed_at timestamptz not null default timezone('utc', now())
);

create index if not exists team_lead_final_cut_decision_history_item_changed_idx
on public.team_lead_final_cut_decision_history (item_id, changed_at desc);

create index if not exists team_lead_final_cut_decision_history_changed_at_idx
on public.team_lead_final_cut_decision_history (changed_at desc);

alter table public.team_lead_final_cut_decision_history enable row level security;

drop policy if exists "team_lead_final_cut_decision_history_select_managers"
on public.team_lead_final_cut_decision_history;

create policy "team_lead_final_cut_decision_history_select_managers"
on public.team_lead_final_cut_decision_history
for select
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'admin', 'desk')
  and public.current_profile_approved() = true
);

create or replace function public.update_team_lead_final_cut_decision(
  p_item_id text,
  p_decision text default null,
  p_legacy_item_id text default null
)
returns timestamptz
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_item_id text := trim(coalesce(p_item_id, ''));
  v_legacy_item_id text := nullif(trim(coalesce(p_legacy_item_id, '')), '');
  v_decision text := nullif(trim(coalesce(p_decision, '')), '');
  v_previous_decision text;
  v_state jsonb;
  v_updated_at timestamptz;
begin
  if v_user_id is null then
    raise exception '로그인이 필요합니다.';
  end if;

  if public.current_profile_approved() is distinct from true
    or public.current_profile_role() not in ('team_lead', 'admin', 'desk') then
    raise exception '정제본 체크 저장 권한이 없습니다.';
  end if;

  if v_item_id = '' or length(v_item_id) > 2000 then
    raise exception '정제본 항목 키가 올바르지 않습니다.';
  end if;

  if v_decision is not null and v_decision not in ('circle', 'triangle', 'cross') then
    raise exception '정제본 체크 값이 올바르지 않습니다.';
  end if;

  insert into public.team_lead_state (key, state, updated_by)
  values ('final_cut_v1', '{}'::jsonb, v_user_id)
  on conflict (key) do nothing;

  select coalesce(state, '{}'::jsonb)
  into v_state
  from public.team_lead_state
  where key = 'final_cut_v1'
  for update;

  v_previous_decision := nullif(
    coalesce(v_state ->> v_item_id, case when v_legacy_item_id is not null then v_state ->> v_legacy_item_id end),
    ''
  );

  if v_legacy_item_id is not null and v_legacy_item_id <> v_item_id then
    v_state := v_state - v_legacy_item_id;
  end if;

  if v_decision is null then
    -- Keep an explicit empty tombstone on the stable key. Otherwise an older browser
    -- can re-upload the removed legacy key and make an unchecked item appear checked again.
    v_state := jsonb_set(v_state, array[v_item_id], to_jsonb(''::text), true);
  else
    v_state := jsonb_set(v_state, array[v_item_id], to_jsonb(v_decision), true);
  end if;

  update public.team_lead_state
  set
    state = v_state,
    updated_by = v_user_id
  where key = 'final_cut_v1'
  returning updated_at into v_updated_at;

  if v_previous_decision is distinct from v_decision then
    insert into public.team_lead_final_cut_decision_history (
      item_id,
      legacy_item_id,
      previous_decision,
      decision,
      changed_by
    )
    values (
      v_item_id,
      v_legacy_item_id,
      v_previous_decision,
      v_decision,
      v_user_id
    );
  end if;

  return v_updated_at;
end;
$$;

revoke execute on function public.update_team_lead_final_cut_decision(text, text, text)
from public, anon;

grant execute on function public.update_team_lead_final_cut_decision(text, text, text)
to authenticated;

create table if not exists public.page_visit_events (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid references public.profiles (id) on delete cascade,
  page_key text not null check (page_key in ('me', 'community', 'work_schedule', 'restaurants', 'equipment', 'election_internal', 'election_external')),
  path text not null default '',
  visited_at timestamptz not null default timezone('utc', now())
);

create index if not exists page_visit_events_visited_at_idx
on public.page_visit_events (visited_at desc);

create index if not exists page_visit_events_page_visited_idx
on public.page_visit_events (page_key, visited_at desc);

create index if not exists page_visit_events_profile_visited_idx
on public.page_visit_events (profile_id, visited_at desc);

alter table public.page_visit_events enable row level security;

drop policy if exists "page_visit_events_insert_own" on public.page_visit_events;
create policy "page_visit_events_insert_own"
on public.page_visit_events
for insert
to authenticated
with check (
  profile_id = auth.uid()
  and public.current_profile_approved() = true
);

drop policy if exists "page_visit_events_select_managers" on public.page_visit_events;
create policy "page_visit_events_select_managers"
on public.page_visit_events
for select
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'admin')
  and public.current_profile_approved() = true
);

create table if not exists public.customer_support_messages (
  id uuid primary key default gen_random_uuid(),
  requester_id uuid references public.profiles (id) on delete set null,
  body text not null check (char_length(trim(body)) between 1 and 2000),
  attachments jsonb not null default '[]'::jsonb,
  status text not null default 'open' check (status in ('open', 'processed')),
  processed_at timestamptz,
  processed_by uuid references public.profiles (id) on delete set null,
  processed_feedback text,
  feedback_seen_at timestamptz,
  updated_at timestamptz not null default timezone('utc', now()),
  created_at timestamptz not null default timezone('utc', now())
);

alter table public.customer_support_messages
add column if not exists requester_id uuid references public.profiles (id) on delete set null;

alter table public.customer_support_messages
add column if not exists attachments jsonb not null default '[]'::jsonb;

alter table public.customer_support_messages
add column if not exists status text not null default 'open';

alter table public.customer_support_messages
add column if not exists processed_at timestamptz;

alter table public.customer_support_messages
add column if not exists processed_by uuid references public.profiles (id) on delete set null;

alter table public.customer_support_messages
add column if not exists processed_feedback text;

alter table public.customer_support_messages
add column if not exists feedback_seen_at timestamptz;

alter table public.customer_support_messages
add column if not exists updated_at timestamptz not null default timezone('utc', now());

alter table public.customer_support_messages
drop constraint if exists customer_support_messages_status_check;

alter table public.customer_support_messages
add constraint customer_support_messages_status_check
check (status in ('open', 'processed'));

create index if not exists customer_support_messages_created_at_idx
on public.customer_support_messages (created_at desc);

create index if not exists customer_support_messages_status_created_at_idx
on public.customer_support_messages (status, created_at desc);

create index if not exists customer_support_messages_requester_feedback_idx
on public.customer_support_messages (requester_id, status, feedback_seen_at, processed_at desc)
where requester_id is not null;

drop trigger if exists set_customer_support_messages_updated_at on public.customer_support_messages;
create trigger set_customer_support_messages_updated_at
before update on public.customer_support_messages
for each row
execute function public.set_updated_at();

alter table public.customer_support_messages enable row level security;

drop policy if exists "customer_support_messages_insert_approved" on public.customer_support_messages;
create policy "customer_support_messages_insert_approved"
on public.customer_support_messages
for insert
to authenticated
with check (public.current_profile_approved() = true);

drop policy if exists "customer_support_messages_select_admins" on public.customer_support_messages;
create policy "customer_support_messages_select_admins"
on public.customer_support_messages
for select
to authenticated
using (public.is_admin());

drop policy if exists "customer_support_messages_select_own_processed_feedback" on public.customer_support_messages;
create policy "customer_support_messages_select_own_processed_feedback"
on public.customer_support_messages
for select
to authenticated
using (
  requester_id = auth.uid()
  and status = 'processed'
  and public.current_profile_approved() = true
);

drop policy if exists "customer_support_messages_update_admins" on public.customer_support_messages;
create policy "customer_support_messages_update_admins"
on public.customer_support_messages
for update
to authenticated
using (public.is_admin())
with check (public.is_admin());

drop policy if exists "customer_support_messages_delete_admins" on public.customer_support_messages;
create policy "customer_support_messages_delete_admins"
on public.customer_support_messages
for delete
to authenticated
using (public.is_admin());

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'customer-support-attachments',
  'customer-support-attachments',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif']
)
on conflict (id) do update
set
  public = false,
  file_size_limit = 5242880,
  allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif'];

drop policy if exists "customer_support_attachments_insert_approved" on storage.objects;
create policy "customer_support_attachments_insert_approved"
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'customer-support-attachments'
  and public.current_profile_approved() = true
  and (storage.foldername(name))[1] = auth.uid()::text
);

drop policy if exists "customer_support_attachments_select_admins" on storage.objects;
create policy "customer_support_attachments_select_admins"
on storage.objects
for select
to authenticated
using (
  bucket_id = 'customer-support-attachments'
  and public.is_admin()
);

drop policy if exists "customer_support_attachments_delete_own" on storage.objects;
create policy "customer_support_attachments_delete_own"
on storage.objects
for delete
to authenticated
using (
  bucket_id = 'customer-support-attachments'
  and public.current_profile_approved() = true
  and (storage.foldername(name))[1] = auth.uid()::text
);

drop policy if exists "customer_support_attachments_delete_admins" on storage.objects;
create policy "customer_support_attachments_delete_admins"
on storage.objects
for delete
to authenticated
using (
  bucket_id = 'customer-support-attachments'
  and public.is_admin()
);

drop function if exists public.mark_customer_support_message_processed(uuid);

create or replace function public.mark_customer_support_message_processed(
  p_message_id uuid,
  p_feedback text default null
)
returns public.customer_support_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_row public.customer_support_messages;
begin
  if v_user_id is null then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  if public.is_admin() is distinct from true then
    raise exception '고객센터 접수 내용 처리 권한이 없습니다.';
  end if;

  update public.customer_support_messages
  set
    status = 'processed',
    processed_at = timezone('utc', now()),
    processed_by = v_user_id,
    processed_feedback = nullif(trim(coalesce(p_feedback, '')), ''),
    feedback_seen_at = case
      when requester_id is null then timezone('utc', now())
      else null
    end
  where id = p_message_id
  returning * into v_row;

  if v_row.id is null then
    raise exception '처리할 고객센터 접수 내용을 찾을 수 없습니다.';
  end if;

  return v_row;
end;
$$;

revoke execute on function public.mark_customer_support_message_processed(uuid, text) from public, anon;
grant execute on function public.mark_customer_support_message_processed(uuid, text) to authenticated;

create or replace function public.mark_customer_support_feedback_seen(
  p_message_id uuid
)
returns public.customer_support_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_row public.customer_support_messages;
begin
  if v_user_id is null then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  if public.current_profile_approved() is distinct from true then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  update public.customer_support_messages
  set feedback_seen_at = timezone('utc', now())
  where id = p_message_id
    and requester_id = v_user_id
    and status = 'processed'
  returning * into v_row;

  if v_row.id is null then
    raise exception '확인할 고객센터 처리완료 알림을 찾을 수 없습니다.';
  end if;

  return v_row;
end;
$$;

revoke execute on function public.mark_customer_support_feedback_seen(uuid) from public, anon;
grant execute on function public.mark_customer_support_feedback_seen(uuid) to authenticated;

create table if not exists public.home_news_briefings (
  id uuid primary key default gen_random_uuid(),
  category text not null check (category in ('politics', 'society', 'economy', 'world')),
  title text not null default '',
  summary_lines text[] not null default '{}',
  why_it_matters text not null default '',
  check_points text[] not null default '{}',
  priority text not null default 'medium' check (priority in ('high', 'medium', 'low')),
  published_at timestamptz not null default timezone('utc', now()),
  briefing_slot text not null check (briefing_slot in ('morning_6', 'afternoon_3')),
  briefing_text text not null default '',
  is_active boolean not null default true,
  source_label text not null default '',
  tags text[] not null default '{}',
  event_stage text check (
    event_stage is null
    or event_stage in (
      'summon_requested',
      'summon_scheduled',
      'attending',
      'under_questioning',
      'warrant_review_scheduled',
      'warrant_requested',
      'warrant_issued',
      'warrant_denied',
      'investigation_update'
    )
  ),
  likes_count integer not null default 0 check (likes_count >= 0),
  created_by uuid references public.profiles (id) on delete set null,
  updated_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists home_news_briefings_active_published_idx
on public.home_news_briefings (is_active, published_at desc);

create index if not exists home_news_briefings_slot_published_idx
on public.home_news_briefings (briefing_slot, published_at desc);

create index if not exists home_news_briefings_category_published_idx
on public.home_news_briefings (category, published_at desc);

create index if not exists home_news_briefings_event_stage_idx
on public.home_news_briefings (event_stage);

drop trigger if exists set_home_news_briefings_updated_at on public.home_news_briefings;
create trigger set_home_news_briefings_updated_at
before update on public.home_news_briefings
for each row
execute function public.set_updated_at();

alter table public.home_news_briefings enable row level security;

drop policy if exists "home_news_briefings_select_active_approved" on public.home_news_briefings;
create policy "home_news_briefings_select_active_approved"
on public.home_news_briefings
for select
to authenticated
using (
  public.current_profile_approved() = true
  and is_active = true
);

drop policy if exists "home_news_briefings_select_privileged" on public.home_news_briefings;
create policy "home_news_briefings_select_privileged"
on public.home_news_briefings
for select
to authenticated
using (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
);

drop policy if exists "home_news_briefings_manage_privileged" on public.home_news_briefings;
create policy "home_news_briefings_manage_privileged"
on public.home_news_briefings
for all
to authenticated
using (
  public.current_profile_role() in ('team_lead', 'admin')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('team_lead', 'admin')
  and public.current_profile_approved() = true
);

create table if not exists public.portal_celebration_events (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  message text,
  button_label text not null default '확인하고 닫기',
  effect text not null default 'confetti',
  intensity text not null default 'normal',
  is_active boolean not null default true,
  starts_at timestamptz,
  ends_at timestamptz,
  recurrence text not null default 'none',
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint portal_celebration_events_effect_check
    check (effect in ('confetti')),
  constraint portal_celebration_events_intensity_check
    check (intensity in ('light', 'normal', 'strong')),
  constraint portal_celebration_events_recurrence_check
    check (recurrence in ('none', 'yearly')),
  constraint portal_celebration_events_date_range_check
    check (starts_at is null or ends_at is null or starts_at <= ends_at)
);

create index if not exists portal_celebration_events_active_created_at_idx
on public.portal_celebration_events (is_active, created_at desc);

drop trigger if exists set_portal_celebration_events_updated_at on public.portal_celebration_events;
create trigger set_portal_celebration_events_updated_at
before update on public.portal_celebration_events
for each row
execute function public.set_updated_at();

alter table public.portal_celebration_events enable row level security;

drop policy if exists "portal_celebration_events_select_current_active" on public.portal_celebration_events;
create policy "portal_celebration_events_select_current_active"
on public.portal_celebration_events
for select
to authenticated
using (
  is_active = true
  and (
    (
      recurrence = 'none'
      and (starts_at is null or starts_at <= now())
      and (ends_at is null or ends_at >= now())
    )
    or (
      recurrence = 'yearly'
      and starts_at is not null
      and starts_at <= now()
      and (
        (
          ends_at is null
          and to_char(timezone('Asia/Seoul', now()), 'MMDD') = to_char(timezone('Asia/Seoul', starts_at), 'MMDD')
        )
        or (
          ends_at is not null
          and (
            (
              to_char(timezone('Asia/Seoul', starts_at), 'MMDD') <= to_char(timezone('Asia/Seoul', ends_at), 'MMDD')
              and to_char(timezone('Asia/Seoul', now()), 'MMDD')
                between to_char(timezone('Asia/Seoul', starts_at), 'MMDD')
                and to_char(timezone('Asia/Seoul', ends_at), 'MMDD')
            )
            or (
              to_char(timezone('Asia/Seoul', starts_at), 'MMDD') > to_char(timezone('Asia/Seoul', ends_at), 'MMDD')
              and (
                to_char(timezone('Asia/Seoul', now()), 'MMDD') >= to_char(timezone('Asia/Seoul', starts_at), 'MMDD')
                or to_char(timezone('Asia/Seoul', now()), 'MMDD') <= to_char(timezone('Asia/Seoul', ends_at), 'MMDD')
              )
            )
          )
        )
      )
    )
  )
);

drop policy if exists "portal_celebration_events_admin_select_all" on public.portal_celebration_events;
create policy "portal_celebration_events_admin_select_all"
on public.portal_celebration_events
for select
to authenticated
using (public.is_admin());

drop policy if exists "portal_celebration_events_admin_insert" on public.portal_celebration_events;
create policy "portal_celebration_events_admin_insert"
on public.portal_celebration_events
for insert
to authenticated
with check (public.is_admin());

drop policy if exists "portal_celebration_events_admin_update" on public.portal_celebration_events;
create policy "portal_celebration_events_admin_update"
on public.portal_celebration_events
for update
to authenticated
using (public.is_admin())
with check (public.is_admin());

drop policy if exists "portal_celebration_events_admin_delete" on public.portal_celebration_events;
create policy "portal_celebration_events_admin_delete"
on public.portal_celebration_events
for delete
to authenticated
using (public.is_admin());

do $$
begin
  if exists (
    select 1
    from pg_publication
    where pubname = 'supabase_realtime'
  ) and not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'portal_celebration_events'
  ) then
    execute 'alter publication supabase_realtime add table public.portal_celebration_events';
  end if;
end
$$;

create table if not exists public.work_manual_webhards (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  login_id text not null default '',
  password text not null default '',
  note text not null default '',
  url text not null default '',
  sort_order integer not null default 0,
  created_by uuid references public.profiles (id) on delete set null,
  updated_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists work_manual_webhards_sort_order_idx
on public.work_manual_webhards (sort_order, created_at);

drop trigger if exists set_work_manual_webhards_updated_at on public.work_manual_webhards;
create trigger set_work_manual_webhards_updated_at
before update on public.work_manual_webhards
for each row
execute function public.set_updated_at();

alter table public.work_manual_webhards enable row level security;

drop policy if exists "work_manual_webhards_select_internal" on public.work_manual_webhards;
create policy "work_manual_webhards_select_internal"
on public.work_manual_webhards
for select
to authenticated
using (
  public.current_profile_role() in ('member', 'outlet', 'desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
);

drop policy if exists "work_manual_webhards_manage_desk_admin" on public.work_manual_webhards;
create policy "work_manual_webhards_manage_desk_admin"
on public.work_manual_webhards
for all
to authenticated
using (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
);

create or replace function public.current_profile_has_review_access()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select (
    public.current_profile_approved() = true
    and exists (
      select 1
      from public.team_lead_state
      where public.team_lead_state.key = 'review_access_v1'
        and coalesce(public.team_lead_state.state -> 'profileIds', '[]'::jsonb) @> to_jsonb(array[auth.uid()::text])
    )
  );
$$;

drop policy if exists "submissions_select_granted_reviewers" on public.submissions;
create policy "submissions_select_granted_reviewers"
on public.submissions
for select
to authenticated
using (public.current_profile_has_review_access());

drop policy if exists "reviews_insert_granted_reviewers" on public.reviews;
create policy "reviews_insert_granted_reviewers"
on public.reviews
for insert
to authenticated
with check (
  reviewer_id = auth.uid()
  and public.current_profile_has_review_access()
);

do $$
declare
  target_function regprocedure;
  exposed_functions regprocedure[] := array[
    to_regprocedure('public.current_profile_approved()'),
    to_regprocedure('public.current_profile_has_review_access()'),
    to_regprocedure('public.current_profile_role()'),
    to_regprocedure('public.is_admin()'),
    to_regprocedure('public.find_email_by_login_id(text)'),
    to_regprocedure('public.handle_new_user()'),
    to_regprocedure('public.repair_current_member_profile()'),
    to_regprocedure('public.sync_home_news_briefing_dislikes_count()'),
    to_regprocedure('public.sync_home_news_briefing_likes_count()')
  ];
  direct_only_functions regprocedure[] := array[
    to_regprocedure('public.find_email_by_login_id(text)'),
    to_regprocedure('public.handle_new_user()'),
    to_regprocedure('public.repair_current_member_profile()'),
    to_regprocedure('public.sync_home_news_briefing_dislikes_count()'),
    to_regprocedure('public.sync_home_news_briefing_likes_count()')
  ];
begin
  foreach target_function in array exposed_functions loop
    if target_function is not null then
      execute format(
        'revoke execute on function %s from public, anon',
        target_function
      );
    end if;
  end loop;

  foreach target_function in array direct_only_functions loop
    if target_function is not null then
      execute format(
        'revoke execute on function %s from authenticated',
        target_function
      );
    end if;
  end loop;
end;
$$;

grant execute on function public.current_profile_approved() to authenticated;
grant execute on function public.current_profile_role() to authenticated;
grant execute on function public.current_profile_has_review_access() to authenticated;
grant execute on function public.is_admin() to authenticated;

drop policy if exists "submissions_select_assigned_reviewer" on public.submissions;
drop policy if exists "reviews_insert_assigned_reviewer" on public.reviews;
drop policy if exists "reviews_update_assigned_reviewer" on public.reviews;

drop policy if exists "reviews_update_granted_reviewers" on public.reviews;
create policy "reviews_update_granted_reviewers"
on public.reviews
for update
to authenticated
using (
  reviewer_id = auth.uid()
  and public.current_profile_has_review_access()
)
with check (
  reviewer_id = auth.uid()
  and public.current_profile_has_review_access()
);

drop policy if exists "reviews_delete_granted_reviewers" on public.reviews;
create policy "reviews_delete_granted_reviewers"
on public.reviews
for delete
to authenticated
using (
  reviewer_id = auth.uid()
  and public.current_profile_has_review_access()
);

create table if not exists public.equipment_items (
  id uuid primary key default gen_random_uuid(),
  category text not null check (category in ('camera_lens', 'light', 'eng_set', 'live')),
  group_name text not null,
  name text not null,
  code text not null unique,
  sort_order integer not null default 0,
  is_active boolean not null default true,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists equipment_items_category_sort_idx
on public.equipment_items (category, sort_order, name);

drop trigger if exists set_equipment_items_updated_at on public.equipment_items;
create trigger set_equipment_items_updated_at
before update on public.equipment_items
for each row
execute function public.set_updated_at();

create table if not exists public.equipment_loans (
  id uuid primary key default gen_random_uuid(),
  borrower_profile_id uuid not null references public.profiles (id) on delete restrict,
  borrowed_at timestamptz not null default timezone('utc', now()),
  returned_at timestamptz,
  status text not null default 'borrowed' check (status in ('borrowed', 'returned')),
  loan_type text not null default 'normal' check (loan_type in ('normal', 'live', 'eng_set')),
  live_trs text,
  live_camera_reporter text,
  live_audio_man text,
  live_location text,
  live_note text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists equipment_loans_borrower_status_idx
on public.equipment_loans (borrower_profile_id, status, borrowed_at desc);

create index if not exists equipment_loans_status_borrowed_at_idx
on public.equipment_loans (status, borrowed_at desc);

drop trigger if exists set_equipment_loans_updated_at on public.equipment_loans;
create trigger set_equipment_loans_updated_at
before update on public.equipment_loans
for each row
execute function public.set_updated_at();

create table if not exists public.equipment_loan_items (
  id uuid primary key default gen_random_uuid(),
  loan_id uuid not null references public.equipment_loans (id) on delete cascade,
  equipment_item_id uuid not null references public.equipment_items (id) on delete restrict,
  borrowed_at timestamptz not null default timezone('utc', now()),
  returned_at timestamptz,
  status text not null default 'borrowed' check (status in ('borrowed', 'returned'))
);

create index if not exists equipment_loan_items_loan_idx
on public.equipment_loan_items (loan_id);

create index if not exists equipment_loan_items_item_status_idx
on public.equipment_loan_items (equipment_item_id, status);

create index if not exists equipment_loan_items_borrowed_at_idx
on public.equipment_loan_items (borrowed_at desc);

create unique index if not exists equipment_loan_items_active_item_uidx
on public.equipment_loan_items (equipment_item_id)
where status = 'borrowed';

create table if not exists public.live_equipment_status_board (
  equipment_item_id uuid primary key references public.equipment_items (id) on delete cascade,
  live_trs text,
  live_camera_reporter text,
  live_audio_man text,
  live_location text,
  live_note text,
  updated_by uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

drop trigger if exists set_live_equipment_status_board_updated_at on public.live_equipment_status_board;
create trigger set_live_equipment_status_board_updated_at
before update on public.live_equipment_status_board
for each row
execute function public.set_updated_at();

alter table public.equipment_items enable row level security;
alter table public.equipment_loans enable row level security;
alter table public.equipment_loan_items enable row level security;
alter table public.live_equipment_status_board enable row level security;

drop policy if exists "equipment_items_select_approved" on public.equipment_items;
create policy "equipment_items_select_approved"
on public.equipment_items
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "equipment_items_manage_admin" on public.equipment_items;
create policy "equipment_items_manage_admin"
on public.equipment_items
for all
to authenticated
using (public.is_admin())
with check (public.is_admin());

drop policy if exists "equipment_loans_select_approved" on public.equipment_loans;
create policy "equipment_loans_select_approved"
on public.equipment_loans
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "equipment_loans_insert_own" on public.equipment_loans;
create policy "equipment_loans_insert_own"
on public.equipment_loans
for insert
to authenticated
with check (
  public.current_profile_approved() = true
  and public.current_profile_role() <> 'observer'
  and borrower_profile_id = auth.uid()
  and status = 'borrowed'
);

drop policy if exists "equipment_loans_update_own_or_admin" on public.equipment_loans;
create policy "equipment_loans_update_own_or_admin"
on public.equipment_loans
for update
to authenticated
using (
  (
    public.current_profile_approved() = true
    and public.current_profile_role() in ('desk', 'admin', 'team_lead')
  )
  or (
    public.current_profile_approved() = true
    and public.current_profile_role() <> 'observer'
    and borrower_profile_id = auth.uid()
  )
)
with check (
  (
    public.current_profile_approved() = true
    and public.current_profile_role() in ('desk', 'admin', 'team_lead')
  )
  or (
    public.current_profile_approved() = true
    and public.current_profile_role() <> 'observer'
    and borrower_profile_id = auth.uid()
  )
);

drop policy if exists "equipment_loan_items_select_approved" on public.equipment_loan_items;
create policy "equipment_loan_items_select_approved"
on public.equipment_loan_items
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "equipment_loan_items_insert_own" on public.equipment_loan_items;
create policy "equipment_loan_items_insert_own"
on public.equipment_loan_items
for insert
to authenticated
with check (
  status = 'borrowed'
  and exists (
    select 1
    from public.equipment_loans
    where equipment_loans.id = equipment_loan_items.loan_id
      and equipment_loans.borrower_profile_id = auth.uid()
      and public.current_profile_approved() = true
      and public.current_profile_role() <> 'observer'
  )
);

drop policy if exists "equipment_loan_items_update_own_or_admin" on public.equipment_loan_items;
create policy "equipment_loan_items_update_own_or_admin"
on public.equipment_loan_items
for update
to authenticated
using (
  (
    public.current_profile_approved() = true
    and public.current_profile_role() in ('desk', 'admin', 'team_lead')
  )
  or exists (
    select 1
    from public.equipment_loans
    where equipment_loans.id = equipment_loan_items.loan_id
      and equipment_loans.borrower_profile_id = auth.uid()
      and public.current_profile_approved() = true
      and public.current_profile_role() <> 'observer'
  )
)
with check (
  (
    public.current_profile_approved() = true
    and public.current_profile_role() in ('desk', 'admin', 'team_lead')
  )
  or exists (
    select 1
    from public.equipment_loans
    where equipment_loans.id = equipment_loan_items.loan_id
      and equipment_loans.borrower_profile_id = auth.uid()
      and public.current_profile_approved() = true
      and public.current_profile_role() <> 'observer'
  )
);

drop policy if exists "live_equipment_status_board_select_approved" on public.live_equipment_status_board;
create policy "live_equipment_status_board_select_approved"
on public.live_equipment_status_board
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "live_equipment_status_board_insert_privileged" on public.live_equipment_status_board;
create policy "live_equipment_status_board_insert_privileged"
on public.live_equipment_status_board
for insert
to authenticated
with check (
  public.current_profile_approved() = true
  and public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and updated_by = auth.uid()
);

drop policy if exists "live_equipment_status_board_update_privileged" on public.live_equipment_status_board;
create policy "live_equipment_status_board_update_privileged"
on public.live_equipment_status_board
for update
to authenticated
using (
  public.current_profile_approved() = true
  and public.current_profile_role() in ('desk', 'admin', 'team_lead')
)
with check (
  public.current_profile_approved() = true
  and public.current_profile_role() in ('desk', 'admin', 'team_lead')
  and updated_by = auth.uid()
);

create or replace function public.borrow_equipment_items(
  p_equipment_item_ids uuid[],
  p_loan_type text default 'normal',
  p_live_trs text default null,
  p_live_camera_reporter text default null,
  p_live_audio_man text default null,
  p_live_location text default null,
  p_live_note text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_loan_id uuid;
  v_now timestamptz := timezone('utc', now());
  v_requested_count integer;
  v_active_count integer;
begin
  if v_user_id is null then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  if public.current_profile_approved() is distinct from true
     or public.current_profile_role() = 'observer' then
    raise exception '장비 대여 권한이 없습니다.';
  end if;

  if coalesce(p_loan_type, 'normal') not in ('normal', 'live', 'eng_set') then
    raise exception '지원하지 않는 장비 대여 유형입니다.';
  end if;

  select count(distinct item_id)
  into v_requested_count
  from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id;

  if coalesce(v_requested_count, 0) = 0 then
    raise exception '대여할 장비를 선택해 주세요.';
  end if;

  select count(*)
  into v_active_count
  from public.equipment_items
  where id in (
    select distinct item_id
    from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id
  )
    and is_active = true
    and coalesce(metadata ->> 'is_under_repair', 'false') <> 'true'
    and coalesce(metadata ->> 'borrowable', 'true') <> 'false';

  if v_active_count <> v_requested_count then
    raise exception '대여할 수 없는 장비가 포함되어 있습니다.';
  end if;

  if exists (
    select 1
    from public.equipment_loan_items
    where equipment_item_id in (
      select distinct item_id
      from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id
    )
      and status = 'borrowed'
  ) then
    raise exception '이미 대여중인 장비가 포함되어 있습니다.';
  end if;

  insert into public.equipment_loans (
    borrower_profile_id,
    borrowed_at,
    status,
    loan_type,
    live_trs,
    live_camera_reporter,
    live_audio_man,
    live_location,
    live_note
  )
  values (
    v_user_id,
    v_now,
    'borrowed',
    coalesce(p_loan_type, 'normal'),
    nullif(trim(coalesce(p_live_trs, '')), ''),
    nullif(trim(coalesce(p_live_camera_reporter, '')), ''),
    nullif(trim(coalesce(p_live_audio_man, '')), ''),
    nullif(trim(coalesce(p_live_location, '')), ''),
    nullif(trim(coalesce(p_live_note, '')), '')
  )
  returning id into v_loan_id;

  begin
    insert into public.equipment_loan_items (
      loan_id,
      equipment_item_id,
      borrowed_at,
      status
    )
    select
      v_loan_id,
      item_id,
      v_now,
      'borrowed'
    from (
      select distinct item_id
      from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id
    ) requested_items;
  exception
    when unique_violation then
      raise exception '이미 대여중인 장비가 포함되어 있습니다.';
  end;

  return v_loan_id;
end;
$$;

create or replace function public.borrow_eng_sets(
  p_target_profile_ids uuid[]
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_requested_count integer;
  v_profile_count integer;
  v_item_ids uuid[];
begin
  select count(distinct target_profile_id)
  into v_requested_count
  from unnest(coalesce(p_target_profile_ids, array[]::uuid[])) as target_profile_id;

  if coalesce(v_requested_count, 0) = 0 then
    raise exception '대여할 ENG SET을 선택해 주세요.';
  end if;

  select count(*)
  into v_profile_count
  from public.profiles
  where id in (
    select distinct target_profile_id
    from unnest(coalesce(p_target_profile_ids, array[]::uuid[])) as target_profile_id
  )
    and approved = true;

  if v_profile_count <> v_requested_count then
    raise exception '대여할 수 없는 ENG SET 대상자가 포함되어 있습니다.';
  end if;

  with target_profiles as (
    select distinct
      profiles.id,
      profiles.name
    from public.profiles
    where profiles.id in (
      select distinct target_profile_id
      from unnest(coalesce(p_target_profile_ids, array[]::uuid[])) as target_profile_id
    )
      and profiles.approved = true
  ),
  upserted_items as (
    insert into public.equipment_items (
      category,
      group_name,
      name,
      code,
      sort_order,
      is_active,
      metadata
    )
    select
      'eng_set',
      'ENG SET',
      concat('ENG SET - ', target_profiles.name),
      concat('eng-set-', target_profiles.id::text),
      30000 + row_number() over (order by target_profiles.name),
      true,
      jsonb_build_object('target_profile_id', target_profiles.id::text, 'target_profile_name', target_profiles.name)
    from target_profiles
    on conflict (code) do update
    set
      name = excluded.name,
      is_active = true,
      metadata = case
        when coalesce(public.equipment_items.metadata ->> 'is_under_repair', 'false') = 'true'
          then excluded.metadata || jsonb_build_object('is_under_repair', true)
        else excluded.metadata
      end,
      updated_at = timezone('utc', now())
    returning id
  )
  select array_agg(id)
  into v_item_ids
  from upserted_items;

  return public.borrow_equipment_items(v_item_ids, 'eng_set');
end;
$$;

create or replace function public.set_equipment_items_repair_status(
  p_equipment_item_ids uuid[],
  p_is_under_repair boolean default true
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := timezone('utc', now());
  v_requested_count integer;
  v_updated_count integer := 0;
  v_is_under_repair boolean := coalesce(p_is_under_repair, true);
begin
  if v_user_id is null then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  if public.current_profile_approved() is distinct from true
     or public.current_profile_role() not in ('desk', 'admin', 'team_lead') then
    raise exception '장비 수리 처리 권한이 없습니다.';
  end if;

  select count(distinct item_id)
  into v_requested_count
  from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id;

  if coalesce(v_requested_count, 0) = 0 then
    raise exception '수리 처리할 장비를 선택해 주세요.';
  end if;

  if v_is_under_repair and exists (
    select 1
    from public.equipment_loan_items
    where equipment_item_id in (
      select distinct item_id
      from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id
    )
      and status = 'borrowed'
  ) then
    raise exception '대여중인 장비는 수리 처리할 수 없습니다.';
  end if;

  with requested_items as (
    select distinct item_id
    from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id
  ),
  updated_items as (
    update public.equipment_items
    set
      metadata = jsonb_set(
        jsonb_set(
          case
            when v_is_under_repair
              then jsonb_set(coalesce(metadata, '{}'::jsonb), '{is_under_repair}', 'true'::jsonb, true)
            else coalesce(metadata, '{}'::jsonb) - 'is_under_repair'
          end,
          '{repair_updated_by}',
          to_jsonb(v_user_id::text),
          true
        ),
        '{repair_updated_at}',
        to_jsonb(v_now::text),
        true
      ),
      updated_at = v_now
    where id in (select item_id from requested_items)
      and is_active = true
    returning id
  )
  select count(*)
  into v_updated_count
  from updated_items;

  if v_updated_count <> v_requested_count then
    raise exception '수리 처리할 수 없는 장비가 포함되어 있습니다.';
  end if;

  return coalesce(v_updated_count, 0);
end;
$$;

create or replace function public.return_equipment_loan_items(
  p_loan_item_ids uuid[]
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := timezone('utc', now());
  v_returned_count integer := 0;
  v_loan_ids uuid[] := array[]::uuid[];
  v_returned_item_ids uuid[] := array[]::uuid[];
begin
  if v_user_id is null then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  if public.current_profile_approved() is distinct from true
     or public.current_profile_role() = 'observer' then
    raise exception '장비 반납 권한이 없습니다.';
  end if;

  with requested_items as (
    select distinct loan_item_id
    from unnest(coalesce(p_loan_item_ids, array[]::uuid[])) as loan_item_id
  ),
  updated_items as (
    update public.equipment_loan_items
    set
      status = 'returned',
      returned_at = v_now
    from public.equipment_loans
    where equipment_loan_items.loan_id = equipment_loans.id
      and equipment_loan_items.id in (select loan_item_id from requested_items)
      and equipment_loan_items.status = 'borrowed'
      and (
        equipment_loans.borrower_profile_id = v_user_id
        or public.current_profile_role() in ('desk', 'admin', 'team_lead')
      )
    returning equipment_loan_items.loan_id, equipment_loan_items.equipment_item_id
  )
  select
    count(*),
    coalesce(array_agg(distinct loan_id), array[]::uuid[]),
    coalesce(array_agg(distinct equipment_item_id), array[]::uuid[])
  into v_returned_count, v_loan_ids, v_returned_item_ids
  from updated_items;

  update public.equipment_loans
  set
    status = 'returned',
    returned_at = v_now
  where id = any(v_loan_ids)
    and not exists (
      select 1
      from public.equipment_loan_items
      where equipment_loan_items.loan_id = equipment_loans.id
        and equipment_loan_items.status = 'borrowed'
    );

  delete from public.live_equipment_status_board
  where equipment_item_id = any(v_returned_item_ids);

  return coalesce(v_returned_count, 0);
end;
$$;

revoke execute on function public.borrow_equipment_items(uuid[], text, text, text, text, text, text) from public, anon;
revoke execute on function public.borrow_eng_sets(uuid[]) from public, anon;
revoke execute on function public.set_equipment_items_repair_status(uuid[], boolean) from public, anon;
revoke execute on function public.return_equipment_loan_items(uuid[]) from public, anon;
grant execute on function public.borrow_equipment_items(uuid[], text, text, text, text, text, text) to authenticated;
grant execute on function public.borrow_eng_sets(uuid[]) to authenticated;
grant execute on function public.set_equipment_items_repair_status(uuid[], boolean) to authenticated;
grant execute on function public.return_equipment_loan_items(uuid[]) to authenticated;

with seed(category, group_name, name, code, sort_order, metadata) as (
  values
    ('camera_lens', '5D 바디', 'mark2-1', 'camera-5d-body-mark2-1', 1011, '{"family":"5D","kind":"body"}'::jsonb),
    ('camera_lens', '5D 바디', 'mark2-2', 'camera-5d-body-mark2-2', 1012, '{"family":"5D","kind":"body"}'::jsonb),
    ('camera_lens', '5D 바디', 'mark4-1', 'camera-5d-body-mark4-1', 1013, '{"family":"5D","kind":"body"}'::jsonb),
    ('camera_lens', '5D 바디', 'mark4-2', 'camera-5d-body-mark4-2', 1014, '{"family":"5D","kind":"body"}'::jsonb),
    ('camera_lens', '5D 렌즈', '16-35mm 1번', 'camera-5d-lens-16-35mm-01', 1111, '{"family":"5D","kind":"lens","variant_parent":"16-35mm","variant_label":"1번"}'::jsonb),
    ('camera_lens', '5D 렌즈', '16-35mm 2번', 'camera-5d-lens-16-35mm-02', 1112, '{"family":"5D","kind":"lens","variant_parent":"16-35mm","variant_label":"2번"}'::jsonb),
    ('camera_lens', '5D 렌즈', '70-200mm 1번', 'camera-5d-lens-70-200mm-01', 1121, '{"family":"5D","kind":"lens","variant_parent":"70-200mm","variant_label":"1번"}'::jsonb),
    ('camera_lens', '5D 렌즈', '70-200mm 2번', 'camera-5d-lens-70-200mm-02', 1122, '{"family":"5D","kind":"lens","variant_parent":"70-200mm","variant_label":"2번"}'::jsonb),
    ('camera_lens', '5D 렌즈', '100mm', 'camera-5d-lens-100mm', 1140, '{"family":"5D","kind":"lens"}'::jsonb),
    ('camera_lens', '5D 렌즈', '24-70mm 1번', 'camera-5d-lens-24-70mm-01', 1161, '{"family":"5D","kind":"lens","variant_parent":"24-70mm","variant_label":"1번"}'::jsonb),
    ('camera_lens', '5D 렌즈', '24-70mm 2번', 'camera-5d-lens-24-70mm-02', 1162, '{"family":"5D","kind":"lens","variant_parent":"24-70mm","variant_label":"2번"}'::jsonb),
    ('camera_lens', '5D 렌즈', 'Ts-e 24mm 1번', 'camera-5d-lens-ts-e-24mm-01', 1171, '{"family":"5D","kind":"lens","variant_parent":"Ts-e 24mm","variant_label":"1번"}'::jsonb),
    ('camera_lens', '5D 렌즈', 'Ts-e 24mm 2번', 'camera-5d-lens-ts-e-24mm-02', 1172, '{"family":"5D","kind":"lens","variant_parent":"Ts-e 24mm","variant_label":"2번"}'::jsonb),
    ('camera_lens', 'GH4 바디', 'gh4-1', 'camera-gh4-body-1', 2011, '{"family":"GH4","kind":"body"}'::jsonb),
    ('camera_lens', 'GH4 바디', 'gh4-2', 'camera-gh4-body-2', 2012, '{"family":"GH4","kind":"body"}'::jsonb),
    ('camera_lens', 'GH4 렌즈', '7-14mm', 'camera-gh4-lens-7-14mm', 2111, '{"family":"GH4","kind":"lens"}'::jsonb),
    ('camera_lens', 'GH4 렌즈', '14mm', 'camera-gh4-lens-14mm', 2130, '{"family":"GH4","kind":"lens"}'::jsonb),
    ('camera_lens', 'GH4 렌즈', '35-100mm', 'camera-gh4-lens-35-100mm', 2140, '{"family":"GH4","kind":"lens"}'::jsonb),
    ('camera_lens', 'GH4 렌즈', '12-35mm 1번', 'camera-gh4-lens-12-35mm-01', 2151, '{"family":"GH4","kind":"lens","variant_parent":"12-35mm","variant_label":"1번"}'::jsonb),
    ('camera_lens', 'GH4 렌즈', '12-35mm 2번', 'camera-gh4-lens-12-35mm-02', 2152, '{"family":"GH4","kind":"lens","variant_parent":"12-35mm","variant_label":"2번"}'::jsonb),
    ('camera_lens', 'FX3 바디', 'fx3-1', 'camera-fx3-body-1', 3011, '{"family":"FX3","kind":"body"}'::jsonb),
    ('camera_lens', 'FX3 바디', 'fx3-2', 'camera-fx3-body-2', 3012, '{"family":"FX3","kind":"body"}'::jsonb),
    ('camera_lens', 'FX3 렌즈', '24-240mm 1번', 'camera-fx3-lens-24-240mm-01', 3111, '{"family":"FX3","kind":"lens","variant_parent":"24-240mm","variant_label":"1번"}'::jsonb),
    ('camera_lens', 'FX3 렌즈', '24-240mm 2번', 'camera-fx3-lens-24-240mm-02', 3112, '{"family":"FX3","kind":"lens","variant_parent":"24-240mm","variant_label":"2번"}'::jsonb),
    ('camera_lens', 'FX3 렌즈', '24-105mm', 'camera-fx3-lens-24-105mm-01', 3121, '{"family":"FX3","kind":"lens"}'::jsonb),
    ('camera_lens', 'FX3 렌즈', '24-70mm', 'camera-fx3-lens-24-70mm', 3130, '{"family":"FX3","kind":"lens"}'::jsonb),
    ('camera_lens', 'FX3 렌즈', '70-200mm', 'camera-fx3-lens-70-200mm', 3140, '{"family":"FX3","kind":"lens"}'::jsonb),
    ('camera_lens', 'FX3 렌즈', '28-300mm', 'camera-fx3-lens-28-300mm', 3150, '{"family":"FX3","kind":"lens"}'::jsonb),
    ('camera_lens', '단독 카메라', 'rx100', 'camera-standalone-rx100-01', 4018, '{"family":"standalone","kind":"camera"}'::jsonb),
    ('camera_lens', '단독 카메라', '기타 장비', 'camera-standalone-etc', 4090, '{"family":"standalone","kind":"etc"}'::jsonb),
    ('camera_lens', '드론', '매빅2 프로', 'camera-drone-mavic-2-pro', 4604, '{"family":"drone","kind":"drone"}'::jsonb),
    ('camera_lens', '드론', '매빅 에어', 'camera-drone-mavic-air', 4605, '{"family":"drone","kind":"drone"}'::jsonb),
    ('camera_lens', 'ENG렌즈', '망원렌즈', 'camera-eng-lens-telephoto', 4701, '{"family":"ENG","kind":"lens"}'::jsonb),
    ('camera_lens', 'ENG렌즈', '와이드렌즈 1번', 'camera-eng-lens-wide-01', 4702, '{"family":"ENG","kind":"lens","variant_parent":"와이드렌즈","variant_label":"1번"}'::jsonb),
    ('camera_lens', 'ENG렌즈', '와이드렌즈 2번', 'camera-eng-lens-wide-02', 4703, '{"family":"ENG","kind":"lens","variant_parent":"와이드렌즈","variant_label":"2번"}'::jsonb),
    ('camera_lens', 'ENG렌즈', '와이드 컨버터', 'camera-eng-lens-wide-converter', 4704, '{"family":"ENG","kind":"lens"}'::jsonb),
    ('camera_lens', 'ENG렌즈', '어안', 'camera-eng-lens-fisheye', 4705, '{"family":"ENG","kind":"lens"}'::jsonb),
    ('live', '기타 라이브장비', 'tvu 배터리', 'live-tvu-battery', 2004, '{"kind":"tvu_battery"}'::jsonb)
  union all
  select
    'live',
    '기타 라이브장비',
    concat('VC300 ', n, '번'),
    concat('live-vc300-', lpad(n::text, 2, '0')),
    2004 + n,
    '{"kind":"vc300"}'::jsonb
  from generate_series(1, 4) as n
  union all
  select 'camera_lens', '5D 배터리', concat('5D 배터리 ', n, '번'), concat('camera-5d-battery-', lpad(n::text, 2, '0')), 1200 + n, '{"family":"5D","kind":"battery"}'::jsonb
  from generate_series(1, 10) as n
  union all
  select 'camera_lens', 'GH4 배터리', concat('GH4 배터리 ', n, '번'), concat('camera-gh4-battery-', lpad(n::text, 2, '0')), 2200 + n, '{"family":"GH4","kind":"battery"}'::jsonb
  from generate_series(1, 10) as n
  union all
  select 'camera_lens', 'FX3 배터리', concat('FX3 배터리 ', n, '번'), concat('camera-fx3-battery-', lpad(n::text, 2, '0')), 3200 + n, '{"family":"FX3","kind":"battery"}'::jsonb
  from generate_series(1, 10) as n
  union all
  select 'camera_lens', '단독 카메라', concat('z-90 ', n, '번'), concat('camera-standalone-z-90-', lpad(n::text, 2, '0')), 4000 + n, '{"family":"standalone","kind":"camera"}'::jsonb
  from generate_series(1, 4) as n
  union all
  select 'camera_lens', '단독 카메라', concat('ax40 ', n, '번'), concat('camera-standalone-ax40-', lpad(n::text, 2, '0')), 4010 + n, '{"family":"standalone","kind":"camera"}'::jsonb
  from generate_series(1, 2) as n
  union all
  select
    'camera_lens',
    '단독 카메라',
    concat('오스모 ', n, '번'),
    case when n = 1 then 'camera-standalone-osmo' else concat('camera-standalone-osmo-', lpad(n::text, 2, '0')) end,
    4019 + n,
    '{"family":"standalone","kind":"camera","variant_parent":"오스모"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 4) as n
  union all
  select
    'camera_lens',
    '단독 카메라',
    concat('360 ', n, '번'),
    case when n = 1 then 'camera-standalone-360' else concat('camera-standalone-360-', lpad(n::text, 2, '0')) end,
    4029 + n,
    '{"family":"standalone","kind":"camera","variant_parent":"360"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 2) as n
  union all
  select
    'camera_lens',
    '단독 카메라',
    concat('공용와이어리스 ', n, '번'),
    case when n = 1 then 'camera-standalone-wireless' else concat('camera-standalone-wireless-', lpad(n::text, 2, '0')) end,
    4039 + n,
    '{"family":"standalone","kind":"audio","for":"z-90","variant_parent":"공용와이어리스"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 4) as n
  union all
  select
    'camera_lens',
    '단독 카메라',
    concat('dji마이크 ', n, '번'),
    case when n = 1 then 'camera-standalone-dji-mic' else concat('camera-standalone-dji-mic-', lpad(n::text, 2, '0')) end,
    4049 + n,
    '{"family":"standalone","kind":"audio","variant_parent":"dji마이크"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 2) as n
  union all
  select
    'camera_lens',
    '단독 카메라',
    concat('c타입 마이크 ', n, '번'),
    case when n = 1 then 'camera-standalone-c-type-mic' else concat('camera-standalone-c-type-mic-', lpad(n::text, 2, '0')) end,
    4059 + n,
    '{"family":"standalone","kind":"audio","variant_parent":"c타입 마이크"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 10) as n
  union all
  select 'camera_lens', 'z-90 배터리', concat('z-90 배터리 ', n, '번'), concat('camera-z-90-battery-', lpad(n::text, 2, '0')), 4100 + n, '{"family":"standalone","kind":"battery","for":"z-90"}'::jsonb
  from generate_series(1, 10) as n
  union all
  select 'camera_lens', 'ax40 배터리', concat('ax40 배터리 ', n, '번'), concat('camera-ax40-battery-', lpad(n::text, 2, '0')), 4200 + n, '{"family":"standalone","kind":"battery","for":"ax40"}'::jsonb
  from generate_series(1, 10) as n
  union all
  select 'camera_lens', 'rx100 배터리', concat('rx100 배터리 ', n, '번'), concat('camera-rx100-battery-', lpad(n::text, 2, '0')), 4300 + n, '{"family":"standalone","kind":"battery","for":"rx100"}'::jsonb
  from generate_series(1, 10) as n
  union all
  select 'camera_lens', '고프로 배터리', concat('고프로 배터리 ', n, '번'), concat('camera-gopro-battery-', lpad(n::text, 2, '0')), 4400 + n, '{"family":"standalone","kind":"battery","for":"gopro"}'::jsonb
  from generate_series(1, 10) as n
  union all
  select 'camera_lens', '오스모 배터리', concat('오스모 배터리 ', n, '번'), concat('camera-osmo-battery-', lpad(n::text, 2, '0')), 4500 + n, '{"family":"standalone","kind":"battery","for":"osmo"}'::jsonb
  from generate_series(1, 10) as n
  union all
  select
    'camera_lens',
    '단독 카메라',
    concat('탑포드 ', n, '번'),
    case when n = 1 then 'camera-standalone-topod' else concat('camera-standalone-topod-', lpad(n::text, 2, '0')) end,
    4090 + n,
    '{"family":"standalone","kind":"accessory","for":"etc","variant_parent":"탑포드"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 3) as n
  union all
  select
    'light',
    '조명',
    concat('400X ', n, '번'),
    case when n = 1 then 'light-400x' else concat('light-400x-', lpad(n::text, 2, '0')) end,
    99 + n,
    '{"family":"light","kind":"400X","variant_parent":"400X"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 2) as n
  union all
  select
    'light',
    '조명',
    concat('스텔라 ', n, '번'),
    case when n = 1 then 'light-stella' else concat('light-stella-', lpad(n::text, 2, '0')) end,
    109 + n,
    '{"family":"light","kind":"stella","variant_parent":"스텔라"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 2) as n
  union all
  select
    'light',
    '조명',
    concat('EX600U ', n, '번'),
    case when n = 1 then 'light-panel' else concat('light-ex600u-', lpad(n::text, 2, '0')) end,
    119 + n,
    '{"family":"light","kind":"EX600U","variant_parent":"EX600U"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 2) as n
  union all
  select
    'light',
    '조명',
    concat('LC500 ', n, '번'),
    case when n = 1 then 'light-lc500' else concat('light-lc500-', lpad(n::text, 2, '0')) end,
    124 + n,
    '{"family":"light","kind":"LC500","variant_parent":"LC500"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 3) as n
  union all
  select
    'light',
    '조명',
    concat('프라임 ', n, '번'),
    case when n = 1 then 'light-prime' else concat('light-prime-', lpad(n::text, 2, '0')) end,
    129 + n,
    '{"family":"light","kind":"prime","variant_parent":"프라임"}'::jsonb || jsonb_build_object('variant_label', concat(n, '번'))
  from generate_series(1, 8) as n
  union all
  select 'eng_set', '공용 ENG', concat('공용ENG', shared_no), concat('eng-set-shared-', shared_no), shared_no, '{"kind":"shared_eng_set"}'::jsonb
  from generate_series(1, 3) as shared_no
  union all
  select
    'live',
    '기타 라이브장비',
    concat('핀마이크 ', n, '번'),
    case when n = 1 then 'live-pin-mic' else concat('live-pin-mic-', lpad(n::text, 2, '0')) end,
    2010 + n,
    '{"kind":"pin_mic"}'::jsonb
  from generate_series(1, 10) as n
  union all
  select
    'live',
    '기타 라이브장비',
    concat('분배기 ', n, '번'),
    case when n = 1 then 'live-distributor' else concat('live-distributor-', lpad(n::text, 2, '0')) end,
    2030 + n,
    '{"kind":"distributor"}'::jsonb
  from generate_series(1, 7) as n
  union all
  select
    'live',
    'TVU',
    concat('TVU-', tvu_no),
    concat('live-tvu-', tvu_no),
    1000 + row_number() over (order by display_order),
    case
      when tvu_no between 15 and 19 then '{"kind":"tvu","network":"global"}'::jsonb
      else '{"kind":"tvu"}'::jsonb
    end
  from (
    values
      (1, 1), (2, 2), (3, 3), (4, 4), (5, 5), (6, 6),
      (14, 14), (15, 15), (16, 16), (17, 17), (18, 18), (19, 19)
  ) as tvu(tvu_no, display_order)
)
insert into public.equipment_items (
  category,
  group_name,
  name,
  code,
  sort_order,
  metadata
)
select
  category,
  group_name,
  name,
  code,
  sort_order,
  metadata
from seed
on conflict (code) do update
set
  category = excluded.category,
  group_name = excluded.group_name,
  name = excluded.name,
  sort_order = excluded.sort_order,
  is_active = true,
  metadata = case
    when coalesce(public.equipment_items.metadata ->> 'is_under_repair', 'false') = 'true'
      then excluded.metadata || jsonb_build_object('is_under_repair', true)
    else excluded.metadata
  end,
  updated_at = timezone('utc', now());

update public.equipment_items
set
  is_active = false,
  updated_at = timezone('utc', now())
where code in (
  'camera-5d-lens-24-105mm',
  'camera-5d-lens-16-35mm',
  'camera-5d-lens-70-200mm',
  'camera-5d-lens-28-300mm',
  'camera-5d-lens-24-70mm',
  'camera-5d-lens-ts-e-24mm',
  'camera-5d-lens-macro',
  'camera-fx3-lens-24-105mm-02',
  'camera-gh4-lens-24-105mm',
  'camera-gh4-lens-12-35mm',
  'camera-standalone-ax40-03',
  'camera-standalone-gopro',
  'camera-drone-dji-s-1000',
  'camera-drone-inspiper-1',
  'camera-drone-inspiper-2',
  'live-cubotec',
  'live-bnc-cable'
)
or code like 'camera-gopro-battery-%';

with rental_seed as (
  select
    'live'::text as category,
    'TVU'::text as group_name,
    concat('TVU-', tvu_no)::text as name,
    concat('live-rental-tvu-', tvu_no)::text as code,
    (1100 + tvu_no)::integer as sort_order,
    jsonb_build_object(
      'kind', 'tvu',
      'rental', true,
      'rental_id', concat('TVU-', tvu_no),
      'rental_number', tvu_no
    ) as metadata
  from generate_series(21, 40) as tvu_no
)
insert into public.equipment_items (
  category,
  group_name,
  name,
  code,
  sort_order,
  is_active,
  metadata
)
select
  category,
  group_name,
  name,
  code,
  sort_order,
  false,
  metadata
from rental_seed
on conflict (code) do update
set
  category = excluded.category,
  group_name = excluded.group_name,
  name = case
    when coalesce(public.equipment_items.metadata ->> 'rental_custom_name', 'false') = 'true'
      then public.equipment_items.name
    else excluded.name
  end,
  sort_order = excluded.sort_order,
  is_active = public.equipment_items.is_active,
  metadata = coalesce(public.equipment_items.metadata, '{}'::jsonb) || excluded.metadata,
  updated_at = timezone('utc', now());

with regional_seed as (
  select
    'live'::text as category,
    'TVU'::text as group_name,
    concat('TVU-', tvu_no)::text as name,
    concat('live-regional-tvu-', tvu_no)::text as code,
    (1060 + display_order)::integer as sort_order,
    jsonb_build_object(
      'kind', 'tvu',
      'regional_transmission', true,
      'regional_id', concat('TVU-', tvu_no),
      'regional_number', tvu_no,
      'borrowable', false
    ) as metadata
  from (
    values
      (7, 1),
      (8, 2),
      (9, 3),
      (10, 4),
      (11, 5),
      (12, 6),
      (13, 7),
      (61, 8)
  ) as tvu(tvu_no, display_order)
)
insert into public.equipment_items (
  category,
  group_name,
  name,
  code,
  sort_order,
  is_active,
  metadata
)
select
  category,
  group_name,
  name,
  code,
  sort_order,
  true,
  metadata
from regional_seed
on conflict (code) do update
set
  category = excluded.category,
  group_name = excluded.group_name,
  name = excluded.name,
  sort_order = excluded.sort_order,
  is_active = true,
  metadata = coalesce(public.equipment_items.metadata, '{}'::jsonb) || excluded.metadata,
  updated_at = timezone('utc', now());

create or replace function public.set_rental_tvu_items_active(
  p_equipment_item_ids uuid[],
  p_is_active boolean default true
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := timezone('utc', now());
  v_requested_count integer;
  v_rental_count integer;
  v_updated_count integer := 0;
  v_is_active boolean := coalesce(p_is_active, true);
begin
  if v_user_id is null then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  if public.current_profile_approved() is distinct from true
     or public.current_profile_role() not in ('desk', 'team_lead', 'admin') then
    raise exception '임대 장비 관리 권한이 없습니다.';
  end if;

  select count(distinct item_id)
  into v_requested_count
  from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id;

  if coalesce(v_requested_count, 0) = 0 then
    raise exception '변경할 임대 장비를 선택해 주세요.';
  end if;

  select count(*)
  into v_rental_count
  from public.equipment_items
  where id in (
    select distinct item_id
    from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id
  )
    and category = 'live'
    and group_name = 'TVU'
    and coalesce(metadata ->> 'rental', 'false') = 'true';

  if v_rental_count <> v_requested_count then
    raise exception '임대 TVU 장비만 변경할 수 있습니다.';
  end if;

  if v_is_active = false and exists (
    select 1
    from public.equipment_loan_items
    where equipment_item_id in (
      select distinct item_id
      from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id
    )
      and status = 'borrowed'
  ) then
    raise exception '대여중인 임대 장비는 비활성화할 수 없습니다.';
  end if;

  with requested_items as (
    select distinct item_id
    from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id
  ),
  updated_items as (
    update public.equipment_items
    set
      is_active = v_is_active,
      metadata = jsonb_set(
        jsonb_set(
          coalesce(metadata, '{}'::jsonb),
          '{rental_updated_by}',
          to_jsonb(v_user_id::text),
          true
        ),
        '{rental_updated_at}',
        to_jsonb(v_now::text),
        true
      ),
      updated_at = v_now
    where id in (select item_id from requested_items)
      and category = 'live'
      and group_name = 'TVU'
      and coalesce(metadata ->> 'rental', 'false') = 'true'
    returning id
  )
  select count(*)
  into v_updated_count
  from updated_items;

  if v_updated_count <> v_requested_count then
    raise exception '변경할 수 없는 임대 장비가 포함되어 있습니다.';
  end if;

  if v_is_active = false then
    delete from public.live_equipment_status_board
    where equipment_item_id in (
      select distinct item_id
      from unnest(coalesce(p_equipment_item_ids, array[]::uuid[])) as item_id
    );
  end if;

  return coalesce(v_updated_count, 0);
end;
$$;

create or replace function public.rename_rental_tvu_item(
  p_equipment_item_id uuid,
  p_name text
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := timezone('utc', now());
  v_name text := nullif(trim(coalesce(p_name, '')), '');
  v_updated_count integer := 0;
begin
  if v_user_id is null then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  if public.current_profile_approved() is distinct from true
     or public.current_profile_role() not in ('desk', 'team_lead', 'admin') then
    raise exception '임대 장비 관리 권한이 없습니다.';
  end if;

  if p_equipment_item_id is null then
    raise exception '이름을 수정할 임대 장비를 선택해 주세요.';
  end if;

  if v_name is null then
    raise exception '임대 장비 이름을 입력해 주세요.';
  end if;

  if char_length(v_name) > 80 then
    raise exception '임대 장비 이름은 80자 이내로 입력해 주세요.';
  end if;

  update public.equipment_items
  set
    name = v_name,
    metadata = jsonb_set(
      jsonb_set(
        jsonb_set(
          coalesce(metadata, '{}'::jsonb),
          '{rental_custom_name}',
          'true'::jsonb,
          true
        ),
        '{rental_updated_by}',
        to_jsonb(v_user_id::text),
        true
      ),
      '{rental_updated_at}',
      to_jsonb(v_now::text),
      true
    ),
    updated_at = v_now
  where id = p_equipment_item_id
    and category = 'live'
    and group_name = 'TVU'
    and coalesce(metadata ->> 'rental', 'false') = 'true';

  get diagnostics v_updated_count = row_count;

  if v_updated_count = 0 then
    raise exception '이름을 수정할 임대 TVU 장비를 찾을 수 없습니다.';
  end if;

  return v_updated_count;
end;
$$;

create or replace function public.set_tvu_grid_status(
  p_equipment_item_id uuid,
  p_is_grid boolean default true
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := timezone('utc', now());
  v_is_grid boolean := coalesce(p_is_grid, false);
  v_updated_count integer := 0;
begin
  if v_user_id is null then
    raise exception '승인된 로그인 세션이 필요합니다.';
  end if;

  if public.current_profile_approved() is distinct from true
     or public.current_profile_role() not in ('desk', 'team_lead', 'admin') then
    raise exception 'TVU Grid 표시 변경 권한이 없습니다.';
  end if;

  if p_equipment_item_id is null then
    raise exception 'Grid 표시를 변경할 TVU 장비를 선택해 주세요.';
  end if;

  update public.equipment_items
  set
    metadata = case
      when v_is_grid then
        jsonb_set(
          jsonb_set(
            jsonb_set(
              coalesce(metadata, '{}'::jsonb),
              '{grid}',
              'true'::jsonb,
              true
            ),
            '{grid_updated_by}',
            to_jsonb(v_user_id::text),
            true
          ),
          '{grid_updated_at}',
          to_jsonb(v_now::text),
          true
        )
      else
        jsonb_set(
          jsonb_set(
            coalesce(metadata, '{}'::jsonb) - 'grid',
            '{grid_updated_by}',
            to_jsonb(v_user_id::text),
            true
          ),
          '{grid_updated_at}',
          to_jsonb(v_now::text),
          true
        )
      end,
    updated_at = v_now
  where id = p_equipment_item_id
    and category = 'live'
    and group_name = 'TVU';

  get diagnostics v_updated_count = row_count;

  if v_updated_count = 0 then
    raise exception 'Grid 표시를 변경할 TVU 장비를 찾을 수 없습니다.';
  end if;

  return v_is_grid;
end;
$$;

revoke all on function public.set_rental_tvu_items_active(uuid[], boolean) from public;
revoke all on function public.rename_rental_tvu_item(uuid, text) from public;
revoke all on function public.set_tvu_grid_status(uuid, boolean) from public;
grant execute on function public.set_rental_tvu_items_active(uuid[], boolean) to authenticated;
grant execute on function public.rename_rental_tvu_item(uuid, text) to authenticated;
grant execute on function public.set_tvu_grid_status(uuid, boolean) to authenticated;

create table if not exists public.election_events (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  election_date date not null,
  status text not null default 'draft',
  published_at timestamptz,
  published_by uuid references public.profiles (id) on delete set null,
  closed_at timestamptz,
  closed_by uuid references public.profiles (id) on delete set null,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint election_events_status_check check (status in ('draft', 'published', 'closed'))
);

create table if not exists public.election_points (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.election_events (id) on delete cascade,
  sort_order integer not null default 0,
  region text,
  place text,
  pool_video text,
  equipment_name text,
  equipment_type text,
  trs text,
  camera_staff_name text,
  camera_staff_user_id uuid references public.profiles (id) on delete set null,
  camera_staff_name_pm text,
  camera_staff_user_id_pm uuid references public.profiles (id) on delete set null,
  audio_staff_name text,
  audio_staff_user_id uuid references public.profiles (id) on delete set null,
  audio_staff_name_pm text,
  reporter_name text,
  reporter_user_id uuid references public.profiles (id) on delete set null,
  reporter_name_pm text,
  live_time text,
  live_time_pm text,
  address text,
  note text,
  live_position text,
  lan text,
  lighting text,
  region_color text,
  cell_colors jsonb not null default '{}'::jsonb,
  is_active boolean not null default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

alter table public.election_points
  add column if not exists camera_staff_name_pm text,
  add column if not exists camera_staff_user_id_pm uuid references public.profiles (id) on delete set null,
  add column if not exists audio_staff_name_pm text,
  add column if not exists reporter_name_pm text,
  add column if not exists live_time_pm text,
  add column if not exists lan text,
  add column if not exists region_color text,
  add column if not exists cell_colors jsonb not null default '{}'::jsonb;

create unique index if not exists election_events_single_open_idx
on public.election_events ((true))
where status in ('draft', 'published');

create index if not exists election_events_status_date_idx
on public.election_events (status, election_date);

create index if not exists election_points_event_sort_idx
on public.election_points (event_id, sort_order);

create index if not exists election_points_camera_staff_user_idx
on public.election_points (camera_staff_user_id)
where camera_staff_user_id is not null;

create index if not exists election_points_camera_staff_user_pm_idx
on public.election_points (camera_staff_user_id_pm)
where camera_staff_user_id_pm is not null;

drop trigger if exists set_election_events_updated_at on public.election_events;
create trigger set_election_events_updated_at
before update on public.election_events
for each row
execute function public.set_updated_at();

drop trigger if exists set_election_points_updated_at on public.election_points;
create trigger set_election_points_updated_at
before update on public.election_points
for each row
execute function public.set_updated_at();

alter table public.election_events enable row level security;
alter table public.election_points enable row level security;

drop policy if exists "election_events_select_desk_or_published" on public.election_events;
create policy "election_events_select_desk_or_published"
on public.election_events
for select
to authenticated
using (
  (
    public.current_profile_role() in ('desk', 'team_lead', 'admin')
    and public.current_profile_approved() = true
  )
  or (
    status in ('published', 'closed')
    and public.current_profile_approved() = true
  )
);

drop policy if exists "election_events_select_anon_published" on public.election_events;
create policy "election_events_select_anon_published"
on public.election_events
for select
to anon
using (status = 'published');

drop policy if exists "election_events_insert_desk" on public.election_events;
create policy "election_events_insert_desk"
on public.election_events
for insert
to authenticated
with check (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
);

drop policy if exists "election_events_update_desk" on public.election_events;
create policy "election_events_update_desk"
on public.election_events
for update
to authenticated
using (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
);

drop policy if exists "election_events_delete_desk" on public.election_events;
create policy "election_events_delete_desk"
on public.election_events
for delete
to authenticated
using (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
);

drop policy if exists "election_points_select_desk_or_published" on public.election_points;
create policy "election_points_select_desk_or_published"
on public.election_points
for select
to authenticated
using (
  (
    public.current_profile_role() in ('desk', 'team_lead', 'admin')
    and public.current_profile_approved() = true
  )
  or (
    public.current_profile_approved() = true
    and exists (
      select 1
      from public.election_events e
      where e.id = election_points.event_id
        and e.status in ('published', 'closed')
    )
  )
);

drop policy if exists "election_points_select_anon_published" on public.election_points;
create policy "election_points_select_anon_published"
on public.election_points
for select
to anon
using (
  is_active = true
  and exists (
    select 1
    from public.election_events e
    where e.id = election_points.event_id
      and e.status = 'published'
  )
);

drop policy if exists "election_points_insert_desk" on public.election_points;
create policy "election_points_insert_desk"
on public.election_points
for insert
to authenticated
with check (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
);

drop policy if exists "election_points_update_desk" on public.election_points;
create policy "election_points_update_desk"
on public.election_points
for update
to authenticated
using (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
)
with check (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
);

drop policy if exists "election_points_delete_desk" on public.election_points;
create policy "election_points_delete_desk"
on public.election_points
for delete
to authenticated
using (
  public.current_profile_role() in ('desk', 'team_lead', 'admin')
  and public.current_profile_approved() = true
);

grant select, insert, update, delete on public.election_events to authenticated;
grant select, insert, update, delete on public.election_points to authenticated;

create or replace function public.get_home_current_trips(p_start_date date, p_end_date date)
returns jsonb
language sql
security definer
set search_path = public
as $$
  with recursive
  bounds as (
    select
      least(p_start_date, p_end_date) as start_date,
      greatest(p_start_date, p_end_date) as end_date
    where p_start_date is not null
      and p_end_date is not null
      and greatest(p_start_date, p_end_date) <= least(p_start_date, p_end_date) + 4000
  ),
  month_keys as (
    select to_char(month_start::date, 'YYYY-MM') as month_key
    from bounds
    cross join lateral generate_series(
      date_trunc('month', bounds.start_date)::date,
      date_trunc('month', bounds.end_date)::date,
      interval '1 month'
    ) as month_start
  ),
  current_profile as (
    select id
    from public.profiles
    where id = auth.uid()
      and approved = true
  ),
  target_schedule as (
    select schedule_months.month_key, schedule_months.published_state
    from public.schedule_months
    join month_keys on month_keys.month_key = schedule_months.month_key
    where schedule_months.published_state is not null
      and exists (select 1 from current_profile)
  ),
  target_assignment as (
    select team_lead_schedule_assignments.month_key, team_lead_schedule_assignments.entries, team_lead_schedule_assignments.rows
    from public.team_lead_schedule_assignments
    join month_keys on month_keys.month_key = team_lead_schedule_assignments.month_key
  ),
  target_day as (
    select
      target_schedule.month_key,
      day.value as day,
      day.value->>'dateKey' as date_key
    from target_schedule
    cross join bounds
    cross join lateral jsonb_array_elements(coalesce(target_schedule.published_state->'days', '[]'::jsonb)) as day(value)
    where day.value->>'dateKey' between to_char(bounds.start_date, 'YYYY-MM-DD') and to_char(bounds.end_date, 'YYYY-MM-DD')
      and day.value->>'dateKey' like target_schedule.month_key || '-%'
  ),
  base_rows as (
    select
      target_day.month_key,
      target_day.date_key,
      person.name,
      target_day.date_key || '::' || category.key || '::' || (person.ordinality - 1)::text || '::' || person.name as row_key
    from target_day
    cross join lateral jsonb_each(coalesce(target_day.day->'assignments', '{}'::jsonb)) as category(key, value)
    cross join lateral jsonb_array_elements_text(coalesce(category.value, '[]'::jsonb)) with ordinality as person(name, ordinality)
    where category.key not in ('휴가', '제크')
  ),
  added_rows as (
    select
      target_day.month_key,
      target_day.date_key,
      coalesce(added.value->>'name', '') as name,
      target_day.date_key || '::custom::' || coalesce(added.value->>'id', '') as row_key
    from target_day
    left join target_assignment on target_assignment.month_key = target_day.month_key
    cross join lateral jsonb_array_elements(coalesce(target_assignment.rows->target_day.date_key->'addedRows', '[]'::jsonb)) as added(value)
  ),
  visible_rows as (
    select
      visible.name,
      visible.date_key,
      visible.row_key,
      visible.entry,
      coalesce(visible.entry->'schedules', '[]'::jsonb) as schedules,
      row_number() over (partition by visible.name order by visible.date_key, visible.row_key) as rn
    from (
      select
        rows.month_key,
        rows.date_key,
        rows.row_key,
        coalesce(
          target_assignment.rows->rows.date_key->'rowOverrides'->rows.row_key->>'name',
          rows.name
        ) as name,
        target_assignment.entries->rows.row_key as entry,
        target_assignment.rows as assignment_rows
      from (
        select * from base_rows
        union all
        select * from added_rows
      ) rows
      left join target_assignment on target_assignment.month_key = rows.month_key
    ) visible
    where coalesce(visible.name, '') <> ''
      and not (coalesce(visible.assignment_rows->visible.date_key->'deletedRowKeys', '[]'::jsonb) ? visible.row_key)
  ),
  trip_state as (
    select
      v.name,
      v.rn,
      v.date_key,
      v.row_key,
      v.schedules,
      next_active.active_id as active_id,
      next_active.active_label as active_label,
      next_active.active_travel as active_travel,
      trip_for_day.trip_id,
      trip_for_day.trip_label,
      trip_for_day.trip_travel
    from visible_rows v
    cross join lateral (
      select
        case when nullif(v.entry->>'tripTagId', '') is not null and nullif(v.entry->>'tripTagLabel', '') is not null
          then nullif(v.entry->>'tripTagId', '')
          else null
        end as explicit_id,
        case when nullif(v.entry->>'tripTagId', '') is not null and nullif(v.entry->>'tripTagLabel', '') is not null
          then nullif(v.entry->>'tripTagLabel', '')
          else null
        end as explicit_label,
        coalesce(nullif(v.entry->>'travelType', ''), '') as explicit_travel,
        coalesce(nullif(v.entry->>'tripTagPhase', ''), '') as explicit_phase
    ) explicit
    cross join lateral (
      select
        case
          when explicit.explicit_id is not null
            and (explicit.explicit_phase = 'departure' or explicit.explicit_phase = 'ongoing')
            then explicit.explicit_id
          else null
        end as active_id,
        case
          when explicit.explicit_id is not null
            and (explicit.explicit_phase = 'departure' or explicit.explicit_phase = 'ongoing')
            then explicit.explicit_label
          else null
        end as active_label,
        case
          when explicit.explicit_id is not null
            and (explicit.explicit_phase = 'departure' or explicit.explicit_phase = 'ongoing')
            then explicit.explicit_travel
          else null
        end as active_travel
    ) active_before_return
    cross join lateral (
      select
        case
          when explicit.explicit_id is not null and explicit.explicit_travel = '당일출장' then explicit.explicit_id
          when explicit.explicit_id is not null and explicit.explicit_phase in ('departure', 'ongoing') then active_before_return.active_id
          else null
        end as trip_id,
        case
          when explicit.explicit_id is not null and explicit.explicit_travel = '당일출장' then explicit.explicit_label
          when explicit.explicit_id is not null and explicit.explicit_phase in ('departure', 'ongoing') then active_before_return.active_label
          else null
        end as trip_label,
        case
          when explicit.explicit_id is not null and explicit.explicit_travel = '당일출장' then explicit.explicit_travel
          when explicit.explicit_id is not null and explicit.explicit_phase in ('departure', 'ongoing') then active_before_return.active_travel
          else null
        end as trip_travel
    ) trip_for_day
    cross join lateral (
      select
        case
          when explicit.explicit_phase = 'return'
            and active_before_return.active_id is not null
            and explicit.explicit_id = active_before_return.active_id
            then null
          else active_before_return.active_id
        end as active_id,
        case
          when explicit.explicit_phase = 'return'
            and active_before_return.active_id is not null
            and explicit.explicit_id = active_before_return.active_id
            then null
          else active_before_return.active_label
        end as active_label,
        case
          when explicit.explicit_phase = 'return'
            and active_before_return.active_id is not null
            and explicit.explicit_id = active_before_return.active_id
            then null
          else active_before_return.active_travel
        end as active_travel
    ) next_active
    where v.rn = 1

    union all

    select
      v.name,
      v.rn,
      v.date_key,
      v.row_key,
      v.schedules,
      next_active.active_id as active_id,
      next_active.active_label as active_label,
      next_active.active_travel as active_travel,
      trip_for_day.trip_id,
      trip_for_day.trip_label,
      trip_for_day.trip_travel
    from trip_state previous
    join visible_rows v on v.name = previous.name and v.rn = previous.rn + 1
    cross join lateral (
      select
        case when nullif(v.entry->>'tripTagId', '') is not null and nullif(v.entry->>'tripTagLabel', '') is not null
          then nullif(v.entry->>'tripTagId', '')
          else null
        end as explicit_id,
        case when nullif(v.entry->>'tripTagId', '') is not null and nullif(v.entry->>'tripTagLabel', '') is not null
          then nullif(v.entry->>'tripTagLabel', '')
          else null
        end as explicit_label,
        coalesce(nullif(v.entry->>'travelType', ''), previous.active_travel, '') as explicit_travel,
        coalesce(nullif(v.entry->>'tripTagPhase', ''), '') as explicit_phase
    ) explicit
    cross join lateral (
      select
        case
          when explicit.explicit_id is not null
            and (explicit.explicit_phase = 'departure' or (explicit.explicit_phase = 'ongoing' and previous.active_id is null))
            then explicit.explicit_id
          when previous.active_id is not null and explicit.explicit_id = previous.active_id
            then previous.active_id
          else previous.active_id
        end as active_id,
        case
          when explicit.explicit_id is not null
            and (explicit.explicit_phase = 'departure' or (explicit.explicit_phase = 'ongoing' and previous.active_id is null))
            then explicit.explicit_label
          when previous.active_id is not null and explicit.explicit_id = previous.active_id
            then explicit.explicit_label
          else previous.active_label
        end as active_label,
        case
          when explicit.explicit_id is not null
            and (explicit.explicit_phase = 'departure' or (explicit.explicit_phase = 'ongoing' and previous.active_id is null))
            then explicit.explicit_travel
          when previous.active_id is not null and explicit.explicit_id = previous.active_id
            then coalesce(nullif(explicit.explicit_travel, ''), previous.active_travel)
          else previous.active_travel
        end as active_travel
    ) active_before_return
    cross join lateral (
      select
        case
          when explicit.explicit_id is not null and explicit.explicit_travel = '당일출장' then explicit.explicit_id
          when explicit.explicit_id is not null and explicit.explicit_phase in ('departure', 'ongoing') then active_before_return.active_id
          when active_before_return.active_id is not null
            and coalesce(explicit.explicit_id, active_before_return.active_id) = active_before_return.active_id
            then active_before_return.active_id
          else null
        end as trip_id,
        case
          when explicit.explicit_id is not null and explicit.explicit_travel = '당일출장' then explicit.explicit_label
          when explicit.explicit_id is not null and explicit.explicit_phase in ('departure', 'ongoing') then active_before_return.active_label
          when active_before_return.active_id is not null
            and coalesce(explicit.explicit_id, active_before_return.active_id) = active_before_return.active_id
            then active_before_return.active_label
          else null
        end as trip_label,
        case
          when explicit.explicit_id is not null and explicit.explicit_travel = '당일출장' then explicit.explicit_travel
          when explicit.explicit_id is not null and explicit.explicit_phase in ('departure', 'ongoing') then active_before_return.active_travel
          when active_before_return.active_id is not null
            and coalesce(explicit.explicit_id, active_before_return.active_id) = active_before_return.active_id
            then active_before_return.active_travel
          else null
        end as trip_travel
    ) trip_for_day
    cross join lateral (
      select
        case
          when explicit.explicit_phase = 'return'
            and active_before_return.active_id is not null
            and explicit.explicit_id = active_before_return.active_id
            then null
          else active_before_return.active_id
        end as active_id,
        case
          when explicit.explicit_phase = 'return'
            and active_before_return.active_id is not null
            and explicit.explicit_id = active_before_return.active_id
            then null
          else active_before_return.active_label
        end as active_label,
        case
          when explicit.explicit_phase = 'return'
            and active_before_return.active_id is not null
            and explicit.explicit_id = active_before_return.active_id
            then null
          else active_before_return.active_travel
        end as active_travel
    ) next_active
  ),
  trip_groups as (
    select distinct name, trip_id
    from trip_state
    where trip_id is not null
      and coalesce(trip_travel, '') <> ''
  ),
  trip_items as (
    select
      trip_groups.name,
      jsonb_build_object(
        'tripTagId', trip_groups.trip_id,
        'tripTagLabel', coalesce(latest.trip_label, '출장명 없음'),
        'travelType', coalesce(latest.trip_travel, ''),
        'startDateKey', dates.start_date_key,
        'endDateKey', dates.end_date_key,
        'dayCount', dates.day_count,
        'dateKeys', dates.date_keys,
        'duties', '[]'::jsonb,
        'schedules', coalesce(schedules.schedules, '[]'::jsonb)
      ) as item
    from trip_groups
    cross join lateral (
      select
        min(date_key) as start_date_key,
        max(date_key) as end_date_key,
        count(distinct date_key) as day_count,
        coalesce(jsonb_agg(date_key order by date_key), '[]'::jsonb) as date_keys
      from (
        select distinct date_key
        from trip_state
        where name = trip_groups.name
          and trip_id = trip_groups.trip_id
          and coalesce(trip_travel, '') <> ''
      ) distinct_dates
    ) dates
    cross join lateral (
      select trip_label, trip_travel
      from trip_state
      where name = trip_groups.name
        and trip_id = trip_groups.trip_id
        and coalesce(trip_travel, '') <> ''
      order by date_key desc, row_key desc
      limit 1
    ) latest
    cross join lateral (
      select jsonb_agg(schedule_text order by first_date_key, first_row_key, schedule_text) as schedules
      from (
        select
          schedule_text.value as schedule_text,
          min(trip_state.date_key) as first_date_key,
          min(trip_state.row_key) as first_row_key
        from trip_state
        cross join lateral jsonb_array_elements_text(trip_state.schedules) as schedule_text(value)
        where trip_state.name = trip_groups.name
          and trip_state.trip_id = trip_groups.trip_id
          and coalesce(trip_state.trip_travel, '') <> ''
          and schedule_text.value <> ''
        group by schedule_text.value
      ) distinct_schedules
    ) schedules
  ),
  cards as (
    select jsonb_build_object(
      'name', name,
      'items', jsonb_agg(item order by item->>'startDateKey')
    ) as card
    from trip_items
    group by name
  )
  select coalesce(jsonb_agg(card order by card->>'name'), '[]'::jsonb)
  from cards;
$$;

revoke execute on function public.get_home_current_trips(date, date) from public, anon;
grant execute on function public.get_home_current_trips(date, date) to authenticated;

create or replace function public.get_home_current_trips()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select public.get_home_current_trips(
    ((now() at time zone 'Asia/Seoul')::date - 3650),
    ((now() at time zone 'Asia/Seoul')::date + 7)
  );
$$;

revoke execute on function public.get_home_current_trips() from public, anon;
grant execute on function public.get_home_current_trips() to authenticated;

-- Explicit Data API table privileges for Supabase public schema opt-in behavior.
-- RLS policies above still decide which authenticated users can access rows.
revoke all on table public.profiles from anon;
grant select, insert, update, delete on table public.profiles to authenticated, service_role;
revoke all on table public.submissions from anon;
grant select, insert, update, delete on table public.submissions to authenticated, service_role;
revoke all on table public.review_assignments from anon;
grant select, insert, update, delete on table public.review_assignments to authenticated, service_role;
revoke all on table public.reviews from anon;
grant select, insert, update, delete on table public.reviews to authenticated, service_role;
revoke all on table public.schedule_settings from anon;
grant select, insert, update, delete on table public.schedule_settings to authenticated, service_role;
revoke all on table public.portal_user_settings from anon;
grant select, insert, update, delete on table public.portal_user_settings to authenticated, service_role;
revoke all on table public.schedule_months from anon;
grant select, insert, update, delete on table public.schedule_months to authenticated, service_role;
revoke all on table public.schedule_assembly_sync_logs from anon;
grant select, insert, update, delete on table public.schedule_assembly_sync_logs to service_role;
revoke all on table public.schedule_assembly_leave_push_logs from anon;
grant select, insert, update, delete on table public.schedule_assembly_leave_push_logs to service_role;
revoke all on table public.schedule_change_requests from anon;
grant select, insert, update, delete on table public.schedule_change_requests to authenticated, service_role;
revoke all on table public.home_popup_notice_state from anon;
grant select, insert, update, delete on table public.home_popup_notice_state to authenticated, service_role;
revoke all on table public.home_popup_notice_applications from anon;
grant select, insert, update, delete on table public.home_popup_notice_applications to authenticated, service_role;
revoke all on table public.home_notice_poll_votes from anon;
grant select, insert, delete on table public.home_notice_poll_votes to authenticated;
grant select, insert, update, delete on table public.home_notice_poll_votes to service_role;
revoke all on table public.vacation_requests from anon;
grant select, insert, update, delete on table public.vacation_requests to authenticated, service_role;
revoke all on table public.vacation_months from anon;
grant select, insert, update, delete on table public.vacation_months to authenticated, service_role;
revoke all on table public.vacation_settings from anon;
grant select, insert, update, delete on table public.vacation_settings to authenticated, service_role;
revoke all on table public.team_lead_schedule_assignments from anon;
grant select, insert, update, delete on table public.team_lead_schedule_assignments to authenticated, service_role;
revoke all on table public.team_lead_schedule_assignment_backups from anon;
grant select, insert, update, delete on table public.team_lead_schedule_assignment_backups to authenticated, service_role;
revoke all on table public.schedule_partner_entries from anon;
grant select, insert, update on table public.schedule_partner_entries to authenticated;
grant select, insert, update, delete on table public.schedule_partner_entries to service_role;
revoke all on table public.team_lead_schedule_assignment_cell_locks from anon;
grant select, insert, update, delete on table public.team_lead_schedule_assignment_cell_locks to authenticated, service_role;
revoke all on table public.team_lead_state from anon;
grant select, insert, update, delete on table public.team_lead_state to authenticated, service_role;
revoke all on table public.team_lead_final_cut_decision_history from anon;
grant select on table public.team_lead_final_cut_decision_history to authenticated;
grant select, insert, update, delete on table public.team_lead_final_cut_decision_history to service_role;
grant usage, select on sequence public.team_lead_final_cut_decision_history_id_seq to service_role;
revoke all on table public.page_visit_events from anon;
grant select, insert on table public.page_visit_events to authenticated;
grant select, insert, update, delete on table public.page_visit_events to service_role;
revoke all on table public.customer_support_messages from anon;
grant select, insert, update, delete on table public.customer_support_messages to authenticated, service_role;
revoke all on table public.home_news_briefings from anon;
grant select, insert, update, delete on table public.home_news_briefings to authenticated, service_role;
revoke all on table public.portal_celebration_events from anon;
grant select, insert, update, delete on table public.portal_celebration_events to authenticated, service_role;
revoke all on table public.work_manual_webhards from anon;
grant select, insert, update, delete on table public.work_manual_webhards to authenticated, service_role;
revoke all on table public.equipment_items from anon;
grant select, insert, update, delete on table public.equipment_items to authenticated, service_role;
revoke all on table public.equipment_loans from anon;
grant select, insert, update on table public.equipment_loans to authenticated;
grant select, insert, update, delete on table public.equipment_loans to service_role;
revoke all on table public.equipment_loan_items from anon;
grant select, insert, update on table public.equipment_loan_items to authenticated;
grant select, insert, update, delete on table public.equipment_loan_items to service_role;
revoke all on table public.live_equipment_status_board from anon;
grant select, insert, update on table public.live_equipment_status_board to authenticated;
grant select, insert, update, delete on table public.live_equipment_status_board to service_role;
revoke all on table public.election_events from anon;
grant select (
  id,
  title,
  election_date,
  status,
  published_at,
  created_at,
  updated_at
) on table public.election_events to anon;
grant select, insert, update, delete on table public.election_events to authenticated, service_role;
revoke all on table public.election_points from anon;
grant select (
  id,
  event_id,
  sort_order,
  region,
  place,
  pool_video,
  equipment_name,
  equipment_type,
  trs,
  camera_staff_name,
  camera_staff_name_pm,
  audio_staff_name,
  audio_staff_name_pm,
  reporter_name,
  reporter_name_pm,
  live_time,
  live_time_pm,
  address,
  note,
  live_position,
  lan,
  lighting,
  region_color,
  cell_colors,
  is_active,
  created_at,
  updated_at
) on table public.election_points to anon;
grant select, insert, update, delete on table public.election_points to authenticated, service_role;

create table if not exists public.youtube_lives (
  video_id text primary key,
  title text not null default '',
  started_at timestamptz not null,
  collected_at timestamptz not null default timezone('utc', now())
);

create index if not exists youtube_lives_started_at_idx
on public.youtube_lives (started_at);

create table if not exists public.live_participation (
  video_id text primary key references public.youtube_lives (video_id) on delete cascade,
  checked_by uuid references public.profiles (id) on delete set null,
  checked_at timestamptz not null default timezone('utc', now())
);

alter table public.youtube_lives enable row level security;
alter table public.live_participation enable row level security;

drop policy if exists "youtube_lives_select_approved" on public.youtube_lives;
create policy "youtube_lives_select_approved"
on public.youtube_lives
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "live_participation_select_approved" on public.live_participation;
create policy "live_participation_select_approved"
on public.live_participation
for select
to authenticated
using (public.current_profile_approved() = true);

drop policy if exists "live_participation_insert_desk" on public.live_participation;
create policy "live_participation_insert_desk"
on public.live_participation
for insert
to authenticated
with check (
  public.current_profile_role() in ('desk', 'team_lead')
  and public.current_profile_approved() = true
  and checked_by = auth.uid()
);

drop policy if exists "live_participation_delete_desk" on public.live_participation;
create policy "live_participation_delete_desk"
on public.live_participation
for delete
to authenticated
using (
  public.current_profile_role() in ('desk', 'team_lead')
  and public.current_profile_approved() = true
);

revoke all on table public.youtube_lives from anon;
revoke all on table public.youtube_lives from authenticated;
grant select on table public.youtube_lives to authenticated;
grant select, insert, update, delete on table public.youtube_lives to service_role;

revoke all on table public.live_participation from anon;
revoke all on table public.live_participation from authenticated;
grant select, insert, delete on table public.live_participation to authenticated;
grant select, insert, update, delete on table public.live_participation to service_role;

alter table public.youtube_lives
add column if not exists view_count bigint;


notify pgrst, 'reload schema';
