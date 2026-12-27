import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { supabase } from "@/database/supabase";
import { Platform } from "react-native";

export const LOCATION_TRACKING_TASK = "cruizr-background-location";
export const LOCATION_TRACKING_PREFERENCE_KEY = "cruizr:location-tracking-mode";
export type LocationTrackingMode = "while_using" | "always";
type Consent = { version: 1; mode: LocationTrackingMode; userId: string | null; sessionId: string | null };
type Session = { user: { id: string }; access_token: string };
type Flight = { epoch: number; controller: AbortController };

let accountUserId: string | null | undefined;
let accountSessionIdentity: string | number | null | undefined;
let authIdentity: string | null | undefined;
let authRevision = 0;
let epoch = 0;
let consentRevoked = false;
let nativeQueue: Promise<unknown> = Promise.resolve();
let storageQueue: Promise<unknown> = Promise.resolve();
const flights = new Set<Flight>();
const disabled: Consent = { version: 1, mode: "while_using", userId: null, sessionId: null };

// The stable JWT session ID survives token refresh, but not a new login by the same user.
// It is only used with a bearer subsequently verified by getUser, never as authentication.
function sessionId(session: Session | null): string | null {
  try {
    const payload = session?.access_token.split(".")[1];
    if (!payload) return null;
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const value = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")));
    return typeof value.session_id === "string" && value.session_id ? value.session_id : null;
  } catch { return null; }
}

function invalidate() {
  epoch++;
  for (const flight of flights) flight.controller.abort();
}

function serializedNative<T>(action: () => Promise<T>): Promise<T> {
  const result = nativeQueue.then(action);
  nativeQueue = result.catch(() => {});
  return result;
}

function persist(value: Consent, expectedEpoch?: number): Promise<void> {
  const result = storageQueue.then(async () => {
    if (expectedEpoch !== undefined && epoch !== expectedEpoch) return;
    await AsyncStorage.setItem(LOCATION_TRACKING_PREFERENCE_KEY, JSON.stringify(value));
  });
  storageQueue = result.catch(() => {});
  return result;
}

async function stopNative() {
  if (Platform.OS !== "web" && await Location.hasStartedLocationUpdatesAsync(LOCATION_TRACKING_TASK)) {
    await Location.stopLocationUpdatesAsync(LOCATION_TRACKING_TASK);
  }
}

function revoke(): Promise<void> {
  consentRevoked = true;
  invalidate();
  // Neither a permission prompt nor a stuck storage write may delay the native stop.
  const saved = persist(disabled);
  const stopped = serializedNative(stopNative);
  return Promise.all([saved, stopped]).then(() => {});
}

// Call synchronously on every root identity render. This never enables sharing.
export function syncLocationTrackingAccount(
  userId: string | null,
  sessionIdentity?: string | number | null,
): void {
  const changed = (accountUserId !== undefined && accountUserId !== userId)
    || (accountSessionIdentity !== undefined && sessionIdentity !== undefined
      && accountSessionIdentity !== sessionIdentity);
  const initialSignout = accountUserId === undefined && userId === null;
  accountUserId = userId;
  if (sessionIdentity !== undefined) accountSessionIdentity = sessionIdentity;
  if (changed || initialSignout) void revoke().catch(() => {});
}

function acceptSession(session: Session | null) {
  const id = sessionId(session);
  const next = session && id ? JSON.stringify([session.user.id, id]) : null;
  const changed = authIdentity !== undefined && authIdentity !== next;
  authIdentity = next;
  if (changed || !next) void revoke().catch(() => {});
}

// Auth events invalidate synchronously, before React effects. Never await auth in this callback.
supabase.auth.onAuthStateChange((_event, session) => {
  authRevision++;
  acceptSession(session);
});
const hydrationRevision = authRevision;
void supabase.auth.getSession().then(({ data, error }) => {
  if (authRevision === hydrationRevision && authIdentity === undefined && !error) acceptSession(data.session);
}).catch(() => {});

