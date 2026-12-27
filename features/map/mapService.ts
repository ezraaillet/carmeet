import { supabase } from "@/database/supabase";
import { Profile } from "./mapTypes";

export async function getCurrentAuthUser() {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user;
}

export async function upsertLocation(args: {
  userId: string;
  lat: number;
  lng: number;
  heading?: number;
  speed?: number;
}) {
  return supabase.from("locations").upsert({
    user_id: args.userId,
    lat: args.lat,
    lng: args.lng,
    heading: args.heading,
    speed: args.speed,
    updated_at: new Date().toISOString(),
  });
}

export async function deleteMyLocation(userId: string) {
  return supabase.from("locations").delete().eq("user_id", userId);
}

export async function fetchUserMarkerCardData(
  userId: string,
  myUserId: string | null,
  options: { includeCars?: boolean } = {},
) {
  return Promise.all([
    (async () => {
      const [profile, presentation] = await Promise.all([
        supabase.rpc("get_readable_profiles", { p_user_ids: [userId] })
          .select("id, username, display_name, photo_url, banner_url, bio, city, state, instagram_handle, tiktok_handle, twitter_handle, snapchat_handle, profile_visibility, location_visibility")
          .maybeSingle<Profile>(),
        supabase.rpc("get_profile_presentations", { p_user_ids: [userId] }).then(
          (result) => result, () => ({ data: null, error: { message: "Presentation unavailable." } })),
      ]);
      if (!profile.data) return profile;
      const style = presentation.error ? null : presentation.data?.find((row: any) => row.user_id === userId);
      const premium = style?.is_active_premium === true;
      return { ...profile, data: { ...profile.data, is_active_premium: premium,
        accent_color: premium ? style?.accent_color ?? null : null,
        ...(!premium && userId !== myUserId ? { instagram_handle: null, tiktok_handle: null, twitter_handle: null, snapchat_handle: null } : {}),
      } };
    })(),
    options.includeCars === false
      ? Promise.resolve({ data: [], error: null })
      : fetchUserCars(userId),
    supabase
      .from("friendships")
      .select("id")
      .eq("status", "accepted")
      .or(`and(user_id.eq.${myUserId},friend_id.eq.${userId}),and(user_id.eq.${userId},friend_id.eq.${myUserId})`)
      .maybeSingle(),
    supabase
      .from("friend_requests")
      .select("id")
      .eq("from_user_id", myUserId)
      .eq("to_user_id", userId)
      .eq("status", "pending")
      .maybeSingle(),
    supabase
      .from("friend_requests")
      .select("id")
      .eq("from_user_id", userId)
      .eq("to_user_id", myUserId)
      .eq("status", "pending")
      .maybeSingle(),
  ]);
}

export async function fetchUserCars(userId: string) {
  return supabase
    .from("cars")
    .select("id, user_id, make, model, year, trim, color, description, photo_url, is_primary")
    .eq("user_id", userId)
    .order("is_primary", { ascending: false })
    .order("year", { ascending: false });
}

export async function insertFriendRequest(myUserId: string, selectedUserId: string) {
  return supabase.from("friend_requests").insert({
    from_user_id: myUserId,
    to_user_id: selectedUserId,
    status: "pending",
    created_at: new Date().toISOString(),
  });
}

export async function blockUser(userId: string) {
  return supabase.rpc("block_user", { p_blocked_id: userId });
}

export async function unblockUser(userId: string) {
  return supabase.rpc("unblock_user", { p_blocked_id: userId });
}

export async function submitContentReport(args: {
  reportedUserId?: string;
  reportedMeetId?: string;
  reason: "harassment" | "spam" | "inappropriate" | "scam" | "other";
  details?: string;
}) {
  return supabase.rpc("submit_content_report", {
    p_reported_user_id: args.reportedUserId ?? null,
    p_reported_meet_id: args.reportedMeetId ?? null,
    p_reason: args.reason,
    p_details: args.details?.trim() || null,
  });
}

export async function createMeetInviteLink(meetId: string) {
  return supabase.rpc("create_meet_invite_link", { p_meet_id: meetId });
}

export async function createMeetInvitation(meetId: string, inviteeId: string) {
  return supabase.rpc("create_meet_invitation", {
    p_meet_id: meetId,
    p_invitee_id: inviteeId,
  });
}

export async function approveMeetAttendee(
  meetId: string,
  userId: string,
  status: "going" | "interested" = "going",
) {
  return supabase.rpc("approve_meet_attendee", {
    p_meet_id: meetId,
    p_user_id: userId,
    p_status: status,
  });
}

export async function removeMeetAttendee(meetId: string, userId: string) {
  return supabase.rpc("remove_meet_attendee", {
    p_meet_id: meetId,
    p_user_id: userId,
  });
}

export async function redeemMeetInviteLink(token: string) {
  return supabase.rpc("redeem_meet_invite_link", { p_token: token });
}

export async function respondMeetInvitation(
  meetId: string,
  status: "accepted" | "declined",
) {
  return supabase.rpc("respond_meet_invitation", {
    p_meet_id: meetId,
    p_status: status,
  });
}
