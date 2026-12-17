-- Follow-up only: keep existing accounts, memberships, and retryable event history.
alter table public.user_memberships
  add column if not exists billing_environment text
    check (billing_environment in ('PRODUCTION', 'SANDBOX'));
alter table public.billing_events add column if not exists processed_at timestamptz;
comment on column public.user_memberships.current_period_end is
  'For RevenueCat: verified access deadline, possibly a five-minute refresh lease, not necessarily the store billing-period end.';

-- Pin the database independently of the Edge Function environment. On a separate
-- staging project ONLY, an administrator must explicitly set this to SANDBOX:
-- update public.billing_configuration set environment = 'SANDBOX' where singleton;
create table public.billing_configuration (
  singleton boolean primary key default true check (singleton),
  environment text not null default 'PRODUCTION' check (environment in ('PRODUCTION', 'SANDBOX'))
);
insert into public.billing_configuration (singleton) values (true);
alter table public.billing_configuration enable row level security;
revoke all on public.billing_configuration from public, anon, authenticated, service_role;
grant select on public.billing_configuration to service_role;

create table public.billing_reconciliation_state (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  generation bigint not null default 0,
  applied_generation bigint not null default 0
);
alter table public.billing_reconciliation_state enable row level security;
revoke all on public.billing_reconciliation_state from public, anon, authenticated, service_role;
grant select on public.billing_reconciliation_state to service_role;
revoke all on public.billing_events from anon;

create or replace function public.has_active_premium(p_user_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.user_memberships m
    where m.user_id = p_user_id and m.plan = 'premium' and m.status = 'active'
      and (m.current_period_end is null or m.current_period_end > now())
      and (
        coalesce(m.provider, m.billing_provider, '') <> 'revenuecat'
        or (
          m.billing_environment = (select environment from public.billing_configuration where singleton)
          and m.billing_entitlement_id = 'premium'
          and (m.current_period_end is not null or m.provider_product_id = 'lifetime')
        )
      )
  );
$$;
revoke all on function public.has_active_premium(uuid) from public, anon;
grant execute on function public.has_active_premium(uuid) to authenticated, service_role;

