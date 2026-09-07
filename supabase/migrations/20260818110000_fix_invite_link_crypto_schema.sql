-- pgcrypto is installed in the extensions schema on the remote project.

create or replace function public.create_meet_invite_link(p_meet_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare v_token text := encode(extensions.gen_random_bytes(24), 'hex');
begin
  if not exists (
    select 1 from public.meets
    where id = p_meet_id and created_by = auth.uid() and not is_public
  ) then
    raise exception 'Private meet host access required';
  end if;
  insert into public.meet_invite_links (meet_id, token_hash, created_by)
  values (p_meet_id, encode(extensions.digest(v_token, 'sha256'), 'hex'), auth.uid());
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
  where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
    and revoked_at is null and (expires_at is null or expires_at > now());
  if not found then raise exception 'Invite link is invalid or expired'; end if;
  select * into v_meet from public.meets where id = v_link.meet_id;
  if not found or (not v_meet.is_public and v_meet.status <> 'upcoming') then
    raise exception 'Meet is unavailable';
  end if;

  insert into public.meet_invitations (meet_id, invitee_id, invited_by)
  values (v_link.meet_id, auth.uid(), v_link.created_by)
  on conflict (meet_id, invitee_id) do update set status = 'pending', updated_at = now();
  insert into public.meet_attendees (meet_id, user_id, status, updated_at)
  values (v_link.meet_id, auth.uid(), 'pending', now())
  on conflict (meet_id, user_id) do nothing;
  return v_link.meet_id;
end;
$$;
