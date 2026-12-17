-- Hide public live locations inside a user-configured home privacy zone.

create table if not exists public.user_home_privacy (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  lat double precision not null,
  lng double precision not null,
  radius_m double precision not null,
  constraint user_home_privacy_coordinates_check check (
    lat between -90 and 90
    and lng between -180 and 180
    and radius_m between 50 and 10000
  ),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.user_home_privacy enable row level security;
revoke all on public.user_home_privacy from public, anon;
grant select, insert, update, delete on public.user_home_privacy to authenticated;

drop policy if exists "Users can manage their home privacy" on public.user_home_privacy;
create policy "Users can manage their home privacy"
on public.user_home_privacy for all to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

create or replace function public.get_nearby_public_locations(
  p_lat double precision,
  p_lng double precision,
  p_radius_m double precision default 100
)
returns table (
  user_id uuid,
  lat double precision,
  lng double precision,
  heading double precision,
  speed double precision,
  updated_at timestamptz
)
language sql
security definer
set search_path = public
as $$
  with bounds as (
    select greatest(1, least(coalesce(p_radius_m, 100), 5000)) as radius_m,
      p_lat as origin_lat, p_lng as origin_lng
  )
  select l.user_id, l.lat, l.lng, l.heading, l.speed, l.updated_at
  from public.locations l
  join public.profiles p on p.id = l.user_id
  left join public.user_home_privacy h on h.user_id = l.user_id
  cross join bounds b
  where auth.uid() is not null
    and not public.is_user_blocked(l.user_id)
    and coalesce(p.profile_visibility, 'public') = 'public'
    and p.location_visibility = 'everyone'
    and l.updated_at >= now() - interval '2 minutes'
    and not (
      h.user_id is not null
      and 6371000 * 2 * asin(sqrt(
        power(sin(radians(l.lat - h.lat) / 2), 2) +
        cos(radians(h.lat)) * cos(radians(l.lat)) *
        power(sin(radians(l.lng - h.lng) / 2), 2)
      )) <= h.radius_m
    )
    and l.lat between b.origin_lat - (b.radius_m / 111111.0)
      and b.origin_lat + (b.radius_m / 111111.0)
    and l.lng between b.origin_lng - (b.radius_m / (111111.0 * greatest(cos(radians(b.origin_lat)), 0.01)))
      and b.origin_lng + (b.radius_m / (111111.0 * greatest(cos(radians(b.origin_lat)), 0.01)))
    and 6371000 * 2 * asin(sqrt(
      power(sin(radians(l.lat - b.origin_lat) / 2), 2) +
      cos(radians(b.origin_lat)) * cos(radians(l.lat)) *
      power(sin(radians(l.lng - b.origin_lng) / 2), 2)
    )) <= b.radius_m;
$$;

revoke all on function public.get_nearby_public_locations(double precision, double precision, double precision) from public;
grant execute on function public.get_nearby_public_locations(double precision, double precision, double precision) to authenticated;
