-- App Review uses the production backend, but never production authorization.
alter table public.billing_configuration
  add column sandbox_enabled boolean not null default true,
  add column sandbox_lease_seconds integer not null default 900
    check (sandbox_lease_seconds between 1 and 900);

create table public.sandbox_billing_access (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  product_id text check (product_id in ('monthly', 'yearly', 'lifetime')),
  expires_at timestamptz not null,
  verified_at timestamptz not null default clock_timestamp(),
  last_billing_event_id text,
  check (isfinite(expires_at) and expires_at <= verified_at + interval '15 minutes')
);
alter table public.sandbox_billing_access enable row level security;
revoke all on public.sandbox_billing_access from public, anon, authenticated, service_role;
grant select on public.sandbox_billing_access to authenticated, service_role;
create policy "Own sandbox billing access" on public.sandbox_billing_access for select
  to authenticated using (user_id = auth.uid());

create or replace function public.has_active_premium(p_user_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.user_memberships m
    where m.user_id = p_user_id and m.plan = 'premium' and m.status = 'active'
      and (m.current_period_end is null or m.current_period_end > now())
      and (coalesce(m.provider, m.billing_provider, '') <> 'revenuecat'
        or (m.billing_environment = 'PRODUCTION' and m.billing_entitlement_id = 'premium'
          and (m.current_period_end is not null or m.provider_product_id = 'lifetime')))
  );
$$;

create function public.has_sandbox_premium(p_user_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.sandbox_billing_access s, public.billing_configuration c
    where c.singleton and c.sandbox_enabled and s.user_id = p_user_id
      and s.product_id is not null
      and least(s.expires_at, s.verified_at + make_interval(secs => least(900, c.sandbox_lease_seconds))) > clock_timestamp()
      and not public.is_account_restricted(p_user_id)
  );
