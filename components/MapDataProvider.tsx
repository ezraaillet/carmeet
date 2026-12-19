import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Image } from "react-native";
import { supabase } from "../database/supabase";
import { useUserAccount } from "./UserAccountProvider";
import { hasPremiumMembership, hasSandboxAccess, type PremiumMembership } from "../features/billing/membershipAccess";

type LiveLoc = {
  user_id: string;
  lat: number;
  lng: number;
  heading?: number;
  speed?: number;
  updated_at?: string;
};

type Profile = {
  id: string;
  username: string | null;
  display_name: string | null;
  photo_url: string | null;
  profile_visibility?: string | null;
  location_visibility?: string | null;
  home_privacy_lat?: number | null;
  home_privacy_lng?: number | null;
  home_privacy_radius_m?: number | null;
  bio?: string | null;
  city?: string | null;
  state?: string | null;
  instagram_handle?: string | null;
  tiktok_handle?: string | null;
  twitter_handle?: string | null;
  snapchat_handle?: string | null;
  onboarded?: boolean | null;
  membership_plan?: string | null;
  membership_status?: string | null;
  accent_color?: string | null;
  is_active_premium?: boolean;
};

export const PUBLIC_DISCOVERY_RADIUS_METERS = 100;

type Meet = {
  id: string;
  title: string;
  description: string | null;
  cover_image_url: string | null;
  location_name: string;
  address: string | null;
  latitude: number;
  longitude: number;
  start_time: string;
  end_time: string | null;
  created_by: string;
  is_public: boolean;
  is_sandbox: boolean;
  max_attendees: number | null;
  status: "upcoming" | "cancelled" | "completed";
  created_at: string;
  updated_at: string;
};

type MeetAttendeeSummary = { going: number; interested: number };
type MapDataState = {
  authHydrated: boolean;
  sessionEpoch: number;
  myEmail: string | null;
  loading: boolean;
  friendsLoaded: boolean;
  error: string | null;
  myUserId: string | null;
  friendIds: string[];
  blockedUserIds: string[];
  ids: string[];
  profilesById: Record<string, Profile>;
  locationsById: Record<string, LiveLoc>;
  meets: Meet[];
  myMeetAttendanceByMeetId: Record<string, string>;
  meetAttendeeSummaryByMeetId: Record<string, MeetAttendeeSummary>;
  refresh: (uidOverride?: string | null) => Promise<void>;
  refreshMeets: (uidOverride?: string | null) => Promise<void>;
  setMyLiveLocation: (loc: LiveLoc) => void;
  myMarkerReady: boolean;
  setMyMarkerReady: (ready: boolean) => void;
};

type Owner = {
  uid: string | null;
  sessionId: string | null;
  epoch: number;
  active: boolean;
  loaded: boolean;
  friends: string[];
  blocks: string[];
  full: Promise<void> | null;
  fullDirty: boolean;
  meets: Promise<void> | null;
  meetDirty: boolean;
  meetSeq: number;
  discovery: Promise<void> | null;
  discoverySeq: number;
  profileSeq: Record<string, number>;
  channels: ReturnType<typeof supabase.channel>[];
};

function newOwner(uid: string | null, epoch: number, sessionId: string | null = null): Owner {
  return { uid, sessionId, epoch, active: true, loaded: false, friends: [], blocks: [], full: null,
    fullDirty: false, meets: null, meetDirty: false, meetSeq: 0, discovery: null,
    discoverySeq: 0, profileSeq: {}, channels: [] };
}

const MapDataContext = createContext<MapDataState | null>(null);
const profileColumns = "id, username, display_name, photo_url, banner_url, profile_visibility, location_visibility, bio, city, state, instagram_handle, tiktok_handle, twitter_handle, snapchat_handle, onboarded";
const ownPrivacyColumns = "user_id, lat, lng, radius_m";
const meetColumns = "id, title, description, cover_image_url, location_name, address, latitude, longitude, start_time, end_time, created_by, is_public, is_sandbox, max_attendees, status, created_at, updated_at";

function authSessionId(token?: string) {
  try {
    const payload = token?.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/");
    const id = payload ? JSON.parse(atob(payload)).session_id : null;
    return typeof id === "string" ? id : null;
  } catch { return null; }
}

