-- Notify invitees and support in-app invitation responses.

alter table public.notification_events
  add column if not exists read_at timestamptz;

create or replace function public.enqueue_meet_invitation_notification()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_meet public.meets;
  v_host_name text;
begin
  select * into v_meet from public.meets where id = new.meet_id;
  select coalesce(display_name, username, 'A friend') into v_host_name
  from public.profiles where id = new.invited_by;

  perform public.enqueue_notification(
    new.invitee_id,
    'meet_invitation',
    'Private meet invitation',
    coalesce(v_host_name, 'A friend') || ' invited you to ' || coalesce(v_meet.title, 'a private meet') || '.',
    jsonb_build_object(
      'meet_id', new.meet_id,
      'invitation_id', new.id,
      'user_id', new.invited_by
    )
  );
  return new;
end;
$$;

drop trigger if exists enqueue_meet_invitation_notification on public.meet_invitations;
create trigger enqueue_meet_invitation_notification
after insert on public.meet_invitations
for each row execute function public.enqueue_meet_invitation_notification();

create or replace function public.respond_meet_invitation(
  p_meet_id uuid,
  p_status text
)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if p_status not in ('accepted', 'declined') then
    raise exception 'Invalid invitation response';
  end if;

  if not exists (
    select 1 from public.meet_invitations
    where meet_id = p_meet_id and invitee_id = auth.uid() and status = 'pending'
  ) then
    raise exception 'Invitation not found';
  end if;

  update public.meet_invitations
  set status = p_status, updated_at = now()
  where meet_id = p_meet_id and invitee_id = auth.uid();

  if p_status = 'accepted' then
    insert into public.meet_attendees (meet_id, user_id, status, updated_at)
    values (p_meet_id, auth.uid(), 'pending', now())
    on conflict (meet_id, user_id) do update set status = 'pending', updated_at = now();
  else
    delete from public.meet_attendees
    where meet_id = p_meet_id and user_id = auth.uid();
  end if;

  update public.notification_events
  set read_at = now()
  where recipient_user_id = auth.uid()
    and notification_type = 'meet_invitation'
    and data->>'meet_id' = p_meet_id::text
    and read_at is null;
end;
$$;

create or replace function public.set_meet_attendance(
  p_meet_id uuid,
  p_status text
)
returns public.meet_attendees
language plpgsql security definer set search_path = public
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

  if not v_meet.is_public and v_meet.created_by <> auth.uid()
    and not exists (
      select 1 from public.meet_attendees
      where meet_id = p_meet_id and user_id = auth.uid() and status in ('going', 'interested')
    ) then
    raise exception 'This private meet is awaiting host approval';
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

revoke all on function public.respond_meet_invitation(uuid, text) from public;
grant execute on function public.respond_meet_invitation(uuid, text) to authenticated;
