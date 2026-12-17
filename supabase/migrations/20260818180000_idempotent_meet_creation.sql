alter table public.meets
  add column creation_request_id uuid,
  add constraint meets_owner_creation_request_key unique (created_by, creation_request_id);

create function public.guard_meet_creation_request_id()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if new.creation_request_id is distinct from old.creation_request_id then
    raise exception 'Meet creation request ID is immutable';
  end if;
  return new;
end;
$$;
create trigger guard_meet_creation_request_id before update on public.meets
  for each row execute function public.guard_meet_creation_request_id();
revoke all on function public.guard_meet_creation_request_id() from public, anon, authenticated, service_role;

-- Replace, rather than overload, so PostgREST and shipped 11-argument callers
-- both resolve to the same function through the trailing default.
drop function public.create_meet(text, text, text, text, text, double precision, double precision, timestamptz, timestamptz, boolean, integer);
create function public.create_meet(
  p_title text, p_description text, p_cover_image_url text, p_location_name text,
  p_address text, p_latitude double precision, p_longitude double precision,
  p_start_time timestamptz, p_end_time timestamptz, p_is_public boolean, p_max_attendees integer,
  p_request_id uuid default null
)
returns public.meets language plpgsql security definer set search_path = public
as $$
declare v_meet public.meets;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if p_request_id is not null then
    -- Match guard_billing_resource_scope's owner lock, before any INSERT trigger
    -- can count resources or reject a retry that already has a committed row.
    perform 1 from public.profiles where id = auth.uid() for update;
  end if;
  if public.is_account_restricted(auth.uid()) then raise exception 'Account is restricted'; end if;
  if not public.has_feature_premium(auth.uid()) then raise exception 'Premium membership required to create meets'; end if;

  if p_request_id is not null then
    select * into v_meet from public.meets
      where created_by = auth.uid() and creation_request_id = p_request_id;
    if found then
      if v_meet.is_sandbox then
        if not public.has_sandbox_premium(auth.uid()) then raise exception 'Sandbox access required'; end if;
      elsif not public.has_active_premium(auth.uid()) then
        raise exception 'Production premium required';
      end if;
      return v_meet;
    end if;
  end if;

  insert into public.meets(title, description, cover_image_url, location_name, address, latitude, longitude,
    start_time, end_time, created_by, is_public, max_attendees, status, creation_request_id)
  values (trim(p_title), p_description, p_cover_image_url, trim(p_location_name), nullif(trim(p_address), ''),
    p_latitude, p_longitude, p_start_time, p_end_time, auth.uid(), coalesce(p_is_public, true), p_max_attendees, 'upcoming', p_request_id)
  returning * into v_meet;
  return v_meet;
end;
$$;
revoke all on function public.create_meet(text, text, text, text, text, double precision, double precision, timestamptz, timestamptz, boolean, integer, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.create_meet(text, text, text, text, text, double precision, double precision, timestamptz, timestamptz, boolean, integer, uuid)
  to authenticated;
