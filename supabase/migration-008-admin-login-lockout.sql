-- Fluweel Events · admin login lockout, attempts, audit
-- Voer uit in de Supabase SQL Editor van het Fluweel-project.
-- Niet automatisch toepassen vanuit CI. Lockouts gelden per IP, nooit per account.

create table if not exists public.admin_login_attempts (
  id uuid primary key default gen_random_uuid(),
  ip text not null,
  email_attempted text,
  outcome text not null default 'pending',
  reason text,
  user_agent text,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint admin_login_attempts_outcome_check
    check (outcome in ('pending', 'success', 'failure', 'blocked'))
);

create table if not exists public.admin_login_lockouts (
  id uuid primary key default gen_random_uuid(),
  ip text not null,
  locked_at timestamptz not null default now(),
  locked_until timestamptz not null,
  failed_count integer not null default 3,
  email_claimed_at timestamptz,
  email_sent_at timestamptz,
  cleared_at timestamptz,
  clear_reason text,
  created_at timestamptz not null default now(),
  constraint admin_login_lockouts_until_check check (locked_until > locked_at),
  constraint admin_login_lockouts_failed_count_check check (failed_count >= 3)
);

create table if not exists public.admin_auth_audit (
  id uuid primary key default gen_random_uuid(),
  event_type text not null,
  ip text,
  email text,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint admin_auth_audit_event_type_check
    check (event_type in (
      'login_success',
      'login_failure',
      'login_blocked',
      'lockout_started',
      'lockout_email_sent',
      'lockout_email_failed',
      'logout',
      'session_denied',
      'persistence_unavailable'
    ))
);

create index if not exists admin_login_attempts_ip_created_idx
  on public.admin_login_attempts (ip, created_at desc);

create index if not exists admin_login_attempts_ip_outcome_created_idx
  on public.admin_login_attempts (ip, outcome, created_at desc);

create unique index if not exists admin_login_lockouts_open_ip_uidx
  on public.admin_login_lockouts (ip)
  where cleared_at is null;

create index if not exists admin_login_lockouts_ip_until_idx
  on public.admin_login_lockouts (ip, locked_until desc);

create index if not exists admin_auth_audit_created_idx
  on public.admin_auth_audit (created_at desc);

create index if not exists admin_auth_audit_ip_created_idx
  on public.admin_auth_audit (ip, created_at desc);

alter table public.admin_login_attempts enable row level security;
alter table public.admin_login_lockouts enable row level security;
alter table public.admin_auth_audit enable row level security;

revoke all on table public.admin_login_attempts from public, anon, authenticated;
revoke all on table public.admin_login_lockouts from public, anon, authenticated;
revoke all on table public.admin_auth_audit from public, anon, authenticated;

grant select, insert, update, delete on table public.admin_login_attempts to service_role;
grant select, insert, update, delete on table public.admin_login_lockouts to service_role;
grant select, insert, update, delete on table public.admin_auth_audit to service_role;

create or replace function public.fluweel_admin_normalize_ip(p_ip text)
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_ip text;
begin
  v_ip := lower(trim(coalesce(p_ip, '')));
  if v_ip = '' then
    return null;
  end if;
  if v_ip like '::ffff:%' then
    v_ip := substr(v_ip, 8);
  end if;
  begin
    return host(v_ip::inet);
  exception
    when others then
      return null;
  end;
end;
$$;

