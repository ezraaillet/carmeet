import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import Constants from "expo-constants";
import { Platform } from "react-native";

import { supabase } from "@/database/supabase";

export type PushNotificationData = {
  meet_id?: string;
  request_id?: string;
  user_id?: string;
  recipient_user_id?: string;
};

const ownershipKey = "carmeet:push-ownership:v1";
type Ownership = { token: string; userId: string | null; revision: number };
let accountUserId: string | null | undefined;
let accountSessionIdentity: string | null | undefined;
let generation = 0;
let registrationSuspension: { generation: number } | null = null;
let queue: Promise<unknown> = Promise.resolve();
let registration: { userId: string; generation: number; promise: Promise<string | null> } | null = null;

// Call synchronously on EVERY auth identity change, before starting asynchronous work.
// Registration itself stays explicit so auth callbacks need not await Supabase work.
// Optional sessionIdentity is a stable session ID/epoch, not the rotating access token.
export function syncPushNotificationAccount(userId: string | null, sessionIdentity?: string | null): void {
  if (accountUserId !== userId || (sessionIdentity !== undefined && accountSessionIdentity !== sessionIdentity)) {
    accountUserId = userId;
    accountSessionIdentity = sessionIdentity;
    registrationSuspension = null;
    generation++;
  }
}

// Fence foreground/retry registration before logout or deletion; removal stays available.
export function suspendPushNotificationRegistration(userId: string): () => void {
  if (accountUserId === undefined) syncPushNotificationAccount(userId);
  if (accountUserId !== userId) return () => {};
  const fence = { generation: ++generation };
  registrationSuspension = fence;
  return () => {
    if (registrationSuspension === fence && generation === fence.generation && accountUserId === userId) {
      registrationSuspension = null;
      generation++;
    }
  };
}

function serialized<T>(action: () => Promise<T>): Promise<T> {
  const result = queue.then(action);
  queue = result.catch(() => {});
  return result;
}

async function ownership(): Promise<Ownership | null> {
  const raw = await AsyncStorage.getItem(ownershipKey);
  if (!raw) return null;
  const value = JSON.parse(raw) as Ownership;
  if (typeof value.token !== "string" || !Number.isSafeInteger(value.revision) || value.revision < 0
    || (value.userId !== null && typeof value.userId !== "string")) throw new Error("Invalid push ownership record");
  return value;
}

async function checkedBearer(userId: string): Promise<string | null> {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  if (data.session?.user.id !== userId) return null;
  const bearer = data.session.access_token;
  const verified = await supabase.auth.getUser(bearer);
  if (verified.error) throw verified.error;
  return verified.data.user?.id === userId ? bearer : null;
}

async function current(userId: string, epoch: number, bearer: string, removing = false) {
  if (generation !== epoch || (!removing && registrationSuspension)
    || (accountUserId !== userId && !(removing && accountUserId === null))) return false;
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  return generation === epoch && (removing || !registrationSuspension)
    && data.session?.user.id === userId && data.session.access_token === bearer;
}

