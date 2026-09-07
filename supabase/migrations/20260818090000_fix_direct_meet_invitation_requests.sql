-- Direct invitations should create a pending attendee request for host approval.

create or replace function public.create_meet_invitation(p_meet_id uuid, p_invitee_id uuid)
returns public.meet_invitations
language plpgsql security definer set search_path = public
as $$
declare
  v_invitation public.meet_invitations;
begin
  if not exists (
    select 1 from public.meets
    where id = p_meet_id and created_by = auth.uid() and not is_public
  ) then
    raise exception 'Private meet host access required';
  end if;
  if p_invitee_id = auth.uid() then raise exception 'Cannot invite yourself'; end if;

  insert into public.meet_invitations (meet_id, invitee_id, invited_by)
  values (p_meet_id, p_invitee_id, auth.uid())
  on conflict (meet_id, invitee_id) do update set status = 'pending', updated_at = now()
  returning * into v_invitation;

  insert into public.meet_attendees (meet_id, user_id, status, updated_at)
  values (p_meet_id, p_invitee_id, 'pending', now())
  on conflict (meet_id, user_id) do update set status = 'pending', updated_at = now();

  return v_invitation;
end;
$$;
