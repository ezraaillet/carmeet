-- Durable push jobs. Inbox rows and cron's service-role bearer remain unchanged.
alter table public.notification_events
  add column delivery_state text not null default 'pending'
    check (delivery_state in ('pending', 'processing', 'delivered', 'no_tokens', 'error', 'exhausted', 'unknown')),
  add column delivery_initialized boolean not null default false;
update public.notification_events set delivery_state = 'delivered', delivery_initialized = true where sent_at is not null;
create index notification_events_push_uninitialized on public.notification_events(created_at)
  where not delivery_initialized and sent_at is null;

create table public.push_delivery_jobs (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.notification_events(id) on delete cascade,
  recipient_user_id uuid not null references auth.users(id) on delete cascade,
  expo_push_token text not null,
  state text not null default 'pending' check (state in
    ('pending', 'retry', 'sending', 'receipt', 'checking', 'delivered', 'error', 'exhausted', 'unknown')),
  send_attempts integer not null default 0,
  receipt_attempts integer not null default 0,
  ticket_id text,
  next_attempt_at timestamptz not null default now(),
  receipt_deadline timestamptz,
  lease_owner uuid,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(event_id, expo_push_token)
);
create index push_delivery_jobs_due on public.push_delivery_jobs(state, next_attempt_at);
alter table public.push_delivery_jobs enable row level security;
revoke all on public.push_delivery_jobs from public, anon, authenticated;
grant all on public.push_delivery_jobs to service_role;