$$;
-- Only resource-scoped test gates may use this union. Paid authorization must
-- continue to call has_active_premium, never this helper alone.
create function public.has_feature_premium(p_user_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$ select public.has_active_premium(p_user_id) or public.has_sandbox_premium(p_user_id); $$;
revoke all on function public.has_sandbox_premium(uuid), public.has_feature_premium(uuid) from public, anon;
grant execute on function public.has_sandbox_premium(uuid), public.has_feature_premium(uuid) to authenticated, service_role;

-- Session hydration includes legacy/manual memberships (possibly productId null).
-- This RPC is not purchase/restore proof; reconciliation returns RC scopes only.
create function public.get_my_billing_access()
returns jsonb language plpgsql stable security definer set search_path = public
as $$
declare v_result jsonb;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  v_result := jsonb_build_object('isPremium', false, 'environment', 'PRODUCTION',
    'productId', null, 'expiresAt', null, 'accessScope', 'none');
  if public.has_active_premium(auth.uid()) then
    select jsonb_build_object('isPremium', true, 'environment', 'PRODUCTION',
      'productId', provider_product_id, 'expiresAt', current_period_end, 'accessScope', 'production')
      into v_result from public.user_memberships where user_id = auth.uid();
  elsif public.has_sandbox_premium(auth.uid()) then
    select jsonb_build_object('isPremium', true, 'environment', 'SANDBOX',
      'productId', product_id, 'expiresAt', least(expires_at, verified_at + make_interval(secs => least(900, c.sandbox_lease_seconds))), 'accessScope', 'sandbox')
      into v_result from public.sandbox_billing_access s cross join public.billing_configuration c
      where s.user_id = auth.uid() and c.singleton;
  end if;
  return v_result;
end;
$$;
revoke all on function public.get_my_billing_access() from public, anon;
grant execute on function public.get_my_billing_access() to authenticated;

-- Keep the original reservation implementation and its sorted generation locks.
create schema billing_private;
revoke all on schema billing_private from public, anon, authenticated, service_role;
alter function public.reserve_billing_reconciliation(uuid[], text, text) set schema billing_private;
revoke all on function billing_private.reserve_billing_reconciliation(uuid[], text, text) from public, anon, authenticated, service_role;
create function public.reserve_billing_reconciliation(p_user_ids uuid[], p_environment text, p_event_id text default null)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare v_result jsonb;
begin
  v_result := billing_private.reserve_billing_reconciliation(p_user_ids, p_environment, p_event_id);
  return v_result || (select jsonb_build_object('sandboxEnabled', sandbox_enabled,
    'sandboxLeaseSeconds', least(900, sandbox_lease_seconds)) from public.billing_configuration where singleton);
end;
$$;
revoke all on function public.reserve_billing_reconciliation(uuid[], text, text) from public, anon, authenticated;
grant execute on function public.reserve_billing_reconciliation(uuid[], text, text) to service_role;

create or replace function public.apply_billing_reconciliation(
  p_environment text, p_reservations jsonb, p_snapshots jsonb, p_event jsonb default null
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare
  v_entry jsonb; v_snapshot jsonb; v_sandbox jsonb; v_user uuid;
  v_generation bigint; v_applied bigint; v_active boolean; v_expiry timestamptz;
  v_event_id text; v_enabled boolean; v_seconds integer; v_now timestamptz;
  v_production boolean; v_effective jsonb; v_results jsonb := '[]'::jsonb;
begin
  select sandbox_enabled, least(900, sandbox_lease_seconds) into v_enabled, v_seconds
    from public.billing_configuration where singleton and environment = p_environment for share;
  if not found then raise exception 'Billing environment mismatch'; end if;
  if jsonb_typeof(p_reservations) is distinct from 'array' or jsonb_typeof(p_snapshots) is distinct from 'array' then
    raise exception 'Invalid billing batch'; end if;
  if jsonb_array_length(p_reservations) > 50
    or jsonb_array_length(p_reservations) <> jsonb_array_length(p_snapshots)
    or (select count(distinct x->>'user_id') from jsonb_array_elements(p_reservations) x) <> jsonb_array_length(p_reservations)
    or (select count(distinct x->>'user_id') from jsonb_array_elements(p_snapshots) x) <> jsonb_array_length(p_snapshots) then
    raise exception 'Invalid billing batch'; end if;
  if p_event is not null then
    if jsonb_typeof(p_event) is distinct from 'object'
      or length(coalesce(p_event->>'id', '')) not between 1 and 255
      or length(coalesce(p_event->>'type', '')) not between 1 and 100
      or p_event->>'type' in ('TEST', 'TEMPORARY_ENTITLEMENT_GRANT')
      or (p_event->>'environment' is null and p_event->>'type' not in ('TRANSFER', 'SUBSCRIBER_ALIAS'))
      or (p_event->>'environment' is not null and p_event->>'environment' not in ('PRODUCTION', 'SANDBOX'))
      or octet_length(p_event::text) > 131072 then raise exception 'Invalid billing event'; end if;
    v_event_id := p_event->>'id';
    insert into public.billing_events(event_id, provider, event_type, payload)
      values (v_event_id, 'revenuecat', p_event->>'type', jsonb_build_object('event', p_event))
      on conflict (event_id) do nothing;
    perform 1 from public.billing_events where event_id = v_event_id for update;
    if exists (select 1 from public.billing_events where event_id = v_event_id and processed_at is not null) then
      return jsonb_build_object('duplicate', true); end if;
  end if;
  for v_entry in select value from jsonb_array_elements(p_reservations) order by value->>'user_id' loop
    v_user := (v_entry->>'user_id')::uuid;
    select generation, applied_generation into v_generation, v_applied
      from public.billing_reconciliation_state where user_id = v_user for update;
    if not found or v_generation::text is distinct from v_entry->>'generation' or v_applied >= v_generation then
      return jsonb_build_object('applied', false); end if;
  end loop;
  -- Validate every generation before updating either scope. All scopes and the
  -- event ledger commit together, including multi-account ownership transfers.
  for v_entry in select value from jsonb_array_elements(p_reservations) order by value->>'user_id' loop
    v_user := (v_entry->>'user_id')::uuid;
    select value into v_snapshot from jsonb_array_elements(p_snapshots) where value->>'user_id' = v_user::text;
    if v_snapshot is null or v_snapshot->>'environment' is distinct from 'PRODUCTION'
      or jsonb_typeof(v_snapshot->'isPremium') is distinct from 'boolean' then raise exception 'Invalid billing snapshot'; end if;
    v_active := (v_snapshot->>'isPremium')::boolean;
    v_expiry := (v_snapshot->>'expiresAt')::timestamptz;
    if v_active and (coalesce(v_snapshot->>'productId', '') not in ('monthly', 'yearly', 'lifetime')
      or (v_snapshot->>'productId' = 'lifetime' and v_expiry is not null)
      or (v_snapshot->>'productId' <> 'lifetime' and (v_expiry is null or not isfinite(v_expiry)))) then
      raise exception 'Invalid billing product'; end if;
    v_active := v_active and (v_expiry is null or v_expiry > clock_timestamp());
    v_production := v_active and p_environment = 'PRODUCTION';
    -- An explicitly sandbox-pinned server cannot write production memberships,
    -- even if it happens to observe a real transaction. The default shared
    -- production backend is the only reconciliation writer for that scope.
    if v_production then
      insert into public.user_memberships as m (
        user_id, plan, status, provider, billing_provider, provider_customer_id,
        billing_entitlement_id, provider_product_id, current_period_end,
        billing_environment, last_billing_event_id, billing_updated_at, updated_at
      ) values (v_user, 'premium', 'active', 'revenuecat', 'revenuecat', v_user::text,
        'premium', v_snapshot->>'productId', v_expiry, 'PRODUCTION', v_event_id, now(), now())
      on conflict (user_id) do update set
        plan = excluded.plan, status = excluded.status, provider = excluded.provider,
        billing_provider = excluded.billing_provider, provider_customer_id = excluded.provider_customer_id,
        billing_entitlement_id = excluded.billing_entitlement_id, provider_product_id = excluded.provider_product_id,
        provider_subscription_id = null, current_period_start = null, current_period_end = excluded.current_period_end,
        billing_environment = 'PRODUCTION', last_billing_event_id = coalesce(v_event_id, m.last_billing_event_id),
        billing_updated_at = now(), updated_at = now();
    elsif p_environment = 'PRODUCTION' then
      update public.user_memberships set plan = 'free', status = 'inactive',
        current_period_end = null, provider_product_id = null, provider_subscription_id = null,
        billing_environment = 'PRODUCTION', last_billing_event_id = coalesce(v_event_id, last_billing_event_id),
        billing_updated_at = now(), updated_at = now()
        where user_id = v_user and coalesce(provider, billing_provider) = 'revenuecat';
    end if;
    v_sandbox := v_snapshot->'sandboxAccess';
    -- null means not fetched or unavailable. Preserve an existing bounded lease,
    -- but never issue or renew one from missing sandbox verification.
    if v_sandbox is not null and v_sandbox <> 'null'::jsonb then
      if jsonb_typeof(v_sandbox) is distinct from 'object' or v_sandbox->>'environment' is distinct from 'SANDBOX'
        or jsonb_typeof(v_sandbox->'isPremium') is distinct from 'boolean' then raise exception 'Invalid sandbox snapshot'; end if;
      v_active := (v_sandbox->>'isPremium')::boolean;
      v_expiry := (v_sandbox->>'expiresAt')::timestamptz;
      if v_active and (coalesce(v_sandbox->>'productId', '') not in ('monthly', 'yearly', 'lifetime')
        or v_expiry is null or not isfinite(v_expiry)) then raise exception 'Invalid sandbox lease'; end if;
      v_now := clock_timestamp();
      v_expiry := least(v_expiry, v_now + make_interval(secs => v_seconds));
      insert into public.sandbox_billing_access as s(user_id, product_id, expires_at, verified_at, last_billing_event_id)
        values (v_user, case when v_active and v_enabled and v_expiry > v_now then v_sandbox->>'productId' end,
          case when v_active and v_enabled then v_expiry else v_now end, v_now, v_event_id)
        on conflict (user_id) do update set product_id = excluded.product_id, expires_at = excluded.expires_at,
          verified_at = excluded.verified_at, last_billing_event_id = coalesce(v_event_id, s.last_billing_event_id);
    end if;
    update public.billing_reconciliation_state set applied_generation = generation where user_id = v_user;
    -- Do not use has_active_premium here: manual access survives reconciliation
    -- but cannot make an unverified RevenueCat purchase appear restored.
    v_effective := jsonb_build_object('user_id', v_user, 'isPremium', false, 'environment', 'PRODUCTION',
      'productId', null, 'expiresAt', null, 'accessScope', 'none');
    if v_production then
      v_effective := jsonb_build_object('user_id', v_user, 'isPremium', true, 'environment', 'PRODUCTION',
        'productId', v_snapshot->>'productId', 'expiresAt', v_snapshot->'expiresAt', 'accessScope', 'production');
    elsif public.has_sandbox_premium(v_user) then
      select jsonb_build_object('user_id', v_user, 'isPremium', true, 'environment', 'SANDBOX',
        'productId', product_id, 'expiresAt', least(expires_at, verified_at + make_interval(secs => v_seconds)), 'accessScope', 'sandbox')
        into v_effective from public.sandbox_billing_access where user_id = v_user;
    end if;
    v_results := v_results || jsonb_build_array(v_effective);
  end loop;
  if v_event_id is not null then update public.billing_events set processed_at = now() where event_id = v_event_id; end if;
  return jsonb_build_object('applied', true, 'snapshots', v_results);
end;
$$;

-- Existing resources remain production resources forever; no data reclassification.
alter table public.meets add column is_sandbox boolean not null default false;
alter table public.cars add column is_sandbox boolean not null default false;
alter table public.profile_customizations add column is_sandbox boolean not null default false;
create index meets_sandbox_host_idx on public.meets(created_by) where is_sandbox;
create index cars_sandbox_owner_idx on public.cars(user_id) where is_sandbox;

-- A shared trigger must not resolve record fields absent on another table.
-- Preserve the original moderation predicate on every existing trigger target.
create or replace function public.guard_restricted_account()
returns trigger language plpgsql security definer set search_path = public
as $$
declare v_user uuid;
begin
  if public.is_moderator() then return new; end if;
  v_user := (to_jsonb(new)->>case when tg_table_name = 'meets' then 'created_by'
    when tg_table_name = 'friend_requests' then 'from_user_id' else 'user_id' end)::uuid;
  if public.is_account_restricted(v_user) then raise exception 'Account is restricted'; end if;
  return new;
end;
$$;

create function public.can_access_meet_scope(p_meet_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.meets m where m.id = p_meet_id
    and (not m.is_sandbox or m.created_by = auth.uid() or public.has_sandbox_premium(auth.uid())));
$$;
revoke all on function public.can_access_meet_scope(uuid) from public;
grant execute on function public.can_access_meet_scope(uuid) to authenticated, anon;
-- Retain the original privacy/invitation predicate, adding an independent scope
-- boundary even for callers of this security-definer helper.
-- Copy instead of moving this helper: existing RLS expressions reference its
-- OID and must keep pointing at the public, now scope-guarded implementation.
do $$
begin
  execute replace(pg_get_functiondef('public.can_access_meet(uuid)'::regprocedure),
    'FUNCTION public.can_access_meet(', 'FUNCTION billing_private.can_access_meet(');
end;
$$;
revoke all on function billing_private.can_access_meet(uuid) from public, anon, authenticated, service_role;
create or replace function public.can_access_meet(p_meet_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$ select public.can_access_meet_scope(p_meet_id) and billing_private.can_access_meet(p_meet_id); $$;
revoke all on function public.can_access_meet(uuid) from public;
grant execute on function public.can_access_meet(uuid) to authenticated;

create policy "Sandbox meet visibility boundary" on public.meets as restrictive for select
  using (public.can_access_meet_scope(id));
create policy "Sandbox attendee visibility boundary" on public.meet_attendees as restrictive for select
  using (public.can_access_meet_scope(meet_id));
create policy "Sandbox invitation boundary" on public.meet_invitations as restrictive for all
  using (public.can_access_meet_scope(meet_id)) with check (public.can_access_meet_scope(meet_id));
create policy "Sandbox link boundary" on public.meet_invite_links as restrictive for all
  using (public.can_access_meet_scope(meet_id)) with check (public.can_access_meet_scope(meet_id));
create policy "Sandbox car visibility boundary" on public.cars as restrictive for select
  using (not is_sandbox or user_id = auth.uid() or public.has_sandbox_premium(auth.uid()));
create policy "Sandbox customization visibility boundary" on public.profile_customizations as restrictive for select
  using (not is_sandbox or user_id = auth.uid() or public.has_sandbox_premium(auth.uid()));

drop policy "Premium users can create meets" on public.meets;
create policy "Premium users can create meets" on public.meets for insert
  with check (created_by = auth.uid() and case when is_sandbox then public.has_sandbox_premium(auth.uid()) else public.has_active_premium(auth.uid()) end);
drop policy "Premium users can update their own meets" on public.meets;
create policy "Premium users can update their own meets" on public.meets for update
  using (created_by = auth.uid() and case when is_sandbox then public.has_sandbox_premium(auth.uid()) else public.has_active_premium(auth.uid()) end)
  with check (created_by = auth.uid() and case when is_sandbox then public.has_sandbox_premium(auth.uid()) else public.has_active_premium(auth.uid()) end);
drop policy "Premium users can delete their own meets" on public.meets;
create policy "Premium users can delete their own meets" on public.meets for delete
  using (created_by = auth.uid() and case when is_sandbox then public.has_sandbox_premium(auth.uid()) else public.has_active_premium(auth.uid()) end);
drop policy "Premium users can manage their own customizations" on public.profile_customizations;
create policy "Premium users can manage their own customizations" on public.profile_customizations for all
  using (user_id = auth.uid() and case when is_sandbox then public.has_sandbox_premium(auth.uid()) else public.has_active_premium(auth.uid()) end)
  with check (user_id = auth.uid() and case when is_sandbox then public.has_sandbox_premium(auth.uid()) else public.has_active_premium(auth.uid()) end);
-- The singleton row cannot change scope. A production owner may remove its test
-- customization, even after lease expiry, then explicitly create a new real row.
create policy "Production owners can delete sandbox customizations" on public.profile_customizations for delete
  to authenticated using (user_id = auth.uid() and is_sandbox and public.has_active_premium(auth.uid()));

create function public.guard_billing_resource_scope()
returns trigger language plpgsql security definer set search_path = public
as $$
declare v_owner uuid; v_production boolean; v_test boolean;
begin
  v_owner := (to_jsonb(new)->>case when tg_table_name = 'meets' then 'created_by' else 'user_id' end)::uuid;
  perform 1 from public.profiles where id = v_owner for update;
  v_production := public.has_active_premium(v_owner);
  v_test := public.has_sandbox_premium(v_owner);
  if tg_op = 'UPDATE' then
    if new.is_sandbox is distinct from old.is_sandbox
      or (to_jsonb(new)->>case when tg_table_name = 'meets' then 'created_by' else 'user_id' end)
        is distinct from (to_jsonb(old)->>case when tg_table_name = 'meets' then 'created_by' else 'user_id' end) then
      raise exception 'Resource scope and owner are immutable'; end if;
  elsif not v_production and v_test then
    new.is_sandbox := true;
  end if;
  if new.is_sandbox then
    if not v_test and not (tg_op = 'UPDATE' and public.is_moderator()) then raise exception 'Sandbox access required'; end if;
    if tg_op = 'INSERT' and tg_table_name = 'meets' and
      (select count(*) from public.meets where created_by = v_owner and is_sandbox and status = 'upcoming') >= 3 then
      raise exception 'Sandbox active meet limit reached'; end if;
    if tg_table_name = 'meets' and tg_op = 'UPDATE' and to_jsonb(old)->>'status' <> 'upcoming' and to_jsonb(new)->>'status' = 'upcoming' and
      (select count(*) from public.meets where created_by = v_owner and is_sandbox and status = 'upcoming') >= 3 then
      raise exception 'Sandbox active meet limit reached'; end if;
    if tg_op = 'INSERT' and tg_table_name = 'cars' and
      (select count(*) from public.cars where user_id = v_owner) >= 5 then raise exception 'Sandbox garage limit reached'; end if;
  elsif tg_op = 'INSERT' and tg_table_name in ('meets', 'profile_customizations') and not v_production then
    raise exception 'Production premium required';
  end if;
  return new;
end;
$$;
create trigger billing_resource_scope before insert or update on public.meets
  for each row execute function public.guard_billing_resource_scope();
create trigger billing_resource_scope before insert or update on public.cars
  for each row execute function public.guard_billing_resource_scope();
create trigger billing_resource_scope before insert or update on public.profile_customizations
  for each row execute function public.guard_billing_resource_scope();

create or replace function public.enforce_free_car_limit()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform 1 from public.profiles where id = new.user_id for update;
  if not public.has_active_premium(new.user_id) and not (new.is_sandbox and public.has_sandbox_premium(new.user_id))
    and exists (select 1 from public.cars where user_id = new.user_id and not is_sandbox and id <> coalesce(new.id, gen_random_uuid())) then
    raise exception 'Premium is required to add more than one car'; end if;
  return new;
end;
$$;

create or replace function public.create_meet(
  p_title text, p_description text, p_cover_image_url text, p_location_name text,
  p_address text, p_latitude double precision, p_longitude double precision,
  p_start_time timestamptz, p_end_time timestamptz, p_is_public boolean, p_max_attendees integer
)
returns public.meets language plpgsql security definer set search_path = public
as $$
declare v_meet public.meets;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if is_account_restricted(auth.uid()) then raise exception 'Account is restricted'; end if;
  if not public.has_feature_premium(auth.uid()) then raise exception 'Premium membership required to create meets'; end if;
  insert into public.meets(title, description, cover_image_url, location_name, address, latitude, longitude,
    start_time, end_time, created_by, is_public, max_attendees, status)
  values (trim(p_title), p_description, p_cover_image_url, trim(p_location_name), nullif(trim(p_address), ''),
    p_latitude, p_longitude, p_start_time, p_end_time, auth.uid(), coalesce(p_is_public, true), p_max_attendees, 'upcoming')
  returning * into v_meet;
  return v_meet;
end;
$$;

create function public.guard_meet_test_access(p_meet_id uuid, p_host_action boolean default false, p_recipient uuid default null)
returns void language plpgsql stable security definer set search_path = public
as $$
declare v_meet public.meets;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  select * into v_meet from public.meets where id = p_meet_id;
  if not found then return; end if; -- Keep the original RPC's not-found semantics.
  if v_meet.is_sandbox then
    if not public.has_sandbox_premium(auth.uid())
      or (p_recipient is not null and not public.has_sandbox_premium(p_recipient)) then
      raise exception 'Sandbox cohort access required'; end if;
  elsif p_host_action and public.has_sandbox_premium(auth.uid()) and not public.has_active_premium(auth.uid()) then
    raise exception 'Production premium required for real meet management';
  end if;
end;
$$;
revoke all on function public.guard_meet_test_access(uuid, boolean, uuid) from public, anon, authenticated;

-- Wrap the existing RPC bodies rather than reimplement invitation approval,
-- capacity, response, link-expiry, or crypto semantics. Defaults and return types
-- are read from PostgreSQL; only the fixed allowlist is wrapped.
do $$
declare r record; v_args text; v_guard text;
begin
  for r in select p.oid, p.proname, pg_get_function_identity_arguments(p.oid) identity_args,
      pg_get_function_arguments(p.oid) definition_args, pg_get_function_result(p.oid) result_type, p.proargnames
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('set_meet_attendance', 'create_meet_invitation',
      'create_meet_invite_link', 'redeem_meet_invite_link', 'approve_meet_attendee', 'remove_meet_attendee', 'respond_meet_invitation')
  loop
    select string_agg(quote_ident(a), ', ') into v_args from unnest(r.proargnames) a;
    if r.proname = 'redeem_meet_invite_link' then
      v_guard := 'perform public.guard_meet_test_access((select meet_id from public.meet_invite_links where token_hash = encode(extensions.digest(p_token, ''sha256''), ''hex'')));';
    else
      v_guard := format('perform public.guard_meet_test_access(p_meet_id, %L, %s);',
        r.proname in ('create_meet_invitation', 'create_meet_invite_link', 'approve_meet_attendee', 'remove_meet_attendee'),
        case when r.proname = 'create_meet_invitation' then 'p_invitee_id'
          when r.proname in ('approve_meet_attendee', 'remove_meet_attendee') then 'p_user_id' else 'null' end);
    end if;
    execute format('alter function public.%I(%s) set schema billing_private', r.proname, r.identity_args);
    execute format('revoke all on function billing_private.%I(%s) from public, anon, authenticated, service_role', r.proname, r.identity_args);
    execute format('create function public.%I(%s) returns %s language plpgsql security definer set search_path = public as $body$ begin %s %s end; $body$',
      r.proname, r.definition_args, r.result_type, v_guard,
      case when r.result_type = 'void' then format('perform billing_private.%I(%s); return;', r.proname, v_args)
        else format('return billing_private.%I(%s);', r.proname, v_args) end);
    execute format('revoke all on function public.%I(%s) from public, anon', r.proname, r.identity_args);
    execute format('grant execute on function public.%I(%s) to authenticated', r.proname, r.identity_args);
  end loop;
end;
$$;

-- Also cover direct table writes and any other security-definer write paths.
create function public.guard_meet_child_test_scope()
returns trigger language plpgsql security definer set search_path = public
as $$
declare v_meet uuid; v_recipient uuid; v_parent public.meets; v_row jsonb;
begin
  v_meet := case when tg_op = 'DELETE' then old.meet_id else new.meet_id end;
  v_row := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  select * into v_parent from public.meets where id = v_meet;
  v_recipient := (v_row->>case when tg_table_name = 'meet_invitations' then 'invitee_id'
    when tg_table_name = 'meet_attendees' then 'user_id' end)::uuid;
  -- Self/account cascade cleanup is not a test-feature grant. RPC removals
  -- still enforce their boundary even when there are no child rows to delete.
  if tg_op = 'DELETE' and (auth.uid() = v_recipient or v_parent.id is null) then return old; end if;
  if auth.uid() is null then
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;
  if v_parent.is_sandbox and tg_op <> 'DELETE' then
    if (tg_table_name = 'meet_invitations' and ((v_row->>'invited_by')::uuid is distinct from v_parent.created_by
      or (auth.uid() <> v_parent.created_by and auth.uid() <> v_recipient)))
      or (tg_table_name = 'meet_invite_links' and ((v_row->>'created_by')::uuid is distinct from v_parent.created_by or auth.uid() <> v_parent.created_by))
      or (tg_table_name = 'meet_attendees' and auth.uid() <> v_recipient and auth.uid() <> v_parent.created_by) then
      raise exception 'Sandbox resource host access required'; end if;
  end if;
  perform public.guard_meet_test_access(v_meet,
    tg_table_name in ('meet_invitations', 'meet_invite_links') and exists (select 1 from public.meets where id = v_meet and created_by = auth.uid()), v_recipient);
  if tg_op = 'UPDATE' and new.meet_id is distinct from old.meet_id then
    raise exception 'Meet reference is immutable'; end if;
  if tg_op = 'DELETE' then return old; else return new; end if;
end;
$$;
create trigger billing_child_scope before insert or update or delete on public.meet_attendees
  for each row execute function public.guard_meet_child_test_scope();
create trigger billing_child_scope before insert or update or delete on public.meet_invitations
  for each row execute function public.guard_meet_child_test_scope();
create trigger billing_child_scope before insert or update or delete on public.meet_invite_links
  for each row execute function public.guard_meet_child_test_scope();

-- Suppress at the queue boundary, covering attendance, updates, invitations,
-- moderation notifications, and future meet notification producers alike.
create function public.suppress_sandbox_meet_notification()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if exists (select 1 from public.meets where is_sandbox and id::text = new.data->>'meet_id') then return null; end if;
  return new;
end;
$$;
create trigger suppress_sandbox_meet_notification before insert on public.notification_events
  for each row execute function public.suppress_sandbox_meet_notification();

revoke all on function public.guard_billing_resource_scope(), public.guard_meet_child_test_scope(),
  public.suppress_sandbox_meet_notification() from public, anon, authenticated;