create or replace function public.reserve_billing_reconciliation(
  p_user_ids uuid[], p_environment text, p_event_id text default null
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare
  v_user uuid;
  v_generation bigint;
  v_result jsonb := '[]'::jsonb;
begin
  perform 1 from public.billing_configuration
    where singleton and environment = p_environment for share;
  if not found then raise exception 'Billing environment mismatch'; end if;
  if p_user_ids is null or cardinality(p_user_ids) > 50
    or (p_event_id is not null and length(p_event_id) not between 1 and 255) then
    raise exception 'Invalid reservation';
  end if;
  if p_event_id is not null and exists (
    select 1 from public.billing_events where event_id = p_event_id and processed_at is not null
  ) then return jsonb_build_object('duplicate', true); end if;

  -- Sorted locks prevent deadlocks across overlapping transfer/alias batches.
  for v_user in select id from public.profiles where id = any(p_user_ids) order by id loop
    insert into public.billing_reconciliation_state as s (user_id, generation)
      values (v_user, 1)
      on conflict (user_id) do update set generation = s.generation + 1
      returning generation into v_generation;
    v_result := v_result || jsonb_build_array(jsonb_build_object('user_id', v_user, 'generation', v_generation::text));
  end loop;
  return jsonb_build_object('duplicate', false, 'reservations', v_result);
end;
$$;

create or replace function public.apply_billing_reconciliation(
  p_environment text, p_reservations jsonb, p_snapshots jsonb, p_event jsonb default null
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare
  v_entry jsonb;
  v_snapshot jsonb;
  v_user uuid;
  v_generation bigint;
  v_applied bigint;
  v_active boolean;
  v_expiry timestamptz;
  v_event_id text;
begin
  perform 1 from public.billing_configuration
    where singleton and environment = p_environment for share;
  if not found then raise exception 'Billing environment mismatch'; end if;
  if jsonb_typeof(p_reservations) is distinct from 'array'
    or jsonb_typeof(p_snapshots) is distinct from 'array' then raise exception 'Invalid billing batch'; end if;
  if jsonb_array_length(p_reservations) > 50
    or jsonb_array_length(p_reservations) <> jsonb_array_length(p_snapshots)
    or (select count(distinct x->>'user_id') from jsonb_array_elements(p_reservations) x) <> jsonb_array_length(p_reservations)
    or (select count(distinct x->>'user_id') from jsonb_array_elements(p_snapshots) x) <> jsonb_array_length(p_snapshots) then
    raise exception 'Invalid billing batch';
  end if;

  if p_event is not null then
    if jsonb_typeof(p_event) is distinct from 'object'
      or length(coalesce(p_event->>'id', '')) not between 1 and 255
      or length(coalesce(p_event->>'type', '')) not between 1 and 100
      or p_event->>'type' in ('TEST', 'TEMPORARY_ENTITLEMENT_GRANT')
      or (
        ((p_event->>'environment') is null and p_event->>'type' not in ('TRANSFER', 'SUBSCRIBER_ALIAS'))
        or ((p_event->>'environment') is not null and (p_event->>'environment') is distinct from p_environment)
      )
      or octet_length(p_event::text) > 131072 then raise exception 'Invalid billing event'; end if;
    v_event_id := p_event->>'id';
    insert into public.billing_events (event_id, provider, event_type, payload)
      values (v_event_id, 'revenuecat', p_event->>'type', jsonb_build_object('event', p_event))
      on conflict (event_id) do nothing;
    -- Serialize duplicate workers. Old rows without processed_at remain retryable.
    perform 1 from public.billing_events where event_id = v_event_id for update;
    if exists (select 1 from public.billing_events where event_id = v_event_id and processed_at is not null) then
      return jsonb_build_object('duplicate', true);
    end if;
  end if;

  for v_entry in select value from jsonb_array_elements(p_reservations) order by value->>'user_id' loop
    v_user := (v_entry->>'user_id')::uuid;
    select generation, applied_generation into v_generation, v_applied
      from public.billing_reconciliation_state where user_id = v_user for update;
    if not found or v_generation::text is distinct from v_entry->>'generation' or v_applied >= v_generation then
      return jsonb_build_object('applied', false);
    end if;
  end loop;

  -- No membership is touched until EVERY expected generation is still current.
  for v_entry in select value from jsonb_array_elements(p_reservations) order by value->>'user_id' loop
    v_user := (v_entry->>'user_id')::uuid;
    select value into v_snapshot from jsonb_array_elements(p_snapshots) where value->>'user_id' = v_user::text;
    if v_snapshot is null or (v_snapshot->>'environment') is distinct from p_environment
      or jsonb_typeof(v_snapshot->'isPremium') is distinct from 'boolean' then raise exception 'Invalid billing snapshot'; end if;
    v_active := (v_snapshot->>'isPremium')::boolean;
    v_expiry := (v_snapshot->>'expiresAt')::timestamptz;
    if v_active and (
      coalesce(v_snapshot->>'productId', '') not in ('monthly', 'yearly', 'lifetime')
      or (v_snapshot->>'productId' = 'lifetime' and v_expiry is not null)
      or (v_snapshot->>'productId' <> 'lifetime' and (v_expiry is null or not isfinite(v_expiry)))
    ) then raise exception 'Invalid billing product'; end if;
    -- A snapshot may have expired while waiting for a database lock.
    v_active := v_active and (v_expiry is null or v_expiry > clock_timestamp());
    if v_active then
      insert into public.user_memberships as m (
        user_id, plan, status, provider, billing_provider, provider_customer_id,
        billing_entitlement_id, provider_product_id, current_period_end,
        billing_environment, last_billing_event_id, billing_updated_at, updated_at
      ) values (
        v_user, 'premium', 'active', 'revenuecat', 'revenuecat', v_user::text,
        'premium', v_snapshot->>'productId', v_expiry,
        p_environment, v_event_id, now(), now()
      ) on conflict (user_id) do update set
        plan = excluded.plan, status = excluded.status, provider = excluded.provider,
        billing_provider = excluded.billing_provider, provider_customer_id = excluded.provider_customer_id,
        billing_entitlement_id = excluded.billing_entitlement_id, provider_product_id = excluded.provider_product_id,
        provider_subscription_id = null, current_period_start = null, current_period_end = excluded.current_period_end,
        billing_environment = excluded.billing_environment, last_billing_event_id = coalesce(v_event_id, m.last_billing_event_id),
        billing_updated_at = now(), updated_at = now();
    else
      -- No verified RC entitlement must NOT erase a manual/other-provider grant.
      update public.user_memberships set plan = 'free', status = 'inactive',
        current_period_end = null, provider_product_id = null, provider_subscription_id = null,
        billing_environment = p_environment, last_billing_event_id = coalesce(v_event_id, last_billing_event_id),
        billing_updated_at = now(), updated_at = now()
      where user_id = v_user and coalesce(provider, billing_provider) = 'revenuecat';
    end if;
    update public.billing_reconciliation_state set applied_generation = generation where user_id = v_user;
  end loop;
  if v_event_id is not null then
    update public.billing_events set processed_at = now() where event_id = v_event_id;
  end if;
  return jsonb_build_object('applied', true);
end;
$$;

revoke all on function public.reserve_billing_reconciliation(uuid[], text, text) from public, anon, authenticated;
revoke all on function public.apply_billing_reconciliation(text, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.reserve_billing_reconciliation(uuid[], text, text) to service_role;
grant execute on function public.apply_billing_reconciliation(text, jsonb, jsonb, jsonb) to service_role;

drop policy if exists "Users can create their own free membership" on public.user_memberships;
create policy "Users can create their own free membership" on public.user_memberships for insert to authenticated
with check (
  auth.uid() = user_id and plan = 'free' and status = 'active'
  and provider is null and provider_customer_id is null and provider_subscription_id is null
  and billing_provider is null and billing_environment is null and billing_entitlement_id is null
  and provider_product_id is null and last_billing_event_id is null and billing_updated_at is null
  and current_period_start is null and current_period_end is null
);

create or replace function public.enforce_free_car_limit()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  -- Serialize concurrent inserts for the same garage without changing its data.
  perform 1 from public.profiles where id = new.user_id for update;
  if not public.has_active_premium(new.user_id) and exists (
    select 1 from public.cars where user_id = new.user_id and id <> coalesce(new.id, gen_random_uuid())
  ) then raise exception 'Premium is required to add more than one car'; end if;
  return new;
end;
$$;

drop policy if exists "Premium users can create meets" on public.meets;
create policy "Premium users can create meets" on public.meets for insert
with check (auth.uid() = created_by and public.has_active_premium(auth.uid()));
drop policy if exists "Premium users can update their own meets" on public.meets;
create policy "Premium users can update their own meets" on public.meets for update
using (auth.uid() = created_by and public.has_active_premium(auth.uid())) with check (auth.uid() = created_by);
drop policy if exists "Premium users can delete their own meets" on public.meets;
create policy "Premium users can delete their own meets" on public.meets for delete
using (auth.uid() = created_by and public.has_active_premium(auth.uid()));
drop policy if exists "Premium users can manage their own customizations" on public.profile_customizations;
create policy "Premium users can manage their own customizations" on public.profile_customizations for all
using (auth.uid() = user_id and public.has_active_premium(auth.uid()))
with check (auth.uid() = user_id and public.has_active_premium(auth.uid()));

-- Preserve authentication, moderation, and the existing meet insert triggers,
-- including guard_action_rate_limits; only replace the premium predicate.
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
  if not public.has_active_premium(auth.uid()) then raise exception 'Premium membership required to create meets'; end if;
  insert into public.meets (
    title, description, cover_image_url, location_name, address, latitude, longitude,
    start_time, end_time, created_by, is_public, max_attendees, status
  ) values (
    trim(p_title), p_description, p_cover_image_url, trim(p_location_name), nullif(trim(p_address), ''),
    p_latitude, p_longitude, p_start_time, p_end_time, auth.uid(), coalesce(p_is_public, true), p_max_attendees, 'upcoming'
  ) returning * into v_meet;
  return v_meet;
end;
$$;
revoke all on function public.create_meet(text, text, text, text, text, double precision, double precision, timestamptz, timestamptz, boolean, integer) from public;
grant execute on function public.create_meet(text, text, text, text, text, double precision, double precision, timestamptz, timestamptz, boolean, integer) to authenticated;
