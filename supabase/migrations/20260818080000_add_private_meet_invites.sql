-- Private meet invitations, share links, host approval, and attendee removal.

create table if not exists public.meet_invitations (
  id uuid primary key default gen_random_uuid(),
  meet_id uuid not null references public.meets(id) on delete cascade,
  invitee_id uuid not null references auth.users(id) on delete cascade,
  invited_by uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined', 'revoked')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (meet_id, invitee_id)
);

create table if not exists public.meet_invite_links (
  id uuid primary key default gen_random_uuid(),
  meet_id uuid not null references public.meets(id) on delete cascade,
  token_hash text not null unique,
  created_by uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.meet_attendees drop constraint if exists meet_attendees_status_check;
alter table public.meet_attendees add constraint meet_attendees_status_check
  check (status = any (array['pending', 'going', 'interested']));

alter table public.meet_invitations enable row level security;
alter table public.meet_invite_links enable row level security;

drop policy if exists "Users can view meet invitations" on public.meet_invitations;
create policy "Users can view meet invitations"
on public.meet_invitations for select
using (auth.uid() = invitee_id or auth.uid() = invited_by);

drop policy if exists "Hosts can manage meet invitations" on public.meet_invitations;
create policy "Hosts can manage meet invitations"
on public.meet_invitations for all
using (auth.uid() = invited_by)
with check (auth.uid() = invited_by);

create or replace function public.can_access_meet(p_meet_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.meets m
    where m.id = p_meet_id
      and (
        m.is_public
        or m.created_by = auth.uid()
        or exists (
          select 1 from public.meet_attendees a
          where a.meet_id = m.id and a.user_id = auth.uid()
            and a.status in ('pending', 'going', 'interested')
        )
        or exists (
          select 1 from public.meet_invitations i
          where i.meet_id = m.id and i.invitee_id = auth.uid()
            and i.status in ('pending', 'accepted')
        )
      )
  );
$$;

drop policy if exists "Users can view accessible meets" on public.meets;
create policy "Users can view accessible meets"
on public.meets for select
using (public.can_access_meet(id));

drop policy if exists "Users can view accessible meet attendees" on public.meet_attendees;
create policy "Users can view accessible meet attendees"
on public.meet_attendees for select
using (auth.uid() = user_id or exists (
  select 1 from public.meets m
  where m.id = meet_attendees.meet_id
    and (m.is_public or m.created_by = auth.uid())
));

drop policy if exists "Users can join meets" on public.meet_attendees;
drop policy if exists "Users can update their attendance" on public.meet_attendees;
drop policy if exists "Users can leave meets" on public.meet_attendees;

create or replace function public.set_meet_attendance(
  p_meet_id uuid,
  p_status text
)
returns public.meet_attendees
language plpgsql
security definer
set search_path = public
as $$
declare
  v_meet public.meets;
  v_attendance public.meet_attendees;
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

  if not v_meet.is_public and v_meet.created_by <> auth.uid() then
    if not exists (
      select 1 from public.meet_invitations
      where meet_id = p_meet_id and invitee_id = auth.uid() and status = 'accepted'
    ) then
      raise exception 'This private meet requires an approved invitation';
    end if;
  end if;

  if p_status = 'going' and v_meet.max_attendees is not null
    and not exists (select 1 from public.meet_attendees where meet_id = p_meet_id and user_id = auth.uid() and status = 'going')
    and (select count(*) from public.meet_attendees where meet_id = p_meet_id and status = 'going') >= v_meet.max_attendees then
    raise exception 'This meet is full';
  end if;

  insert into public.meet_attendees (meet_id, user_id, status, updated_at)
  values (p_meet_id, auth.uid(), p_status, now())
  on conflict (meet_id, user_id) do update set status = excluded.status, updated_at = now()
  returning * into v_attendance;
  return v_attendance;
end;
$$;

create or replace function public.create_meet_invitation(p_meet_id uuid, p_invitee_id uuid)
returns public.meet_invitations
language plpgsql security definer set search_path = public
as $$
declare v_invitation public.meet_invitations;
begin
  if not exists (select 1 from public.meets where id = p_meet_id and created_by = auth.uid()) then raise exception 'Host access required'; end if;
  if p_invitee_id = auth.uid() then raise exception 'Cannot invite yourself'; end if;
  insert into public.meet_invitations (meet_id, invitee_id, invited_by)
  values (p_meet_id, p_invitee_id, auth.uid())
  on conflict (meet_id, invitee_id) do update set status = 'pending', updated_at = now()
  returning * into v_invitation;
  return v_invitation;
end;
$$;

create or replace function public.create_meet_invite_link(p_meet_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare v_token text := encode(gen_random_bytes(24), 'hex');
begin
  if not exists (select 1 from public.meets where id = p_meet_id and created_by = auth.uid() and not is_public) then raise exception 'Private meet host access required'; end if;
  insert into public.meet_invite_links (meet_id, token_hash, created_by)
  values (p_meet_id, encode(digest(v_token, 'sha256'), 'hex'), auth.uid());
  return v_token;
end;
$$;

create or replace function public.redeem_meet_invite_link(p_token text)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare v_link public.meet_invite_links; v_meet public.meets;
begin
  select * into v_link from public.meet_invite_links
  where token_hash = encode(digest(p_token, 'sha256'), 'hex')
    and revoked_at is null and (expires_at is null or expires_at > now());
  if not found then raise exception 'Invite link is invalid or expired'; end if;
  select * into v_meet from public.meets where id = v_link.meet_id;
  if not found or v_meet.is_public = false and v_meet.status <> 'upcoming' then raise exception 'Meet is unavailable'; end if;

  insert into public.meet_invitations (meet_id, invitee_id, invited_by)
  values (v_link.meet_id, auth.uid(), v_link.created_by)
  on conflict (meet_id, invitee_id) do update set status = 'pending', updated_at = now();
  insert into public.meet_attendees (meet_id, user_id, status, updated_at)
  values (v_link.meet_id, auth.uid(), 'pending', now())
  on conflict (meet_id, user_id) do nothing;
  return v_link.meet_id;
end;
$$;

create or replace function public.approve_meet_attendee(p_meet_id uuid, p_user_id uuid, p_status text default 'going')
returns public.meet_attendees
language plpgsql security definer set search_path = public
as $$
declare v_row public.meet_attendees;
begin
  if not exists (select 1 from public.meets where id = p_meet_id and created_by = auth.uid()) then raise exception 'Host access required'; end if;
  if p_status not in ('going', 'interested') then raise exception 'Invalid approval status'; end if;
  update public.meet_invitations set status = 'accepted', updated_at = now() where meet_id = p_meet_id and invitee_id = p_user_id;
  update public.meet_attendees set status = p_status, updated_at = now() where meet_id = p_meet_id and user_id = p_user_id returning * into v_row;
  if not found then raise exception 'Attendee request not found'; end if;
  return v_row;
end;
$$;

create or replace function public.remove_meet_attendee(p_meet_id uuid, p_user_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
begin
  if not exists (select 1 from public.meets where id = p_meet_id and created_by = auth.uid()) then raise exception 'Host access required'; end if;
  delete from public.meet_attendees where meet_id = p_meet_id and user_id = p_user_id;
  update public.meet_invitations set status = 'revoked', updated_at = now() where meet_id = p_meet_id and invitee_id = p_user_id;
end;
$$;

revoke all on function public.create_meet_invitation(uuid, uuid) from public;
revoke all on function public.create_meet_invite_link(uuid) from public;
revoke all on function public.redeem_meet_invite_link(text) from public;
revoke all on function public.approve_meet_attendee(uuid, uuid, text) from public;
revoke all on function public.remove_meet_attendee(uuid, uuid) from public;
grant execute on function public.create_meet_invitation(uuid, uuid) to authenticated;
grant execute on function public.create_meet_invite_link(uuid) to authenticated;
grant execute on function public.redeem_meet_invite_link(text) to authenticated;
grant execute on function public.approve_meet_attendee(uuid, uuid, text) to authenticated;
grant execute on function public.remove_meet_attendee(uuid, uuid) to authenticated;