// Preserve references on no-op pruning/publication so cache consumers cannot feed back.
function updateCache<T>(previous: Record<string, T>, rows: Record<string, T>, remove: string[] = []) {
  const next = { ...previous, ...rows };
  remove.forEach((id) => delete next[id]);
  return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
}

function metersBetween(a: LiveLoc, b: LiveLoc) {
  const rad = Math.PI / 180;
  const x = Math.sin((b.lat - a.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lng - a.lng) * rad / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.min(1, Math.sqrt(x)));
}

export function MapDataProvider({ children }: { children: React.ReactNode }) {
  const { account, accessScope } = useUserAccount();
  const accountRef = useRef(account);
  accountRef.current = account;
  const [authHydrated, setAuthHydrated] = useState(false);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [myEmail, setMyEmail] = useState<string | null>(null);
  const [myUserId, setMyUserId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [friendsLoaded, setFriendsLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [friendIds, setFriendIds] = useState<string[]>([]);
  const [blockedUserIds, setBlockedUserIds] = useState<string[]>([]);
  const [ids, setIds] = useState<string[]>([]);
  const [profilesById, setProfilesById] = useState<Record<string, Profile>>({});
  const [locationsById, setLocationsById] = useState<Record<string, LiveLoc>>({});
  const [myMarkerReady, setMarkerReady] = useState(false);
  const [meets, setMeets] = useState<Meet[]>([]);
  const [meetsAccessKey, setMeetsAccessKey] = useState("");
  const [myMeetAttendanceByMeetId, setMyMeetAttendanceByMeetId] = useState<Record<string, string>>({});
  const [meetAttendeeSummaryByMeetId, setMeetAttendeeSummaryByMeetId] = useState<Record<string, MeetAttendeeSummary>>({});
  const ownerRef = useRef(newOwner(null, 0));
  const currentUserLocationRef = useRef<LiveLoc | null>(null);
  const accessKey = JSON.stringify([sessionEpoch, account?.userId, accessScope,
    account?.sandboxAccess?.expiresAt, account?.membership]);
  const accessRef = useRef(accessKey);
  accessRef.current = accessKey;

  const isCurrent = useCallback((owner: Owner) => owner.active && ownerRef.current === owner, []);
  const checkedOwner = useCallback((uid?: string | null) => {
    const owner = ownerRef.current;
    if (!owner.active || (uid !== undefined && uid !== owner.uid)) {
      throw new Error("Map session changed. Please try again.");
    }
    return owner;
  }, []);

  const loadProfiles = useCallback(async (owner: Owner, requested: string[]) => {
    const uniq = [...new Set(requested)].filter((id) => !owner.blocks.includes(id));
    if (!uniq.length || !isCurrent(owner)) return;
    const tickets = Object.fromEntries(uniq.map((id) => [id, owner.profileSeq[id] = (owner.profileSeq[id] ?? 0) + 1]));
    const [profiles, memberships, customizations, ownPrivacy] = await Promise.all([
      supabase.from("profiles").select(profileColumns).in("id", uniq),
      supabase.from("user_memberships")
        .select("user_id, plan, status, provider, billing_provider, billing_environment, billing_entitlement_id, provider_product_id, current_period_end").in("user_id", uniq),
      supabase.from("profile_customizations").select("user_id, accent_color").in("user_id", uniq),
      owner.uid && uniq.includes(owner.uid)
        ? supabase.from("user_home_privacy").select(ownPrivacyColumns).eq("user_id", owner.uid)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (!isCurrent(owner)) return;
    if (profiles.error) throw profiles.error;
    const membershipById = new Map<string, PremiumMembership>((memberships.error ? [] : memberships.data ?? []).map((row) => [row.user_id, row]));
    const colorById = new Map<string, string | null>((customizations.error ? [] : customizations.data ?? []).map((row) => [row.user_id, row.accent_color]));
    const ownPrivacyRow = (ownPrivacy.error ? [] : ownPrivacy.data ?? [])[0] as
      { lat?: number; lng?: number; radius_m?: number } | undefined;
    const ownHomePrivacy = ownPrivacyRow ? {
      home_privacy_lat: ownPrivacyRow.lat ?? null,
      home_privacy_lng: ownPrivacyRow.lng ?? null,
      home_privacy_radius_m: ownPrivacyRow.radius_m ?? null,
    } : {};
    const rows: Record<string, Profile> = {};
    const missing: string[] = [];
    uniq.forEach((id) => {
      if (tickets[id] !== owner.profileSeq[id] || owner.blocks.includes(id)) return;
      const profile = (profiles.data ?? []).find((p) => p.id === id);
      if (!profile) { missing.push(id); return; }
      const membership = membershipById.get(id);
      const ownAccount = id === owner.uid && accountRef.current?.userId === id ? accountRef.current : null;
      // Bare plan/status cache fields are presentation, never verified access.
      const premium = ownAccount
        ? hasPremiumMembership(ownAccount.membership) || hasSandboxAccess(ownAccount.sandboxAccess)
        : !!membership && "provider" in membership && hasPremiumMembership(membership);
      rows[id] = { ...profile, ...(id === owner.uid ? ownHomePrivacy : {}), membership_plan: membership?.plan ?? null,
        membership_status: membership?.status ?? null, accent_color: colorById.get(id) ?? null,
        is_active_premium: premium };
      if (profile.photo_url) void Image.prefetch(profile.photo_url).catch(() => {});
    });
    setProfilesById((previous) => isCurrent(owner) ? updateCache(previous, rows, missing) : previous);
  }, [isCurrent]);

  const requestMeets = useCallback(function drainMeets(owner: Owner, invalidate = false): Promise<void> {
    if (!owner.uid || !isCurrent(owner)) return Promise.resolve();
    if (owner.meets) {
      if (invalidate) { owner.meetDirty = true; owner.meetSeq++; }
      return owner.meets;
    }
    const uid = owner.uid;
    const task = Promise.resolve().then(async () => {
      do {
        if (!isCurrent(owner)) return;
        owner.meetDirty = false;
        const ticket = ++owner.meetSeq;
        const scope = accessRef.current;
        try {
          const [attendance, base, invitations] = await Promise.all([
            supabase.from("meet_attendees").select("meet_id, status").eq("user_id", uid),
            supabase.from("meets").select(meetColumns).or(`is_public.eq.true,created_by.eq.${uid}`)
              .order("start_time", { ascending: true }).limit(100),
            supabase.from("meet_invitations").select("meet_id").eq("invitee_id", uid).in("status", ["pending", "accepted"]),
          ]);
          if (!isCurrent(owner)) return;
          if (ticket !== owner.meetSeq || scope !== accessRef.current) continue;
          if (attendance.error) throw attendance.error;
          if (base.error) throw base.error;
          if (invitations.error) throw invitations.error;
          const extraIds = [...new Set([...(attendance.data ?? []).map((r) => r.meet_id), ...(invitations.data ?? []).map((r) => r.meet_id)])];
          let extra: Meet[] = [];
          if (extraIds.length) {
            const result = await supabase.from("meets").select(meetColumns).in("id", extraIds);
            if (!isCurrent(owner)) return;
            if (ticket !== owner.meetSeq || scope !== accessRef.current) continue;
            if (result.error) throw result.error;
            extra = (result.data ?? []) as Meet[];
          }
          const merged = [...new Map([...(base.data ?? []) as Meet[], ...extra].map((row) => [row.id, row])).values()]
            .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
          const summaries: Record<string, MeetAttendeeSummary> = {};
          if (merged.length) {
            const result = await supabase.from("meet_attendees").select("meet_id, status").in("meet_id", merged.map((m) => m.id));
            if (result.error) throw result.error;
            (result.data ?? []).forEach((row) => {
              const summary = summaries[row.meet_id] ??= { going: 0, interested: 0 };
              if (row.status === "going") summary.going++;
              if (row.status === "interested") summary.interested++;
            });
          }
          if (!isCurrent(owner) || ticket !== owner.meetSeq || scope !== accessRef.current) continue;
          setMeets(merged);
          setMeetsAccessKey(scope);
          setMyMeetAttendanceByMeetId(Object.fromEntries((attendance.data ?? []).map((row) => [row.meet_id, row.status])));
          setMeetAttendeeSummaryByMeetId(summaries);
        } catch (failure) {
          if (isCurrent(owner) && ticket === owner.meetSeq && scope === accessRef.current) throw failure;
        }
      } while (isCurrent(owner) && owner.meetDirty);
    }).finally(() => {
      owner.meets = null;
      if (isCurrent(owner) && owner.meetDirty) return drainMeets(owner);
    });
    owner.meets = task;
    return task;
  }, [isCurrent]);

  const discover = useCallback((owner: Owner): Promise<void> => {
    owner.discoverySeq++;
    if (owner.discovery) return owner.discovery;
    const task = Promise.resolve().then(async () => {
      let ticket: number;
      do {
        ticket = owner.discoverySeq;
        const location = currentUserLocationRef.current;
        if (!isCurrent(owner) || !location || location.user_id !== owner.uid) return;
        const result = await supabase.rpc("get_nearby_public_locations", {
          p_lat: location.lat, p_lng: location.lng, p_radius_m: PUBLIC_DISCOVERY_RADIUS_METERS,
        });
        if (!isCurrent(owner)) return;
        if (ticket !== owner.discoverySeq) continue;
        if (result.error) throw result.error;
        const nearby = (result.data ?? []) as LiveLoc[];
        // Discovery owns public nonfriends only. Its DB snapshot may predate GPS
        // awaiting upload or a friend's newer realtime location.
        const rows = Object.fromEntries(nearby.filter((row) => row.user_id !== owner.uid &&
          !owner.friends.includes(row.user_id) && !owner.blocks.includes(row.user_id)).map((row) => [row.user_id, row]));
        const keep = new Set([owner.uid!, ...owner.friends, ...Object.keys(rows)]);
        setIds([...keep]);
        setLocationsById((previous) => isCurrent(owner)
          ? updateCache(previous, rows, Object.keys(previous).filter((id) => !keep.has(id))) : previous);
        await loadProfiles(owner, Object.keys(rows));
      } while (isCurrent(owner) && ticket !== owner.discoverySeq);
    }).finally(() => { owner.discovery = null; });
    owner.discovery = task;
    return task;
  }, [isCurrent, loadProfiles]);

  const reportError = useCallback((owner: Owner, failure: unknown) => {
    if (isCurrent(owner)) setError(failure instanceof Error ? failure.message : (failure as { message?: string })?.message ?? "Failed to load map data.");
  }, [isCurrent]);

  const refresh = useCallback(function drainSnapshot(uidOverride?: string | null): Promise<void> {
    let owner: Owner;
    try { owner = checkedOwner(uidOverride); } catch (failure) { return Promise.reject(failure); }
    if (!owner.uid) return Promise.resolve();
    if (owner.full) return owner.full;
    const uid = owner.uid;
    setLoading(!owner.loaded);
    setError(null);
    const task = Promise.resolve().then(async () => {
      do {
        if (!isCurrent(owner)) return;
        owner.fullDirty = false;
        try {
          const [friends, blocks] = await Promise.all([
            supabase.from("friendships").select("user_id, friend_id, status").eq("status", "accepted").or(`user_id.eq.${uid},friend_id.eq.${uid}`),
            supabase.from("user_blocks").select("blocked_id").eq("blocker_id", uid),
          ]);
          if (!isCurrent(owner)) return;
          if (friends.error) throw friends.error;
          if (blocks.error) throw blocks.error;
          owner.blocks = (blocks.data ?? []).map((row) => row.blocked_id);
          owner.friends = [...new Set<string>((friends.data ?? []).map((row) => row.user_id === uid ? row.friend_id : row.user_id))]
            .filter((id) => !!id && !owner.blocks.includes(id));
          setBlockedUserIds(owner.blocks);
          setFriendIds(owner.friends);
          setFriendsLoaded(true);
          setProfilesById((previous) => updateCache(previous, {}, owner.blocks));
          setLocationsById((previous) => updateCache(previous, {}, owner.blocks));
          const baseIds = [uid, ...owner.friends];
          setIds(baseIds);
          const results = await Promise.allSettled([
            loadProfiles(owner, baseIds),
            (async () => {
              const result = await supabase.from("locations").select("*").in("user_id", baseIds);
              if (!isCurrent(owner)) return;
              if (result.error) throw result.error;
              const rows = Object.fromEntries(((result.data ?? []) as LiveLoc[]).filter((row) => !owner.blocks.includes(row.user_id)).map((row) => [row.user_id, row]));
              const local = currentUserLocationRef.current;
              if (local && local.user_id === uid && (!rows[uid] || Date.parse(local.updated_at ?? "") >= Date.parse(rows[uid].updated_at ?? ""))) rows[uid] = local;
              if (rows[uid]) currentUserLocationRef.current = rows[uid];
              setLocationsById((previous) => isCurrent(owner) ? updateCache(previous, rows, baseIds.filter((id) => !rows[id])) : previous);
            })(),
            requestMeets(owner),
          ]);
          if (!isCurrent(owner)) return;
          const failed = results.find((result) => result.status === "rejected");
          if (failed?.status === "rejected") throw failed.reason;
          owner.loaded = true;
          // MapScreen supplies GPS. Discovery is background work, never a bootstrap gate.
          void discover(owner).catch((failure) => reportError(owner, failure));
        } catch (failure) {
          if (isCurrent(owner) && !owner.fullDirty) reportError(owner, failure);
        }
      } while (isCurrent(owner) && owner.fullDirty);
    }).catch((failure) => reportError(owner, failure)).finally(() => {
      owner.full = null;
      if (isCurrent(owner) && owner.fullDirty) return drainSnapshot(owner.uid);
      if (isCurrent(owner)) setLoading(false);
    });
    owner.full = task;
    return task;
  }, [checkedOwner, discover, isCurrent, loadProfiles, reportError, requestMeets]);

  const refreshMeets = useCallback((uidOverride?: string | null): Promise<void> => {
    try { return requestMeets(checkedOwner(uidOverride), true); } catch (failure) { return Promise.reject(failure); }
  }, [checkedOwner, requestMeets]);

  useEffect(() => {
    let stopped = false;
    let receivedEvent = false;
    function release(owner: Owner) {
      owner.active = false;
      owner.channels.splice(0).forEach((channel) => { void supabase.removeChannel(channel).catch(() => {}); });
    }
    function accept(session: { user: { id: string; email?: string | null }; access_token?: string } | null) {
      if (stopped) return;
      const user = session?.user ?? null;
      const sessionId = authSessionId(session?.access_token);
      const previous = ownerRef.current;
      if (previous.uid !== (user?.id ?? null) || previous.sessionId !== sessionId || !previous.active) {
        release(previous);
        const next = newOwner(user?.id ?? null, previous.epoch + 1, sessionId);
        ownerRef.current = next;
        currentUserLocationRef.current = null;
        setSessionEpoch(next.epoch);
        setMyUserId(next.uid);
        setLoading(false);
        setError(null);
        setFriendsLoaded(false);
        setFriendIds([]);
        setBlockedUserIds([]);
        setIds([]);
        setProfilesById({});
        setLocationsById({});
        setMeets([]);
        setMyMeetAttendanceByMeetId({});
        setMeetAttendeeSummaryByMeetId({});
        setMarkerReady(false);
      }
      setMyEmail(user?.email ?? null);
      setAuthHydrated(true);
    }
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      receivedEvent = true;
      accept(event === "SIGNED_OUT" ? null : session);
    });
    void supabase.auth.getSession().then(({ data: initial }) => {
      if (!receivedEvent) accept(initial.session);
    }).catch(() => { if (!receivedEvent) accept(null); });
    return () => { stopped = true; data.subscription.unsubscribe(); release(ownerRef.current); };
  }, []);

  useEffect(() => {
    const owner = ownerRef.current;
    if (!authHydrated || !owner.uid) return;
    const snapshot = () => {
      if (!isCurrent(owner)) return;
      owner.fullDirty = true;
      void refresh(owner.uid).catch((failure) => reportError(owner, failure));
    };
    const meetChanged = () => {
      if (isCurrent(owner)) void requestMeets(owner, true).catch((failure) => reportError(owner, failure));
    };
    const channel = supabase.channel(`map:${owner.epoch}:${owner.uid}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "locations" }, (payload) => {
        if (!isCurrent(owner)) return;
        const row = (payload.eventType === "DELETE" ? payload.old : payload.new) as LiveLoc;
        if (!row?.user_id) return;
        if (payload.eventType === "DELETE" || owner.blocks.includes(row.user_id)) {
          setLocationsById((previous) => updateCache(previous, {}, [row.user_id]));
          return;
        }
        if (!Number.isFinite(row.lat) || !Number.isFinite(row.lng)) return;
        const self = row.user_id === owner.uid;
        const local = currentUserLocationRef.current;
        if (self) {
          if (local && Date.parse(local.updated_at ?? "") > Date.parse(row.updated_at ?? "")) return;
          currentUserLocationRef.current = row;
        } else if (!owner.friends.includes(row.user_id)) {
          // Public discovery uses the RLS-aware RPC, not a first-refresh closure.
          if (local && metersBetween(local, row) <= PUBLIC_DISCOVERY_RADIUS_METERS) {
            void discover(owner).catch((failure) => reportError(owner, failure));
          } else setLocationsById((previous) => updateCache(previous, {}, [row.user_id]));
          return;
        }
        setLocationsById((previous) => updateCache(previous, { [row.user_id]: row }));
        if (self) void discover(owner).catch((failure) => reportError(owner, failure));
        else void loadProfiles(owner, [row.user_id]).catch((failure) => reportError(owner, failure));
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "meets" }, meetChanged)
      .on("postgres_changes", { event: "*", schema: "public", table: "meet_attendees" }, meetChanged)
      .on("postgres_changes", { event: "*", schema: "public", table: "meet_invitations" }, meetChanged)
      .on("postgres_changes", { event: "*", schema: "public", table: "profiles" }, snapshot)
      .on("postgres_changes", { event: "*", schema: "public", table: "friendships" }, snapshot)
      .on("postgres_changes", { event: "*", schema: "public", table: "user_blocks" }, snapshot)
      .subscribe();
    owner.channels.push(channel);
    return () => {
      const index = owner.channels.indexOf(channel);
      if (index >= 0) { owner.channels.splice(index, 1); void supabase.removeChannel(channel).catch(() => {}); }
    };
  }, [authHydrated, sessionEpoch, discover, isCurrent, loadProfiles, refresh, reportError, requestMeets]);

  useEffect(() => {
    const owner = ownerRef.current;
    if (!authHydrated || !owner.uid) return;
    // Drop formerly visible test rows before requerying. SQL remains authoritative,
    // including the host's ability to read its own expired sandbox meets.
    setMeets((previous) => previous.filter((meet) => !meet.is_sandbox || meet.created_by === owner.uid));
    void requestMeets(owner, true).catch((failure) => reportError(owner, failure));
    if (owner.loaded) void loadProfiles(owner, [owner.uid, ...owner.friends]).catch((failure) => reportError(owner, failure));
  }, [accessKey, authHydrated, isCurrent, loadProfiles, reportError, requestMeets]);

  const setMyLiveLocation = useCallback((loc: LiveLoc) => {
    const owner = ownerRef.current;
    if (!isCurrent(owner) || owner.epoch !== sessionEpoch || loc.user_id !== owner.uid) return;
    currentUserLocationRef.current = loc;
    setLocationsById((previous) => updateCache(previous, { [loc.user_id]: loc }));
    void discover(owner).catch((failure) => reportError(owner, failure));
  }, [sessionEpoch, discover, isCurrent, reportError]);

  const setMyMarkerReady = useCallback((ready: boolean) => {
    if (ownerRef.current.active && ownerRef.current.epoch === sessionEpoch && ownerRef.current.uid) setMarkerReady(ready);
  }, [sessionEpoch]);

  const value = useMemo(() => {
    const visibleMeets = meetsAccessKey === accessKey ? meets : meets.filter((meet) => !meet.is_sandbox || meet.created_by === myUserId);
    const visibleIds = new Set(visibleMeets.map((meet) => meet.id));
    return { authHydrated, sessionEpoch, myEmail, loading, friendsLoaded, error, myUserId,
      friendIds, blockedUserIds, ids, profilesById, locationsById, meets: visibleMeets,
      myMeetAttendanceByMeetId: Object.fromEntries(Object.entries(myMeetAttendanceByMeetId).filter(([id]) => visibleIds.has(id))),
      meetAttendeeSummaryByMeetId: Object.fromEntries(Object.entries(meetAttendeeSummaryByMeetId).filter(([id]) => visibleIds.has(id))),
      refresh, refreshMeets, setMyLiveLocation, myMarkerReady, setMyMarkerReady };
  }, [authHydrated, sessionEpoch, myEmail, loading, friendsLoaded, error, myUserId, friendIds,
    blockedUserIds, ids, profilesById, locationsById, meets, meetsAccessKey, accessKey,
    myMeetAttendanceByMeetId, meetAttendeeSummaryByMeetId, refresh, refreshMeets,
    setMyLiveLocation, myMarkerReady, setMyMarkerReady]);

  return <MapDataContext.Provider value={value}>{children}</MapDataContext.Provider>;
}

export function useMapData() {
  const ctx = useContext(MapDataContext);
  if (!ctx) throw new Error("useMapData must be used within MapDataProvider");
  return ctx;
}