create or replace function public.refresh_push_event(p_event_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_state text;
begin
  perform 1 from public.notification_events where id = p_event_id for update;
  select case
    when count(*) = 0 then 'no_tokens'
    when bool_or(state in ('pending','retry','sending','receipt','checking')) then 'processing'
    when bool_or(state = 'unknown') then 'unknown'
    when bool_or(state = 'exhausted') then 'exhausted'
    when bool_or(state = 'error') then 'error'
    else 'delivered' end into v_state
  from public.push_delivery_jobs where event_id = p_event_id;
  update public.notification_events set delivery_state = v_state,
    sent_at = case when v_state in ('delivered','no_tokens') then coalesce(sent_at, now()) else sent_at end,
    last_error = case when v_state in ('unknown','exhausted','error') then 'push_' || v_state else null end
  where id = p_event_id;
end;
$$;

create or replace function public.claim_push_jobs(p_worker uuid, p_kind text, p_limit integer default 100)
returns jsonb language plpgsql security definer set search_path = public as $$
declare e record; j record; v_ids uuid[]; v_result jsonb;
begin
  if p_worker is null or p_kind is null or p_kind not in ('send','receipt') then raise exception 'Invalid claim'; end if;
  -- Sending has an unavoidable ambiguous window at Expo. Never automatically resend it.
  for j in
    select * from public.push_delivery_jobs
    where (state in ('sending','checking') and lease_until < now())
       or (state = 'receipt' and (receipt_deadline <= now() or receipt_attempts >= 20))
    order by next_attempt_at limit 200 for update skip locked
  loop
    update public.push_delivery_jobs set
      state = case when j.state = 'sending' then 'unknown'
        when j.receipt_deadline <= now() or j.receipt_attempts >= 20 then 'exhausted' else 'receipt' end,
      last_error = case when j.state = 'sending' then 'send_lease_expired' else 'receipt_lease_or_deadline' end,
      lease_owner = null, lease_until = null, updated_at = now() where id = j.id;
    perform public.refresh_push_event(j.event_id);
  end loop;

  if p_kind = 'send' then
    for e in select * from public.notification_events
      where not delivery_initialized and sent_at is null
      order by created_at limit 20 for update skip locked
    loop
      update public.notification_events set delivery_initialized = true,
        delivery_state = case when e.attempts >= 5 then 'exhausted' else 'processing' end,
        last_error = case when e.attempts >= 5 then 'legacy_attempts_exhausted' else last_error end
        where id = e.id;
      if e.attempts < 5 then
        insert into public.push_delivery_jobs(event_id, recipient_user_id, expo_push_token, send_attempts)
          select e.id, e.recipient_user_id, t.expo_push_token, e.attempts from public.push_tokens t
          where t.user_id = e.recipient_user_id and t.enabled
          on conflict do nothing;
        perform public.refresh_push_event(e.id);
      end if;
    end loop;
  end if;

  select array_agg(id) into v_ids from (
    select id from public.push_delivery_jobs
    where next_attempt_at <= now() and
      ((p_kind = 'send' and state in ('pending','retry') and send_attempts < 5)
       or (p_kind = 'receipt' and state = 'receipt' and receipt_attempts < 20 and receipt_deadline > now()))
    order by next_attempt_at, id limit greatest(1, least(coalesce(p_limit,100),100)) for update skip locked
  ) q;
  update public.push_delivery_jobs set
    state = case when p_kind = 'send' then 'sending' else 'checking' end,
    send_attempts = send_attempts + case when p_kind = 'send' then 1 else 0 end,
    receipt_attempts = receipt_attempts + case when p_kind = 'receipt' then 1 else 0 end,
    lease_owner = p_worker, lease_until = now() + interval '90 seconds', updated_at = now()
    where id = any(v_ids);
  if p_kind = 'send' then
    update public.notification_events set attempts = attempts + 1
      where id in (select event_id from public.push_delivery_jobs where id = any(v_ids));
    -- A token may have changed accounts since this event's snapshot.
    for j in select d.* from public.push_delivery_jobs d where d.id = any(v_ids) and not exists (
      select 1 from public.push_tokens t where t.expo_push_token = d.expo_push_token
        and t.user_id = d.recipient_user_id and t.enabled)
    loop
      update public.push_delivery_jobs set state = 'error', last_error = 'token_owner_changed',
        lease_owner = null, lease_until = null where id = j.id;
      perform public.refresh_push_event(j.event_id);
    end loop;
  end if;
  select coalesce(jsonb_agg(to_jsonb(d) || jsonb_build_object('title', n.title, 'body', n.body,
    'data', n.data, 'notification_type', n.notification_type)), '[]'::jsonb) into v_result
    from public.push_delivery_jobs d join public.notification_events n on n.id = d.event_id
    where d.id = any(v_ids) and d.lease_owner = p_worker;
  return v_result;
end;
$$;

create or replace function public.finish_push_job(
  p_job_id uuid, p_worker uuid, p_outcome text, p_ticket_id text default null, p_error text default null
)
returns boolean language plpgsql security definer set search_path = public as $$
declare j public.push_delivery_jobs; v_state text;
begin
  select * into j from public.push_delivery_jobs where id = p_job_id for update;
  if not found or j.lease_owner is distinct from p_worker or j.lease_until <= now()
    or j.state not in ('sending','checking') then return false; end if;
  if p_outcome is null or p_outcome not in ('ticket','delivered','retry','wait','error','unknown','DeviceNotRegistered')
    or (p_outcome = 'ticket' and (j.state <> 'sending' or coalesce(p_ticket_id,'') = ''))
    or (p_outcome in ('wait','delivered') and j.state <> 'checking')
    or (p_outcome = 'unknown' and j.state <> 'sending') then
    raise exception 'Invalid outcome';
  end if;
  v_state := case p_outcome
    when 'ticket' then 'receipt' when 'delivered' then 'delivered'
    when 'retry' then case when j.send_attempts >= 5 then 'exhausted' else 'retry' end
    when 'wait' then case when j.receipt_attempts >= 20 or j.receipt_deadline <= now() then 'exhausted' else 'receipt' end
    when 'unknown' then 'unknown' else 'error' end;
  update public.push_delivery_jobs set state = v_state,
    ticket_id = case when p_outcome = 'retry' then null else coalesce(p_ticket_id, ticket_id) end,
    receipt_attempts = case when p_outcome = 'ticket' then 0 else receipt_attempts end,
    receipt_deadline = case when p_outcome = 'ticket' then now() + interval '24 hours'
      when p_outcome = 'retry' then null else receipt_deadline end,
    next_attempt_at = now() + case when p_outcome in ('ticket','wait') then interval '15 minutes'
      else interval '1 minute' * power(2, least(j.send_attempts,5)) end,
    last_error = left(p_error, 120), lease_owner = null, lease_until = null, updated_at = now()
    where id = j.id;
  if p_outcome = 'DeviceNotRegistered' then
    update public.push_tokens set enabled = false
      where expo_push_token = j.expo_push_token and user_id = j.recipient_user_id;
  end if;
  perform public.refresh_push_event(j.event_id);
  return true;
end;
$$;

create or replace function public.finish_push_jobs(p_worker uuid, p_results jsonb)
returns integer language plpgsql security definer set search_path = public as $$
declare r jsonb; v_count integer := 0;
begin
  if p_results is null or jsonb_typeof(p_results) <> 'array' or jsonb_array_length(p_results) > 100 then
    raise exception 'Invalid outcome batch';
  end if;
  for r in select value from jsonb_array_elements(p_results) loop
    if not public.finish_push_job((r->>'id')::uuid, p_worker, r->>'outcome', r->>'ticket_id', r->>'error') then
      raise exception 'Push lease lost';
    end if;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- Possession of the device token plus a verified caller permits atomic account transfer.
-- Keep existing row ownership policies: clients cannot directly overwrite another user's row.
alter table public.push_tokens add column ownership_revision bigint not null default 0;
create or replace function public.register_push_token(p_token text, p_platform text, p_revision bigint, p_enabled boolean default true)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if p_platform is null or p_platform not in ('ios','android') or p_enabled is null or p_revision is null or p_revision <= 0
    or p_token is null or length(p_token) > 256
    or p_token !~ '^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$' then
    raise exception 'Invalid push token';
  end if;
  insert into public.push_tokens(user_id, expo_push_token, platform, enabled, last_seen_at, ownership_revision)
    values(auth.uid(), p_token, p_platform, p_enabled, now(), p_revision)
    on conflict(expo_push_token) do update set user_id = auth.uid(), platform = excluded.platform,
      enabled = p_enabled, last_seen_at = now(), ownership_revision = excluded.ownership_revision
      where push_tokens.ownership_revision < excluded.ownership_revision
        and (p_enabled or push_tokens.user_id = auth.uid());
  return found;
end;
$$;

-- Service-owned metadata enumeration, not deletion. Storage API must remove bytes.
-- Repeatedly draining the first ordered page is pagination without offset skips on deletion.
create or replace function public.list_account_storage_objects(p_user_id uuid, p_limit integer default 100)
returns table(bucket_id text, name text) language sql security definer set search_path = public as $$
  select o.bucket_id::text, o.name::text from storage.objects o
    where to_jsonb(o)->>'owner' = p_user_id::text or lower(to_jsonb(o)->>'owner_id') = p_user_id::text
    order by o.bucket_id, o.name limit greatest(1,least(coalesce(p_limit,100),100));
$$;

create table public.account_deletion_locks (
  user_id uuid primary key references auth.users(id) on delete cascade,
  started_at timestamptz not null default now()
);
alter table public.account_deletion_locks enable row level security;
revoke all on public.account_deletion_locks from public, anon, authenticated;
grant all on public.account_deletion_locks to service_role;

create or replace function public.begin_account_deletion(p_user_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user_id is null then raise exception 'User identity required'; end if;
  -- Serialize with upload metadata transactions before making the guard durable.
  perform 1 from auth.users where id = p_user_id for update;
  if not found then return; end if;
  insert into public.account_deletion_locks(user_id) values(p_user_id) on conflict do nothing;
end;
$$;

create or replace function public.guard_storage_deleting_account()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_owner text;
begin
  for v_owner in select distinct x from unnest(array[to_jsonb(new)->>'owner', to_jsonb(new)->>'owner_id']) x
    where x is not null loop
    if v_owner ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      perform 1 from auth.users where id = v_owner::uuid for key share;
      if not found or exists(select 1 from public.account_deletion_locks where user_id = v_owner::uuid) then
        raise exception 'Storage owner account is unavailable';
      end if;
    end if;
  end loop;
  return new;
end;
$$;
create trigger guard_storage_deleting_account before insert or update on storage.objects
  for each row execute function public.guard_storage_deleting_account();

revoke all on function public.refresh_push_event(uuid) from public, anon, authenticated;
revoke all on function public.claim_push_jobs(uuid,text,integer) from public, anon, authenticated;
revoke all on function public.finish_push_job(uuid,uuid,text,text,text) from public, anon, authenticated;
revoke all on function public.finish_push_jobs(uuid,jsonb) from public, anon, authenticated;
revoke all on function public.list_account_storage_objects(uuid,integer) from public, anon, authenticated;
revoke all on function public.register_push_token(text,text,bigint,boolean) from public, anon, authenticated;
revoke all on function public.begin_account_deletion(uuid) from public, anon, authenticated;
revoke all on function public.guard_storage_deleting_account() from public, anon, authenticated;
grant execute on function public.refresh_push_event(uuid) to service_role;
grant execute on function public.claim_push_jobs(uuid,text,integer) to service_role;
grant execute on function public.finish_push_job(uuid,uuid,text,text,text) to service_role;
grant execute on function public.finish_push_jobs(uuid,jsonb) to service_role;
grant execute on function public.list_account_storage_objects(uuid,integer) to service_role;
grant execute on function public.register_push_token(text,text,bigint,boolean) to authenticated;
grant execute on function public.begin_account_deletion(uuid) to service_role;
