-- Account export and deletion operations owned by the authenticated user.

create or replace function public.export_my_account_data()
returns jsonb
language plpgsql security definer set search_path = public
as $$
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;

  return jsonb_build_object(
    'exported_at', now(),
    'user_id', auth.uid(),
    'profile', coalesce((select to_jsonb(p) from public.profiles p where p.id = auth.uid()), '{}'::jsonb),
    'cars', coalesce((select jsonb_agg(to_jsonb(c)) from public.cars c where c.user_id = auth.uid()), '[]'::jsonb),
    'friend_requests', coalesce((select jsonb_agg(to_jsonb(r)) from public.friend_requests r where r.from_user_id = auth.uid() or r.to_user_id = auth.uid()), '[]'::jsonb),
    'friendships', coalesce((select jsonb_agg(to_jsonb(f)) from public.friendships f where f.user_id = auth.uid() or f.friend_id = auth.uid()), '[]'::jsonb),
    'meets', coalesce((select jsonb_agg(to_jsonb(m)) from public.meets m where m.created_by = auth.uid()), '[]'::jsonb),
    'meet_attendance', coalesce((select jsonb_agg(to_jsonb(a)) from public.meet_attendees a where a.user_id = auth.uid()), '[]'::jsonb),
    'meet_invitations', coalesce((select jsonb_agg(to_jsonb(i)) from public.meet_invitations i where i.invitee_id = auth.uid() or i.invited_by = auth.uid()), '[]'::jsonb),
    'reports', coalesce((select jsonb_agg(to_jsonb(rp)) from public.content_reports rp where rp.reporter_id = auth.uid()), '[]'::jsonb),
    'appeals', coalesce((select jsonb_agg(to_jsonb(ap)) from public.moderation_appeals ap where ap.user_id = auth.uid()), '[]'::jsonb)
  );
end;
$$;

create or replace function public.delete_my_account()
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;

  delete from storage.objects where owner = auth.uid();
  delete from auth.users where id = auth.uid();
end;
$$;

revoke all on function public.export_my_account_data() from public;
revoke all on function public.delete_my_account() from public;
grant execute on function public.export_my_account_data() to authenticated;
grant execute on function public.delete_my_account() to authenticated;