create or replace function public.fluweel_admin_write_audit(
  p_event_type text,
  p_ip text,
  p_email text,
  p_detail jsonb default '{}'::jsonb
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  insert into public.admin_auth_audit (event_type, ip, email, detail)
  values (p_event_type, p_ip, nullif(trim(coalesce(p_email, '')), ''), coalesce(p_detail, '{}'::jsonb));
end;
$$;

create or replace function public.fluweel_admin_begin_login(
  p_ip text,
  p_email text,
  p_user_agent text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_ip text;
  v_now timestamptz := now();
  v_lock public.admin_login_lockouts%rowtype;
  v_window_start timestamptz;
  v_failures integer;
  v_pending integer;
  v_attempt_id uuid;
  v_email text := lower(trim(coalesce(p_email, '')));
begin
  v_ip := public.fluweel_admin_normalize_ip(p_ip);
  if v_ip is null then
    return jsonb_build_object('ok', false, 'error', 'invalid_ip');
  end if;

  perform pg_advisory_xact_lock(872314, hashtext(v_ip));

  update public.admin_login_attempts
  set outcome = 'failure',
      reason = 'abandoned',
      completed_at = v_now
  where ip = v_ip
    and outcome = 'pending'
    and created_at < v_now - interval '30 seconds';

  update public.admin_login_lockouts
  set cleared_at = v_now,
      clear_reason = 'expired'
  where ip = v_ip
    and cleared_at is null
    and locked_until <= v_now;

  select * into v_lock
  from public.admin_login_lockouts
  where ip = v_ip
    and cleared_at is null
    and locked_until > v_now
  order by locked_at desc
  limit 1;

  if found then
    insert into public.admin_login_attempts (ip, email_attempted, outcome, reason, user_agent, completed_at)
    values (v_ip, nullif(v_email, ''), 'blocked', 'lockout', left(coalesce(p_user_agent, ''), 300), v_now);

    perform public.fluweel_admin_write_audit(
      'login_blocked',
      v_ip,
      v_email,
      jsonb_build_object('lockout_id', v_lock.id, 'locked_until', v_lock.locked_until)
    );

    return jsonb_build_object(
      'ok', true,
      'allowed', false,
      'locked', true,
      'just_locked', false,
      'ip', v_ip,
      'lockout_id', v_lock.id,
      'locked_until', v_lock.locked_until,
      'email_needed', v_lock.email_sent_at is null
    );
  end if;

  select greatest(
    v_now - interval '15 minutes',
    coalesce((
      select max(created_at)
      from public.admin_login_attempts
      where ip = v_ip and outcome = 'success'
    ), '-infinity'::timestamptz),
    coalesce((
      select max(coalesce(cleared_at, locked_until))
      from public.admin_login_lockouts
      where ip = v_ip
    ), '-infinity'::timestamptz)
  )
  into v_window_start;

  select count(*) into v_failures
  from public.admin_login_attempts
  where ip = v_ip
    and outcome = 'failure'
    and created_at > v_window_start;

  select count(*) into v_pending
  from public.admin_login_attempts
  where ip = v_ip
    and outcome = 'pending'
    and created_at >= v_now - interval '30 seconds';

  if v_failures >= 3 then
    insert into public.admin_login_lockouts (ip, locked_at, locked_until, failed_count)
    values (v_ip, v_now, v_now + interval '60 minutes', v_failures)
    returning * into v_lock;

    insert into public.admin_login_attempts (ip, email_attempted, outcome, reason, user_agent, completed_at)
    values (v_ip, nullif(v_email, ''), 'blocked', 'lockout', left(coalesce(p_user_agent, ''), 300), v_now);

    perform public.fluweel_admin_write_audit(
      'lockout_started',
      v_ip,
      v_email,
      jsonb_build_object('lockout_id', v_lock.id, 'locked_until', v_lock.locked_until, 'failed_count', v_failures)
    );

    return jsonb_build_object(
      'ok', true,
      'allowed', false,
      'locked', true,
      'just_locked', true,
      'ip', v_ip,
      'lockout_id', v_lock.id,
      'locked_until', v_lock.locked_until,
      'email_needed', true
    );
  end if;

  if v_failures + v_pending >= 3 then
    insert into public.admin_login_attempts (ip, email_attempted, outcome, reason, user_agent, completed_at)
    values (v_ip, nullif(v_email, ''), 'blocked', 'concurrent', left(coalesce(p_user_agent, ''), 300), v_now);

    perform public.fluweel_admin_write_audit(
      'login_blocked',
      v_ip,
      v_email,
      jsonb_build_object('reason', 'concurrent', 'pending', v_pending, 'failures', v_failures)
    );

    return jsonb_build_object(
      'ok', true,
      'allowed', false,
      'locked', false,
      'busy', true,
      'ip', v_ip
    );
  end if;

  insert into public.admin_login_attempts (ip, email_attempted, outcome, user_agent)
  values (v_ip, nullif(v_email, ''), 'pending', left(coalesce(p_user_agent, ''), 300))
  returning id into v_attempt_id;

  return jsonb_build_object(
    'ok', true,
    'allowed', true,
    'locked', false,
    'ip', v_ip,
    'attempt_id', v_attempt_id
  );
end;
$$;

create or replace function public.fluweel_admin_complete_login(
  p_attempt_id uuid,
  p_success boolean,
  p_reason text,
  p_email text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_attempt public.admin_login_attempts%rowtype;
  v_now timestamptz := now();
  v_window_start timestamptz;
  v_failures integer;
  v_lock public.admin_login_lockouts%rowtype;
  v_email text := lower(trim(coalesce(p_email, '')));
begin
  select * into v_attempt
  from public.admin_login_attempts
  where id = p_attempt_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'attempt_not_found');
  end if;

  perform pg_advisory_xact_lock(872314, hashtext(v_attempt.ip));

  if v_attempt.outcome <> 'pending' then
    return jsonb_build_object('ok', true, 'already_completed', true, 'ip', v_attempt.ip);
  end if;

  if p_success then
    update public.admin_login_attempts
    set outcome = 'success',
        reason = coalesce(nullif(trim(p_reason), ''), 'ok'),
        email_attempted = coalesce(nullif(v_email, ''), email_attempted),
        completed_at = v_now
    where id = p_attempt_id;

    perform public.fluweel_admin_write_audit(
      'login_success',
      v_attempt.ip,
      coalesce(nullif(v_email, ''), v_attempt.email_attempted),
      jsonb_build_object('attempt_id', p_attempt_id)
    );

    return jsonb_build_object(
      'ok', true,
      'locked', false,
      'just_locked', false,
      'ip', v_attempt.ip
    );
  end if;

  update public.admin_login_attempts
  set outcome = 'failure',
      reason = coalesce(nullif(trim(p_reason), ''), 'invalid_credentials'),
      email_attempted = coalesce(nullif(v_email, ''), email_attempted),
      completed_at = v_now
  where id = p_attempt_id;

  perform public.fluweel_admin_write_audit(
    'login_failure',
    v_attempt.ip,
    coalesce(nullif(v_email, ''), v_attempt.email_attempted),
    jsonb_build_object('attempt_id', p_attempt_id, 'reason', coalesce(p_reason, 'invalid_credentials'))
  );

  select greatest(
    v_now - interval '15 minutes',
    coalesce((
      select max(created_at)
      from public.admin_login_attempts
      where ip = v_attempt.ip and outcome = 'success'
    ), '-infinity'::timestamptz),
    coalesce((
      select max(coalesce(cleared_at, locked_until))
      from public.admin_login_lockouts
      where ip = v_attempt.ip
    ), '-infinity'::timestamptz)
  )
  into v_window_start;

  select count(*) into v_failures
  from public.admin_login_attempts
  where ip = v_attempt.ip
    and outcome = 'failure'
    and created_at > v_window_start;

  if v_failures >= 3 then
    select * into v_lock
    from public.admin_login_lockouts
    where ip = v_attempt.ip
      and cleared_at is null
    limit 1;

    if not found then
      insert into public.admin_login_lockouts (ip, locked_at, locked_until, failed_count)
      values (v_attempt.ip, v_now, v_now + interval '60 minutes', v_failures)
      returning * into v_lock;

      perform public.fluweel_admin_write_audit(
        'lockout_started',
        v_attempt.ip,
        coalesce(nullif(v_email, ''), v_attempt.email_attempted),
        jsonb_build_object('lockout_id', v_lock.id, 'locked_until', v_lock.locked_until, 'failed_count', v_failures)
      );

      return jsonb_build_object(
        'ok', true,
        'locked', true,
        'just_locked', true,
        'ip', v_attempt.ip,
        'lockout_id', v_lock.id,
        'locked_until', v_lock.locked_until,
        'email_needed', true,
        'failed_count', v_failures
      );
    end if;

    return jsonb_build_object(
      'ok', true,
      'locked', true,
      'just_locked', false,
      'ip', v_attempt.ip,
      'lockout_id', v_lock.id,
      'locked_until', v_lock.locked_until,
      'email_needed', v_lock.email_sent_at is null,
      'failed_count', v_failures
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'locked', false,
    'just_locked', false,
    'ip', v_attempt.ip,
    'failed_count', v_failures
  );
end;
$$;

create or replace function public.fluweel_admin_claim_lockout_email(p_lockout_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_lock public.admin_login_lockouts%rowtype;
begin
  update public.admin_login_lockouts
  set email_claimed_at = now()
  where id = p_lockout_id
    and email_sent_at is null
    and (email_claimed_at is null or email_claimed_at < now() - interval '2 minutes')
  returning * into v_lock;

  if not found then
    return jsonb_build_object('ok', true, 'claimed', false);
  end if;

  return jsonb_build_object(
    'ok', true,
    'claimed', true,
    'lockout_id', v_lock.id,
    'ip', v_lock.ip,
    'locked_at', v_lock.locked_at,
    'locked_until', v_lock.locked_until
  );
end;
$$;

create or replace function public.fluweel_admin_finish_lockout_email(
  p_lockout_id uuid,
  p_sent boolean
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_lock public.admin_login_lockouts%rowtype;
begin
  if p_sent then
    update public.admin_login_lockouts
    set email_sent_at = now()
    where id = p_lockout_id
      and email_sent_at is null
    returning * into v_lock;

    if found then
      perform public.fluweel_admin_write_audit(
        'lockout_email_sent',
        v_lock.ip,
        null,
        jsonb_build_object('lockout_id', v_lock.id, 'locked_until', v_lock.locked_until)
      );
    end if;
  else
    update public.admin_login_lockouts
    set email_claimed_at = null
    where id = p_lockout_id
      and email_sent_at is null
    returning * into v_lock;

    if found then
      perform public.fluweel_admin_write_audit(
        'lockout_email_failed',
        v_lock.ip,
        null,
        jsonb_build_object('lockout_id', v_lock.id)
      );
    end if;
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.fluweel_admin_record_auth_event(
  p_event_type text,
  p_ip text,
  p_email text,
  p_detail jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
begin
  perform public.fluweel_admin_write_audit(
    p_event_type,
    public.fluweel_admin_normalize_ip(p_ip),
    p_email,
    p_detail
  );
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.fluweel_admin_normalize_ip(text) from public, anon, authenticated;
revoke all on function public.fluweel_admin_write_audit(text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.fluweel_admin_begin_login(text, text, text) from public, anon, authenticated;
revoke all on function public.fluweel_admin_complete_login(uuid, boolean, text, text) from public, anon, authenticated;
revoke all on function public.fluweel_admin_claim_lockout_email(uuid) from public, anon, authenticated;
revoke all on function public.fluweel_admin_finish_lockout_email(uuid, boolean) from public, anon, authenticated;
revoke all on function public.fluweel_admin_record_auth_event(text, text, text, jsonb) from public, anon, authenticated;

grant execute on function public.fluweel_admin_normalize_ip(text) to service_role;
grant execute on function public.fluweel_admin_write_audit(text, text, text, jsonb) to service_role;
grant execute on function public.fluweel_admin_begin_login(text, text, text) to service_role;
grant execute on function public.fluweel_admin_complete_login(uuid, boolean, text, text) to service_role;
grant execute on function public.fluweel_admin_claim_lockout_email(uuid) to service_role;
grant execute on function public.fluweel_admin_finish_lockout_email(uuid, boolean) to service_role;
grant execute on function public.fluweel_admin_record_auth_event(text, text, text, jsonb) to service_role;

-- Herstel door eigenaar (voorbeeld, niet automatisch uitvoeren):
-- update public.admin_login_lockouts
-- set cleared_at = now(), clear_reason = 'owner'
-- where ip = '203.0.113.10' and cleared_at is null;