// Do not use the mutable Supabase client's automatic Authorization header for queued work.
async function pinnedRequest(path: string, bearer: string, method: string, body?: unknown) {
  const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
  const key = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("Missing push registration configuration");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(`${url}/rest/v1/${path}`, {
      method, headers: { Authorization: `Bearer ${bearer}`, apikey: key, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Push token database request failed (${response.status})`);
    return response.status === 204 ? null : await response.json();
  } finally { clearTimeout(timer); }
}

if (Platform.OS !== "web") {
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      let allowed = false;
      try {
        const { data, error } = await supabase.auth.getSession();
        const recipient = notification.request.content.data.recipient_user_id;
        allowed = !error && typeof recipient === "string" && recipient === data.session?.user.id
          && (accountUserId === undefined || accountUserId === recipient);
      } catch { /* Fail closed while identity is unavailable. */ }
      return { shouldPlaySound: allowed, shouldSetBadge: allowed, shouldShowBanner: allowed, shouldShowList: allowed };
    },
  });
}

export function registerForPushNotifications(userId: string): Promise<string | null> {
  if (Platform.OS === "web" || !Device.isDevice) return Promise.resolve(null);
  if (accountUserId === undefined) syncPushNotificationAccount(userId);
  if (accountUserId !== userId || registrationSuspension) return Promise.resolve(null);
  const epoch = generation;
  if (registration?.userId === userId && registration.generation === epoch) return registration.promise;
  const promise = serialized(async () => {
    if (generation !== epoch || accountUserId !== userId || registrationSuspension) return null;
    const bearer = await checkedBearer(userId);
    if (!bearer || !await current(userId, epoch, bearer)) return null;
    if (Platform.OS === "android") {
      await Notifications.setNotificationChannelAsync("default", {
        name: "default", importance: Notifications.AndroidImportance.DEFAULT,
        vibrationPattern: [0, 250, 250, 250], lightColor: "#ef4444",
      });
    }
    if (!await current(userId, epoch, bearer)) return null;
    let { status } = await Notifications.getPermissionsAsync();
    if (!await current(userId, epoch, bearer)) return null;
    if (status !== Notifications.PermissionStatus.GRANTED) {
      ({ status } = await Notifications.requestPermissionsAsync());
    }
    if (status !== Notifications.PermissionStatus.GRANTED || !await current(userId, epoch, bearer)) return null;
    const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
    if (!projectId) return null;
    const token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
    if (!await current(userId, epoch, bearer)) return null;
    const previous = await ownership();
    if (!await current(userId, epoch, bearer)) return null;
    const revision = Math.max(Date.now(), (previous?.revision ?? 0) + 1);
    // Persist intent before the network call: crash/restart retries must have a newer fence.
    await AsyncStorage.setItem(ownershipKey, JSON.stringify({ token, userId, revision }));
    if (!await current(userId, epoch, bearer) || generation !== epoch || registrationSuspension) return null;
    const applied = await pinnedRequest("rpc/register_push_token", bearer, "POST", {
      p_token: token, p_platform: Platform.OS, p_revision: revision,
    });
    if (!await current(userId, epoch, bearer)) return null;
    if (applied !== true) throw new Error("Push token registration was superseded");
    return token;
  });
  registration = { userId, generation: epoch, promise };
  const clear = () => { if (registration?.promise === promise) registration = null; };
  void promise.then(clear, clear);
  return promise;
}

// Prefer awaiting this BEFORE signOut. It cannot remove a new account's token.
// Database/storage errors propagate so the caller can make an explicit logout decision.
export function removePushTokenForUser(userId: string): Promise<void> {
  if (Platform.OS === "web" || !Device.isDevice) return Promise.resolve();
  if (accountUserId === undefined) syncPushNotificationAccount(userId);
  const epoch = generation;
  return serialized(async () => {
    const bearer = await checkedBearer(userId);
    if (!bearer || !await current(userId, epoch, bearer, true)) return;
    const previous = await ownership();
    const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
    const token = previous?.token ?? (projectId ? (await Notifications.getExpoPushTokenAsync({ projectId })).data : null);
    if (!token || !await current(userId, epoch, bearer, true)) return;
    const revision = Math.max(Date.now(), (previous?.revision ?? 0) + 1);
    await AsyncStorage.setItem(ownershipKey, JSON.stringify({ token, userId: null, revision }));
    if (!await current(userId, epoch, bearer, true)) return;
    // Keep a disabled row as a fence against a timed-out older registration.
    const applied = await pinnedRequest("rpc/register_push_token", bearer, "POST", {
      p_token: token, p_platform: Platform.OS, p_revision: revision, p_enabled: false,
    });
    if (applied !== true) throw new Error("Push token removal was superseded");
    if (await current(userId, epoch, bearer, true)) {
      await AsyncStorage.setItem(ownershipKey, JSON.stringify({ token, userId: null, revision }));
    }
  });
}
