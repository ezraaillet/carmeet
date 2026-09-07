-- Create meets through the authenticated database identity instead of trusting
-- a client-provided created_by value.

create or replace function public.create_meet(
  p_title text,
  p_description text,
  p_cover_image_url text,
  p_location_name text,
  p_address text,
  p_latitude double precision,
  p_longitude double precision,
  p_start_time timestamptz,
  p_end_time timestamptz,
  p_is_public boolean,
  p_max_attendees integer
)
returns public.meets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_meet public.meets;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if is_account_restricted(auth.uid()) then
    raise exception 'Account is restricted';
  end if;

  if not exists (
    select 1 from public.user_memberships
    where user_id = auth.uid() and plan = 'premium' and status = 'active'
  ) then
    raise exception 'Premium membership required to create meets';
  end if;

  insert into public.meets (
    title, description, cover_image_url, location_name, address,
    latitude, longitude, start_time, end_time, created_by,
    is_public, max_attendees, status
  ) values (
    trim(p_title), p_description, p_cover_image_url, trim(p_location_name),
    nullif(trim(p_address), ''), p_latitude, p_longitude, p_start_time,
    p_end_time, auth.uid(), coalesce(p_is_public, true), p_max_attendees, 'upcoming'
  ) returning * into v_meet;

  return v_meet;
end;
$$;

revoke all on function public.create_meet(text, text, text, text, text, double precision, double precision, timestamptz, timestamptz, boolean, integer) from public;
grant execute on function public.create_meet(text, text, text, text, text, double precision, double precision, timestamptz, timestamptz, boolean, integer) to authenticated;