function current(flight: Flight) {
  return flight.epoch === epoch && !flight.controller.signal.aborted;
}

function checkedAwait<T>(promise: PromiseLike<T>, flight: Flight): Promise<T> {
  const signal = flight.controller.signal;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("Location tracking cancelled"));
    if (!current(flight)) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(value => {
      if (current(flight)) resolve(value);
      else abort();
    }, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function run<T>(action: (flight: Flight) => Promise<T>): Promise<T> {
  const flight = { epoch, controller: new AbortController() };
  flights.add(flight);
  const timer = setTimeout(() => {
    flight.controller.abort();
    if (epoch === flight.epoch) void revoke().catch(() => {});
  }, 15_000);
  try { return await action(flight); }
  finally { clearTimeout(timer); flights.delete(flight); }
}

async function checkedSession(flight: Flight): Promise<Session | null> {
  const revision = authRevision;
  const { data, error } = await checkedAwait(supabase.auth.getSession(), flight);
  if (error) throw error;
  const session = data.session;
  const id = sessionId(session);
  if (authRevision !== revision
    && authIdentity !== (session && id ? JSON.stringify([session.user.id, id]) : null)) return null;
  acceptSession(session);
  if (!current(flight) || !session || !sessionId(session)
    || (accountUserId !== undefined && accountUserId !== session.user.id)) return null;
  const verified = await checkedAwait(supabase.auth.getUser(session.access_token), flight);
  if (verified.error) throw verified.error;
  return verified.data.user?.id === session.user.id ? session : null;
}

async function consent(flight: Flight): Promise<Consent | null> {
  await checkedAwait(storageQueue, flight);
  const raw = await checkedAwait(AsyncStorage.getItem(LOCATION_TRACKING_PREFERENCE_KEY), flight);
  try {
    const value = JSON.parse(raw ?? "null");
    return value?.version === 1 && value.mode === "always"
      && typeof value.userId === "string" && typeof value.sessionId === "string" ? value : null;
  } catch { return null; }
}

function owns(value: Consent | null, session: Session) {
  return value?.userId === session.user.id && value.sessionId === sessionId(session);
}

export async function getLocationTrackingMode(): Promise<LocationTrackingMode> {
  let ticket = epoch;
  try {
    return await run(async flight => {
      ticket = flight.epoch;
      const session = await checkedSession(flight);
      if (!session) {
        if (current(flight)) await revoke();
        return "while_using";
      }
      if (consentRevoked) return "while_using";
      const saved = await consent(flight);
      if (owns(saved, session)) return "always";
      if (current(flight)) await revoke();
      return "while_using";
    });
  } catch {
    if (epoch === ticket) await revoke().catch(() => {});
    return "while_using";
  }
}

// Also revokes durable consent, so a headless restart cannot undo an explicit stop/signout.
export function stopBackgroundLocationTracking(): Promise<void> {
  return revoke();
}

export async function setLocationTrackingMode(
  mode: LocationTrackingMode,
  expectedUserId?: string,
): Promise<{ mode: LocationTrackingMode; denied: boolean }> {
  if (mode === "while_using" || Platform.OS === "web") {
    await revoke();
    return { mode: "while_using", denied: false };
  }
  invalidate();
  const ticket = epoch;
  try {
    return await run(async flight => {
      const session = await checkedSession(flight);
      if (!session || (expectedUserId !== undefined && session.user.id !== expectedUserId)) {
        if (current(flight)) await revoke();
        return { mode: "while_using", denied: false };
      }
      const foreground = await checkedAwait(Location.getForegroundPermissionsAsync(), flight);
      let background = await checkedAwait(Location.getBackgroundPermissionsAsync(), flight);
      if (foreground.status === Location.PermissionStatus.GRANTED
        && background.status !== Location.PermissionStatus.GRANTED) {
        background = await checkedAwait(Location.requestBackgroundPermissionsAsync(), flight);
      }
      if (foreground.status !== Location.PermissionStatus.GRANTED
        || background.status !== Location.PermissionStatus.GRANTED) {
        await revoke();
        return { mode: "while_using", denied: true };
      }
      const verified = await checkedSession(flight);
      if (!verified || verified.user.id !== session.user.id || sessionId(verified) !== sessionId(session)) {
        if (current(flight)) await revoke();
        return { mode: "while_using", denied: false };
      }
      await serializedNative(async () => {
        if (!current(flight)) return;
        const started = await Location.hasStartedLocationUpdatesAsync(LOCATION_TRACKING_TASK);
        if (!current(flight)) return;
        // Persist before starting: headless delivery may begin as soon as native start resolves.
        await persist({ version: 1, mode: "always", userId: session.user.id, sessionId: sessionId(session) }, flight.epoch);
        if (!current(flight)) return;
        consentRevoked = false;
        if (!started) await Location.startLocationUpdatesAsync(LOCATION_TRACKING_TASK, {
          accuracy: Location.Accuracy.Balanced,
          distanceInterval: 25,
          timeInterval: 15000,
          pausesUpdatesAutomatically: false,
          showsBackgroundLocationIndicator: true,
          foregroundService: {
            notificationTitle: "Cruizr location sharing is active",
            notificationBody: "Cruizr is updating your location for friends.",
            notificationColor: "#ef4444",
          },
        });
        // Do not timeout/release the native queue while a start is still in progress.
        if (!current(flight)) await stopNative();
      });
      if (!current(flight)) {
        if (epoch === ticket) await revoke();
        return { mode: "while_using", denied: false };
      }
      return { mode: "always", denied: false };
    });
  } catch (error) {
    if (epoch !== ticket) return { mode: "while_using", denied: false };
    await revoke().catch(() => {});
    throw error;
  }
}

async function backgroundLocation(location?: Location.LocationObject) {
  // A failed disable write must not let the previous durable record reauthorize this process.
  if (consentRevoked) {
    await serializedNative(async () => {
      if (consentRevoked) await stopNative();
    }).catch(() => {});
    return;
  }
  const ticket = epoch;
  try {
    await run(async flight => {
      const session = await checkedSession(flight);
      if (!session) { if (current(flight)) await revoke(); return; }
      const saved = await consent(flight);
      if (!owns(saved, session)) { await revoke(); return; }
      if (!location?.coords) return;
      const { latitude, longitude, heading, speed } = location.coords;
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
        || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return;
      const latest = await checkedAwait(supabase.auth.getSession(), flight);
      if (latest.error || latest.data.session?.user.id !== session.user.id
        || sessionId(latest.data.session) !== sessionId(session)) { await revoke(); return; }
      if (latest.data.session.access_token !== session.access_token) return;
      // Pin the checked bearer: the client's auth provider can change before dispatch.
      const { error } = await checkedAwait(supabase.from("locations").upsert({
        user_id: session.user.id, lat: latitude, lng: longitude,
        heading: Number.isFinite(heading) ? heading : null,
        speed: Number.isFinite(speed) ? speed : null,
        updated_at: new Date().toISOString(),
      }).setHeader("Authorization", `Bearer ${session.access_token}`)
        .abortSignal(flight.controller.signal), flight);
      if (error) throw error;
    });
  } catch {
    // Fail closed on unavailable auth/storage or a timed-out dispatch; stale work cannot stop a new owner.
    if (epoch === ticket) await revoke().catch(() => {});
  }
}

if (Platform.OS !== "web" && !TaskManager.isTaskDefined(LOCATION_TRACKING_TASK)) {
  TaskManager.defineTask(LOCATION_TRACKING_TASK, async ({ data, error }) => {
    const locations = (data as { locations?: Location.LocationObject[] } | null)?.locations;
    const latest = locations?.[locations.length - 1];
    const work = error ? stopBackgroundLocationTracking().catch(() => {}) : backgroundLocation(latest);
    // Cleanup stays serialized even when native/storage hangs, but headless execution must finish.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, 15_000); })]);
    } finally { clearTimeout(timer); }
  });
}
