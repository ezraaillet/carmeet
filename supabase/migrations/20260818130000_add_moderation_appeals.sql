-- User appeals for warnings, suspensions, and bans.

create table if not exists public.moderation_appeals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  reason text not null,
  details text not null,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'denied')),
  reviewer_id uuid references auth.users(id) on delete set null,
  decision_notes text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  constraint moderation_appeals_reason_length check (char_length(reason) <= 120),
  constraint moderation_appeals_details_length check (char_length(details) <= 2000)
);

create index if not exists moderation_appeals_pending_idx
  on public.moderation_appeals (status, created_at asc);

alter table public.moderation_appeals enable row level security;

drop policy if exists "Users can view own appeals" on public.moderation_appeals;
create policy "Users can view own appeals"
on public.moderation_appeals for select
using (auth.uid() = user_id or public.is_moderator());

drop policy if exists "Moderators can update appeals" on public.moderation_appeals;
create policy "Moderators can update appeals"
on public.moderation_appeals for update
using (public.is_moderator())
with check (public.is_moderator());

create or replace function public.submit_moderation_appeal(
  p_reason text,
  p_details text
)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  v_id uuid;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if nullif(trim(p_reason), '') is null then raise exception 'Appeal reason is required'; end if;
  if nullif(trim(p_details), '') is null then raise exception 'Appeal details are required'; end if;
  if char_length(p_reason) > 120 or char_length(p_details) > 2000 then
    raise exception 'Appeal text is too long';
  end if;
  if not exists (
    select 1 from public.account_moderation
    where user_id = auth.uid() and status in ('warned', 'suspended', 'banned')
  ) then
    raise exception 'No active moderation action to appeal';
  end if;
  if exists (
    select 1 from public.moderation_appeals
    where user_id = auth.uid() and status = 'pending'
  ) then
    raise exception 'You already have a pending appeal';
  end if;

  insert into public.moderation_appeals (user_id, reason, details)
  values (auth.uid(), trim(p_reason), trim(p_details))
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.review_moderation_appeal(
  p_appeal_id uuid,
  p_status text,
  p_decision_notes text default null
)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_appeal public.moderation_appeals;
begin
  if not public.is_moderator() then raise exception 'Moderator access required'; end if;
  if p_status not in ('approved', 'denied') then raise exception 'Invalid appeal decision'; end if;

  select * into v_appeal
  from public.moderation_appeals
  where id = p_appeal_id and status = 'pending'
  for update;
  if not found then raise exception 'Pending appeal not found'; end if;

  update public.moderation_appeals
  set status = p_status,
      reviewer_id = auth.uid(),
      decision_notes = nullif(trim(p_decision_notes), ''),
      reviewed_at = now()
  where id = p_appeal_id;

  if p_status = 'approved' then
    insert into public.account_moderation (user_id, status, reason, expires_at, updated_by, updated_at)
    values (v_appeal.user_id, 'active', 'Appeal approved', null, auth.uid(), now())
    on conflict (user_id) do update set
      status = 'active', expires_at = null, reason = 'Appeal approved',
      updated_by = auth.uid(), updated_at = now();

    insert into public.moderation_actions (admin_id, target_user_id, action, notes)
    values (auth.uid(), v_appeal.user_id, 'reinstate', coalesce(p_decision_notes, 'Appeal approved'));
  else
    perform public.enqueue_notification(
      v_appeal.user_id,
      'moderation_appeal_denied',
      'Appeal denied',
      'Your moderation appeal was denied. ' || coalesce(p_decision_notes, 'Contact support if you have additional information.'),
      jsonb_build_object('appeal_id', v_appeal.id, 'appeal', true)
    );
  end if;
end;
$$;

revoke all on function public.submit_moderation_appeal(text, text) from public;
revoke all on function public.review_moderation_appeal(uuid, text, text) from public;
grant execute on function public.submit_moderation_appeal(text, text) to authenticated;
grant execute on function public.review_moderation_appeal(uuid, text, text) to authenticated;
