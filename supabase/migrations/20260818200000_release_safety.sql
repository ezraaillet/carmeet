-- Follow-up only: preserve production/manual grants, test scopes and audit history.
create table public.account_deletion_requests (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.account_deletion_requests enable row level security;
revoke all on public.account_deletion_requests from public, anon, authenticated, service_role;

create function billing_private.account_deletion_started(p_user_id uuid)
returns boolean language plpgsql stable security definer set search_path = public
as $$
declare v_started boolean := false;
begin
  if exists (select 1 from public.account_deletion_requests where user_id = p_user_id) then return true; end if;
  -- 182100 also persists begin_account_deletion in account_deletion_locks.
  -- Honor either durable marker, including requests begun before that migration.
  if to_regclass('public.account_deletion_locks') is not null then
    execute 'select exists (select 1 from public.account_deletion_locks where user_id = $1)' into v_started using p_user_id;
  end if;
  return v_started;
end;
$$;
revoke all on function billing_private.account_deletion_started(uuid) from public, anon, authenticated, service_role;

create function public.is_active_account_session()
returns boolean language sql stable security definer set search_path = public
as $$
  select current_setting('role', true) is distinct from 'anon'
    and auth.uid() is not null and exists (select 1 from auth.users where id = auth.uid())
    and not public.is_account_restricted(auth.uid()) and not billing_private.account_deletion_started(auth.uid());
$$;
revoke all on function public.is_active_account_session() from public, anon, authenticated, service_role;
grant execute on function public.is_active_account_session() to anon, authenticated;
create or replace function public.is_moderator()
returns boolean language sql stable security definer set search_path = public
as $$
  select public.is_active_account_session() and exists (select 1 from public.moderation_admins where user_id = auth.uid());
$$;

revoke insert, update, truncate on public.friendships from public, anon, authenticated;
revoke update, truncate on public.friend_requests from public, anon, authenticated;
drop policy "friendships insert requester" on public.friendships;
drop policy "friendships update participants" on public.friendships;
drop policy "friend_requests_insert_own" on public.friend_requests;
create policy "friend_requests_insert_own" on public.friend_requests for insert to authenticated
  with check (auth.uid() is not null and from_user_id = auth.uid()
    and to_user_id is not null and to_user_id <> from_user_id and status = 'pending'
    and not public.is_user_blocked(to_user_id) and not public.is_account_restricted(to_user_id));

create or replace function public.accept_friend_request(p_request_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
declare v_req public.friend_requests;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if not public.is_active_account_session() then raise exception 'Account is restricted or unavailable'; end if;
  select * into v_req from public.friend_requests where id = p_request_id for update;
  if not found or v_req.to_user_id is distinct from auth.uid()
    or v_req.from_user_id is null or v_req.from_user_id = auth.uid()
    or v_req.status <> 'pending' then raise exception 'Pending recipient request required'; end if;
  if public.is_user_blocked(v_req.from_user_id) or exists (
    select 1 from public.friendships where canonical_a = least(v_req.from_user_id, v_req.to_user_id)
      and canonical_b = greatest(v_req.from_user_id, v_req.to_user_id) and status = 'blocked'
  ) then raise exception 'User is blocked'; end if;
  if public.is_account_restricted(auth.uid()) or public.is_account_restricted(v_req.from_user_id) then
    raise exception 'Account is restricted'; end if;
  update public.friend_requests set status = 'accepted' where id = p_request_id;
  insert into public.friendships(user_id, friend_id, requested_by, status)
    values (v_req.from_user_id, v_req.to_user_id, v_req.from_user_id, 'accepted')
    on conflict (canonical_a, canonical_b) do update set status = 'accepted', updated_at = now()
      where friendships.status <> 'blocked';
  if not found then raise exception 'User is blocked'; end if;
end;
$$;
create or replace function public.reject_friend_request(p_request_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
declare v_req public.friend_requests;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if not public.is_active_account_session() then raise exception 'Account is restricted or unavailable'; end if;
  select * into v_req from public.friend_requests where id = p_request_id for update;
  if not found or v_req.to_user_id is distinct from auth.uid()
    or v_req.from_user_id is null or v_req.from_user_id = auth.uid()
    or v_req.status <> 'pending' then raise exception 'Pending recipient request required'; end if;
  if public.is_user_blocked(v_req.from_user_id) or exists (
    select 1 from public.friendships where canonical_a = least(v_req.from_user_id, v_req.to_user_id)
      and canonical_b = greatest(v_req.from_user_id, v_req.to_user_id) and status = 'blocked'
  ) then raise exception 'User is blocked'; end if;
  update public.friend_requests set status = 'rejected' where id = p_request_id;
end;
$$;
revoke all on function public.accept_friend_request(uuid), public.reject_friend_request(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.accept_friend_request(uuid), public.reject_friend_request(uuid) to authenticated;
-- Baseline default privileges granted anon explicitly, not just through PUBLIC.
revoke all on function public.enqueue_notification(uuid, text, text, text, jsonb) from public, anon, authenticated;

alter table public.meets add column moderation_removed boolean not null default false;
-- Backfill only still-cancelled meets with a matching actioned meet report.
-- Audit-only entries and later rescheduled/completed meets are not proof that
-- content is currently removed. Preserve timestamps and notifications.
alter table public.meets disable trigger billing_resource_scope;
alter table public.meets disable trigger guard_meets_account;
alter table public.meets disable trigger set_meets_updated_at;
update public.meets m set moderation_removed = true where m.status = 'cancelled' and exists (
  select 1 from public.moderation_actions a join public.content_reports r on r.id = a.report_id
    where a.target_meet_id = m.id and a.action = 'remove_meet' and a.target_user_id is null
      and r.reported_meet_id = m.id and r.status = 'actioned');
alter table public.meets enable trigger set_meets_updated_at;
alter table public.meets enable trigger guard_meets_account;
alter table public.meets enable trigger billing_resource_scope;
create function public.guard_moderation_removal()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if not public.is_moderator() and
    ((tg_op = 'INSERT' and new.moderation_removed)
      or (tg_op = 'UPDATE' and (old.moderation_removed or new.moderation_removed is distinct from old.moderation_removed))) then
    raise exception 'Moderator-owned removal is immutable'; end if;
  return new;
end;
$$;
create trigger guard_moderation_removal before insert or update on public.meets
  for each row execute function public.guard_moderation_removal();

-- Old forged invitations and attendee rows derived from their acceptance are
-- retained as evidence. Only a real host invitation can confer private access.
create or replace function billing_private.can_access_meet(p_meet_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.meets m where m.id = p_meet_id and (
    m.is_public or m.created_by = auth.uid()
    or exists (select 1 from public.meet_invitations i where i.meet_id = m.id and i.invitee_id = auth.uid()
      and i.invited_by = m.created_by and i.status in ('pending', 'accepted'))
  ));
$$;
create or replace function public.can_access_meet(p_meet_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select public.is_active_account_session() and public.can_access_meet_scope(p_meet_id)
    and exists (select 1 from public.meets m where m.id = p_meet_id
      and not m.moderation_removed and not public.is_account_restricted(m.created_by)
      and not public.is_user_blocked(m.created_by))
    and billing_private.can_access_meet(p_meet_id);
$$;
create policy "Meet safety visibility" on public.meets as restrictive for select
  using (public.can_access_meet(id));
create policy "Attendee safety visibility" on public.meet_attendees as restrictive for select
  using (public.can_access_meet(meet_id) and not public.is_user_blocked(user_id)
    and not public.is_account_restricted(user_id));

-- Keep every 1817 wrapper and its scope checks. Extend their common guard,
-- rather than calling the unguarded billing_private implementations directly.
create or replace function public.guard_meet_test_access(p_meet_id uuid, p_host_action boolean default false, p_recipient uuid default null)
returns void language plpgsql stable security definer set search_path = public
as $$
declare v_meet public.meets;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if not public.is_active_account_session() then raise exception 'Account is restricted or unavailable'; end if;
  select * into v_meet from public.meets where id = p_meet_id;
  if not found then return; end if;
  if v_meet.is_sandbox then
    if not public.has_sandbox_premium(auth.uid())
      or (p_recipient is not null and not public.has_sandbox_premium(p_recipient)) then
      raise exception 'Sandbox cohort access required'; end if;
  elsif p_host_action and public.has_sandbox_premium(auth.uid()) and not public.has_active_premium(auth.uid()) then
    raise exception 'Production premium required for real meet management';
  end if;
  if v_meet.moderation_removed or public.is_account_restricted(v_meet.created_by) then raise exception 'Meet is unavailable'; end if;
  if public.is_user_blocked(v_meet.created_by) or (p_recipient is not null and public.is_user_blocked(p_recipient)) then
    raise exception 'User is blocked'; end if;
  if p_recipient is not null and public.is_account_restricted(p_recipient) then raise exception 'Account is restricted'; end if;
end;
$$;

create function public.is_private_meet_host(p_meet_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select public.is_active_account_session()
    and exists (select 1 from public.meets m where m.id = p_meet_id and m.created_by = auth.uid()
      and not m.is_public and not m.moderation_removed
      and case when m.is_sandbox then public.has_sandbox_premium(auth.uid())
        else not (public.has_sandbox_premium(auth.uid()) and not public.has_active_premium(auth.uid())) end);
$$;
drop policy "Hosts can manage meet invitations" on public.meet_invitations;
create policy "Hosts can create private meet invitations" on public.meet_invitations for insert to authenticated
  with check (invited_by = auth.uid() and public.is_private_meet_host(meet_id));
create policy "Hosts can update retained meet invitations" on public.meet_invitations for update to authenticated
  using (invited_by = auth.uid() and exists (select 1 from public.meets m where m.id = meet_id and m.created_by = auth.uid()))
  with check (invited_by = auth.uid() and exists (select 1 from public.meets m where m.id = meet_id and m.created_by = auth.uid()));
create policy "Hosts can delete retained meet invitations" on public.meet_invitations for delete to authenticated
  using (invited_by = auth.uid() and exists (select 1 from public.meets m where m.id = meet_id and m.created_by = auth.uid()));
create policy "Invitation safety visibility" on public.meet_invitations as restrictive for select
  using (public.can_access_meet(meet_id) and not public.is_user_blocked(invitee_id));
-- There is deliberately no new permissive direct link policy. Existing RPCs own
-- link creation, and a future policy cannot allow forged ownership/reparenting.
create or replace function public.guard_meet_child_test_scope()
returns trigger language plpgsql security definer set search_path = public
as $$
declare v_meet uuid; v_recipient uuid; v_parent public.meets; v_row jsonb;
begin
  v_meet := case when tg_op = 'DELETE' then old.meet_id else new.meet_id end;
  v_row := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  select * into v_parent from public.meets where id = v_meet;
  v_recipient := (v_row->>case when tg_table_name = 'meet_invitations' then 'invitee_id'
    when tg_table_name = 'meet_attendees' then 'user_id' end)::uuid;
  -- FK cascades and self withdrawal remain possible after restriction/expiry.
  if tg_op = 'DELETE' and (auth.uid() = v_recipient or v_parent.id is null
    or (v_recipient is not null and not exists (select 1 from auth.users where id = v_recipient))
    or not exists (select 1 from auth.users where id = auth.uid())) then return old; end if;
  if tg_op = 'UPDATE' and (new.meet_id is distinct from old.meet_id
    or (tg_table_name = 'meet_invitations' and
      (v_row->>'invitee_id' is distinct from to_jsonb(old)->>'invitee_id'
        or (v_row->>'invited_by' is distinct from to_jsonb(old)->>'invited_by' and not (
          (to_jsonb(old)->>'invited_by')::uuid is distinct from v_parent.created_by
          and (v_row->>'invited_by')::uuid = v_parent.created_by
          and auth.uid() in (v_parent.created_by, v_recipient)))))
    or (tg_table_name = 'meet_invite_links' and
      (v_row->>'created_by' is distinct from to_jsonb(old)->>'created_by'
        or v_row->>'token_hash' is distinct from to_jsonb(old)->>'token_hash'))) then
    raise exception 'Meet child identity is immutable'; end if;
  if tg_op <> 'DELETE' and tg_table_name = 'meet_invitations'
    and ((v_row->>'invited_by')::uuid is distinct from v_parent.created_by or (tg_op = 'INSERT' and v_parent.is_public)) then
    raise exception 'Private meet parent ownership required'; end if;
  if tg_table_name = 'meet_invite_links'
    and ((v_row->>'created_by')::uuid is distinct from v_parent.created_by or (tg_op = 'INSERT' and v_parent.is_public)
      or (auth.uid() is not null and auth.uid() <> v_parent.created_by)) then
    raise exception 'Private meet parent ownership required'; end if;
  if auth.uid() is null then
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;
  if v_parent.is_sandbox and tg_op <> 'DELETE' and
    ((tg_table_name = 'meet_invitations' and auth.uid() <> v_parent.created_by and auth.uid() <> v_recipient)
      or (tg_table_name = 'meet_attendees' and auth.uid() <> v_recipient and auth.uid() <> v_parent.created_by)) then
    raise exception 'Sandbox resource host access required'; end if;
  perform public.guard_meet_test_access(v_meet,
    tg_table_name in ('meet_invitations', 'meet_invite_links') and v_parent.created_by = auth.uid(), v_recipient);
  if tg_op = 'DELETE' then return old; else return new; end if;
end;
$$;

-- An explicit genuine host invite or valid link redemption may repair the
-- inviter on a retained old forged row, without deleting the row or its history.
do $$
begin
  execute replace(pg_get_functiondef('billing_private.create_meet_invitation(uuid,uuid)'::regprocedure),
    'on conflict (meet_id, invitee_id) do update set status = ''pending'', updated_at = now()',
    'on conflict (meet_id, invitee_id) do update set invited_by = excluded.invited_by, status = ''pending'', updated_at = now()');
end;
$$;

-- Approval is host-owned, not inferred from a guest's current RSVP or response.
alter table public.meet_invitations add column approved_at timestamptz;
update public.meet_invitations i set approved_at = a.updated_at from public.meet_attendees a
  where a.meet_id = i.meet_id and a.user_id = i.invitee_id
    and a.status in ('going', 'interested') and i.status = 'accepted'
    and exists (select 1 from public.meets m where m.id = i.meet_id and m.created_by = i.invited_by);
create function public.guard_invitation_approval()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if new.status in ('pending', 'declined', 'revoked') then new.approved_at := null; end if;
  if new.approved_at is not null and (tg_op = 'INSERT' or new.approved_at is distinct from old.approved_at)
    and auth.uid() is distinct from new.invited_by then raise exception 'Host approval required'; end if;
  return new;
end;
$$;
create trigger guard_invitation_approval before insert or update on public.meet_invitations
  for each row execute function public.guard_invitation_approval();

create or replace function billing_private.redeem_meet_invite_link(p_token text)
returns uuid language plpgsql security definer set search_path = public
as $$
declare v_link public.meet_invite_links; v_meet public.meets;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  select * into v_link from public.meet_invite_links
    where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
      and revoked_at is null and (expires_at is null or expires_at > now());
  if not found then raise exception 'Invite link is invalid or expired'; end if;
  select * into v_meet from public.meets where id = v_link.meet_id for update;
  if not found or (not v_meet.is_public and v_meet.status <> 'upcoming') then raise exception 'Meet is unavailable'; end if;
  if v_link.created_by is distinct from v_meet.created_by then raise exception 'Invite link is invalid or expired'; end if;
  -- Reopening a valid link is not a host re-invitation. Keep the response,
  -- approval and RSVP exactly as they were, including a withdrawn RSVP.
  if v_meet.is_public or exists (select 1 from public.meet_invitations i
    where i.meet_id = v_meet.id and i.invitee_id = auth.uid()
      and i.invited_by = v_meet.created_by and i.status = 'accepted') then return v_meet.id; end if;
  insert into public.meet_invitations(meet_id, invitee_id, invited_by)
    values (v_meet.id, auth.uid(), v_meet.created_by)
    on conflict (meet_id, invitee_id) do update set invited_by = excluded.invited_by, status = 'pending', updated_at = now();
  insert into public.meet_attendees(meet_id, user_id, status, updated_at)
    values (v_meet.id, auth.uid(), 'pending', now()) on conflict (meet_id, user_id) do nothing;
  return v_meet.id;
end;
$$;

create or replace function billing_private.set_meet_attendance(p_meet_id uuid, p_status text)
returns public.meet_attendees language plpgsql security definer set search_path = public
as $$
declare v_meet public.meets; v_attendance public.meet_attendees;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  select * into v_meet from public.meets where id = p_meet_id for update;
  if not found then raise exception 'Meet not found'; end if;
  if v_meet.status <> 'upcoming' then raise exception 'This meet is no longer accepting attendance'; end if;
  if p_status is null then
    delete from public.meet_attendees where meet_id = p_meet_id and user_id = auth.uid();
    return null;
  end if;
  if p_status not in ('going', 'interested') then raise exception 'Invalid attendance status'; end if;
  if not v_meet.is_public and v_meet.created_by <> auth.uid() and not exists (
    select 1 from public.meet_invitations where meet_id = p_meet_id and invitee_id = auth.uid()
      and invited_by = v_meet.created_by and status = 'accepted' and approved_at is not null
  ) then raise exception 'This private meet is awaiting host approval'; end if;
  if p_status = 'going' and v_meet.max_attendees is not null
    and not exists (select 1 from public.meet_attendees where meet_id = p_meet_id and user_id = auth.uid() and status = 'going')
    and (select count(*) from public.meet_attendees where meet_id = p_meet_id and status = 'going') >= v_meet.max_attendees then
    raise exception 'This meet is full'; end if;
  insert into public.meet_attendees(meet_id, user_id, status, updated_at)
    values (p_meet_id, auth.uid(), p_status, now())
    on conflict (meet_id, user_id) do update set status = excluded.status, updated_at = now()
    returning * into v_attendance;
  return v_attendance;
end;
$$;
create or replace function billing_private.approve_meet_attendee(p_meet_id uuid, p_user_id uuid, p_status text default 'going')
returns public.meet_attendees language plpgsql security definer set search_path = public
as $$
declare v_meet public.meets; v_row public.meet_attendees;
begin
  select * into v_meet from public.meets where id = p_meet_id for update;
  if not found or v_meet.created_by is distinct from auth.uid() then raise exception 'Host access required'; end if;
  if v_meet.status <> 'upcoming' then raise exception 'Meet is unavailable'; end if;
  if p_status is null or p_status not in ('going', 'interested') then raise exception 'Invalid approval status'; end if;
  if not v_meet.is_public and not exists (select 1 from public.meet_invitations
    where meet_id = p_meet_id and invitee_id = p_user_id and invited_by = v_meet.created_by
      and status in ('pending', 'accepted')) then raise exception 'Attendee request not found'; end if;
  if p_status = 'going' and v_meet.max_attendees is not null
    and not exists (select 1 from public.meet_attendees where meet_id = p_meet_id and user_id = p_user_id and status = 'going')
    and (select count(*) from public.meet_attendees where meet_id = p_meet_id and status = 'going') >= v_meet.max_attendees then
    raise exception 'This meet is full'; end if;
  update public.meet_attendees set status = p_status, updated_at = now()
    where meet_id = p_meet_id and user_id = p_user_id returning * into v_row;
  if not found then raise exception 'Attendee request not found'; end if;
  update public.meet_invitations set status = 'accepted', approved_at = now(), updated_at = now()
    where meet_id = p_meet_id and invitee_id = p_user_id and status <> 'revoked';
  return v_row;
end;
$$;

create or replace function public.moderate_report(p_report_id uuid, p_action text, p_notes text default null)
returns void language plpgsql security definer set search_path = public
as $$
declare v_report public.content_reports;
begin
  if not public.is_moderator() then raise exception 'Moderator access required'; end if;
  if p_action is null or p_action not in ('warn', 'suspend', 'ban', 'reinstate', 'remove_meet', 'dismiss') then
    raise exception 'Invalid moderation action'; end if;
  select * into v_report from public.content_reports where id = p_report_id for update;
  if not found then raise exception 'Report not found'; end if;
  update public.content_reports set status = case when p_action = 'dismiss' then 'dismissed' else 'actioned' end where id = p_report_id;
  if p_action = 'remove_meet' and v_report.reported_meet_id is not null then
    update public.meets set status = 'cancelled', moderation_removed = true where id = v_report.reported_meet_id;
  elsif v_report.reported_user_id is not null and p_action in ('warn', 'suspend', 'ban', 'reinstate') then
    insert into public.account_moderation(user_id, status, reason, expires_at, updated_by, updated_at)
      values (v_report.reported_user_id, case p_action when 'warn' then 'warned' when 'suspend' then 'suspended'
        when 'ban' then 'banned' else 'active' end, p_notes,
        case when p_action = 'suspend' then now() + interval '7 days' end, auth.uid(), now())
      on conflict (user_id) do update set status = excluded.status, reason = excluded.reason,
        expires_at = excluded.expires_at, updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  end if;
  insert into public.moderation_actions(admin_id, report_id, target_user_id, target_meet_id, action, notes)
    values (auth.uid(), p_report_id, v_report.reported_user_id, v_report.reported_meet_id, p_action, p_notes);
end;
$$;

create or replace function public.guard_restricted_account()
returns trigger language plpgsql security definer set search_path = public
as $$
declare v_user uuid;
begin
  if public.is_moderator() then return new; end if;
  v_user := (to_jsonb(new)->>case when tg_table_name = 'meets' then 'created_by'
    when tg_table_name = 'profiles' then 'id'
    when tg_table_name = 'friend_requests' then 'from_user_id' else 'user_id' end)::uuid;
  if public.is_account_restricted(v_user) then raise exception 'Account is restricted'; end if;
  if billing_private.account_deletion_started(v_user) then
    raise exception 'Account deletion is in progress'; end if;
  return new;
end;
$$;
create trigger guard_profiles_account before insert or update on public.profiles
  for each row execute function public.guard_restricted_account();
create trigger guard_cars_account before insert or update on public.cars
  for each row execute function public.guard_restricted_account();
create policy "Restricted profile visibility" on public.profiles as restrictive for select
  using (current_setting('role', true) is distinct from 'anon' and
    (auth.uid() = id or (public.is_active_account_session() and not public.is_account_restricted(id) and not public.is_user_blocked(id))));
create policy "Restricted car visibility" on public.cars as restrictive for select
  using (current_setting('role', true) is distinct from 'anon' and
    (auth.uid() = user_id or (public.is_active_account_session() and not public.is_account_restricted(user_id) and not public.is_user_blocked(user_id))));
create policy "Restricted customization visibility" on public.profile_customizations as restrictive for select
  using (current_setting('role', true) is distinct from 'anon' and
    (auth.uid() = user_id or (public.is_active_account_session() and not public.is_account_restricted(user_id) and not public.is_user_blocked(user_id))));
create policy "Restricted location visibility" on public.locations as restrictive for select
  using (current_setting('role', true) is distinct from 'anon' and
    (auth.uid() = user_id or (public.is_active_account_session() and not public.is_account_restricted(user_id))));
-- The public-discovery RPC is SECURITY DEFINER, so its SQL needs the same gate.
do $$
begin
  execute replace(replace(pg_get_functiondef('public.get_nearby_public_locations(double precision,double precision,double precision)'::regprocedure),
    'and not public.is_user_blocked(l.user_id)',
    'and not public.is_user_blocked(l.user_id) and not public.is_account_restricted(l.user_id)'),
    'where auth.uid() is not null', 'where public.is_active_account_session()');
end;
$$;

-- FK anonymization must not violate target checks or erase evidence.
alter table public.content_reports
  alter column reporter_id drop not null,
  drop constraint content_reports_reporter_id_fkey,
  drop constraint content_reports_reported_user_id_fkey,
  drop constraint content_reports_reported_meet_id_fkey,
  drop constraint content_reports_one_target,
  add constraint content_reports_reporter_id_fkey foreign key (reporter_id) references auth.users(id) on delete set null,
  add constraint content_reports_reported_user_id_fkey foreign key (reported_user_id) references auth.users(id) on delete set null,
  add constraint content_reports_reported_meet_id_fkey foreign key (reported_meet_id) references public.meets(id) on delete set null,
  add constraint content_reports_one_target check (num_nonnulls(reported_user_id, reported_meet_id) <= 1);
alter table public.moderation_actions
  alter column admin_id drop not null,
  drop constraint moderation_actions_admin_id_fkey,
  drop constraint moderation_actions_target_check,
  add constraint moderation_actions_admin_id_fkey foreign key (admin_id) references auth.users(id) on delete set null;
alter table public.moderation_appeals
  alter column user_id drop not null,
  drop constraint moderation_appeals_user_id_fkey,
  add constraint moderation_appeals_user_id_fkey foreign key (user_id) references auth.users(id) on delete set null;
-- Archived appeals can still be reviewed, but cannot notify or reinstate a
-- deleted account. Retain the original authentication and decision semantics.
do $$
begin
  execute replace(pg_get_functiondef('public.review_moderation_appeal(uuid,text,text)'::regprocedure),
    'if p_status = ''approved'' then',
    'if v_appeal.user_id is null then return; end if; if p_status = ''approved'' then');
end;
$$;
drop index public.content_reports_user_once;
drop index public.content_reports_meet_once;
create unique index content_reports_user_once on public.content_reports(reporter_id, reported_user_id)
  where reported_user_id is not null and status = 'pending';
create unique index content_reports_meet_once on public.content_reports(reporter_id, reported_meet_id)
  where reported_meet_id is not null and status = 'pending';

-- A retryable Edge cleanup needs a durable write barrier between API batches.
create function public.begin_account_deletion(p_user_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
begin
  if p_user_id is null then raise exception 'User identity required'; end if;
  perform 1 from auth.users where id = p_user_id for update;
  if not found then return; end if;
  insert into public.account_deletion_requests(user_id) values (p_user_id) on conflict do nothing;
end;
$$;
create function public.list_account_storage_objects(p_user_id uuid, p_limit integer default 100)
returns table(bucket_id text, name text) language plpgsql security definer set search_path = public
as $$
begin
  if p_user_id is null then raise exception 'User identity required'; end if;
  return query select o.bucket_id, o.name from storage.objects o
    where to_jsonb(o)->>'owner' = p_user_id::text or lower(to_jsonb(o)->>'owner_id') = p_user_id::text
    order by o.bucket_id, o.name limit greatest(1, least(coalesce(p_limit, 100), 100));
end;
$$;

-- Supabase Storage historically uses owner uuid and now owner_id text. Reading
-- row JSON supports either schema (and both during upgrades), without SQL DELETE.
create function billing_private.assert_no_owned_storage(p_user_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
begin
  if exists (select 1 from storage.objects o where to_jsonb(o)->>'owner' = p_user_id::text
    or lower(to_jsonb(o)->>'owner_id') = p_user_id::text) then
    raise exception 'Storage cleanup required: use delete-account before deleting account data'; end if;
end;
$$;
create function public.guard_account_storage_deletion()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform billing_private.assert_no_owned_storage(old.id);
  return old;
end;
$$;
create trigger guard_account_storage_deletion before delete on auth.users
  for each row execute function public.guard_account_storage_deletion();
create trigger guard_profile_storage_deletion before delete on public.profiles
  for each row execute function public.guard_account_storage_deletion();

create function public.guard_storage_account_owner()
returns trigger language plpgsql security definer set search_path = public
as $$
declare v_owner text;
begin
  for v_owner in select distinct x from unnest(array[to_jsonb(new)->>'owner', to_jsonb(new)->>'owner_id']) x where x is not null loop
    -- Storage also supports non-user service identities; only UUID user owners
    -- participate in auth deletion locking. Never change existing object rows.
    if v_owner ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      perform 1 from auth.users where id = v_owner::uuid for key share;
      if not found then raise exception 'Storage owner account is unavailable'; end if;
      if billing_private.account_deletion_started(v_owner::uuid) then
        raise exception 'Account deletion is in progress'; end if;
    end if;
  end loop;
  return new;
end;
$$;
create trigger guard_storage_account_owner before insert or update on storage.objects
  for each row execute function public.guard_storage_account_owner();

create function public.delete_account_data(p_user_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
begin
  perform public.begin_account_deletion(p_user_id);
  if exists (select 1 from auth.users where id = p_user_id) and not billing_private.account_deletion_started(p_user_id) then
    raise exception 'Account deletion marker required'; end if;
  perform 1 from public.profiles where id = p_user_id for update;
  perform billing_private.assert_no_owned_storage(p_user_id);
  delete from auth.users where id = p_user_id;
end;
$$;
create or replace function public.delete_my_account()
returns void language plpgsql security definer set search_path = public
as $$
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  perform public.delete_account_data(auth.uid());
end;
$$;
revoke all on function public.delete_account_data(uuid) from public, anon, authenticated, service_role;
grant execute on function public.delete_account_data(uuid) to service_role;
revoke all on function public.begin_account_deletion(uuid), public.list_account_storage_objects(uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.begin_account_deletion(uuid), public.list_account_storage_objects(uuid, integer) to service_role;
revoke all on function public.delete_my_account() from public, anon, authenticated, service_role;
grant execute on function public.delete_my_account() to authenticated;

alter table public.profiles add column social_handles_sandbox text[] not null default '{}';
create function public.guard_paid_social_handles()
returns trigger language plpgsql security definer set search_path = public
as $$
declare v_field text; v_new text; v_old text; v_scopes text[] := '{}'; v_production boolean; v_test boolean;
begin
  if tg_op = 'UPDATE' then
    if new.social_handles_sandbox is distinct from old.social_handles_sandbox then raise exception 'Social handle scope is server-owned'; end if;
    v_scopes := old.social_handles_sandbox;
  end if;
  v_production := public.has_active_premium(new.id);
  v_test := public.has_sandbox_premium(new.id);
  foreach v_field in array array['instagram_handle', 'tiktok_handle', 'youtube_handle', 'twitter_handle', 'snapchat_handle'] loop
    v_new := to_jsonb(new)->>v_field;
    v_old := case when tg_op = 'UPDATE' then to_jsonb(old)->>v_field end;
    if tg_op = 'INSERT' or v_new is distinct from v_old then
      v_scopes := array_remove(v_scopes, v_field);
      -- Unchanged legacy payload fields and clearing handles remain free. Only
      -- explicitly changed nonempty values acquire the caller's current scope.
      if nullif(trim(v_new), '') is not null then
        if not v_production and not v_test then raise exception 'Premium required to change social handles'; end if;
        if not v_production then v_scopes := array_append(v_scopes, v_field); end if;
      end if;
    end if;
  end loop;
  new.social_handles_sandbox := v_scopes;
  return new;
end;
$$;
create trigger guard_paid_social_handles before insert or update on public.profiles
  for each row execute function public.guard_paid_social_handles();

-- SECURITY INVOKER is intentional: both the profile and customization queries
-- obey the caller's RLS. No membership rows or billing attributes are returned.
create function public.get_profile_presentations(p_user_ids uuid[])
returns table(user_id uuid, is_active_premium boolean, accent_color text)
language sql stable security invoker set search_path = public
as $$
  select p.id, e.active,
    case when e.active and (not c.is_sandbox or (public.has_sandbox_premium(p.id)
      and (p.id = auth.uid() or public.has_sandbox_premium(auth.uid())))) then c.accent_color end
  from public.profiles p
  cross join lateral (select not public.is_account_restricted(p.id) and
    (public.has_active_premium(p.id) or (public.has_sandbox_premium(p.id)
      and (p.id = auth.uid() or public.has_sandbox_premium(auth.uid())))) as active) e
  left join public.profile_customizations c on c.user_id = p.id
  where public.is_active_account_session() and p.id = any(p_user_ids);
$$;
create function public.get_readable_profiles(p_user_ids uuid[])
returns setof public.profiles language plpgsql stable security invoker set search_path = public
as $$
declare v_profile public.profiles; v_field text; v_production boolean; v_test boolean;
begin
  for v_profile in select * from public.profiles where public.is_active_account_session() and id = any(p_user_ids) loop
    v_production := not public.is_account_restricted(v_profile.id) and public.has_active_premium(v_profile.id);
    v_test := not public.is_account_restricted(v_profile.id) and public.has_sandbox_premium(v_profile.id)
      and (v_profile.id = auth.uid() or public.has_sandbox_premium(auth.uid()));
    foreach v_field in array array['instagram_handle', 'tiktok_handle', 'youtube_handle', 'twitter_handle', 'snapchat_handle'] loop
      if not (case when v_field = any(v_profile.social_handles_sandbox) then v_test else v_production end) then
        v_profile := jsonb_populate_record(v_profile, jsonb_build_object(v_field, null));
      end if;
    end loop;
    return next v_profile;
  end loop;
end;
$$;
revoke all on function public.get_profile_presentations(uuid[]), public.get_readable_profiles(uuid[]), public.is_private_meet_host(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.get_profile_presentations(uuid[]), public.get_readable_profiles(uuid[]), public.is_private_meet_host(uuid) to authenticated;
revoke all on function billing_private.assert_no_owned_storage(uuid) from public, anon, authenticated, service_role;
revoke all on function public.guard_account_storage_deletion(), public.guard_storage_account_owner(),
  public.guard_moderation_removal(), public.guard_invitation_approval(), public.guard_paid_social_handles()
  from public, anon, authenticated, service_role;

-- TRUNCATE bypasses RLS. Remove that capability without disturbing the shipped
-- SELECT/write/function grants, including defaults used by later migrations.
revoke truncate on all tables in schema public from public, anon, authenticated;
alter default privileges for role postgres in schema public revoke truncate on tables from public, anon, authenticated;

-- Realtime subscriptions:
do $$
declare v_table text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach v_table in array array['profiles', 'user_blocks', 'meet_invitations', 'notification_events', 'user_home_privacy'] loop
      if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
        and schemaname = 'public' and tablename = v_table) then
        execute format('alter publication supabase_realtime add table public.%I', v_table);
      end if;
    end loop;
  end if;
end;
$$;
