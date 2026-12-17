import AsyncStorage from "@react-native-async-storage/async-storage";

export type CreatedMeet = { id: string; latitude: number; longitude: number };
export type CreationPayload = {
  p_request_id: string;
  p_title: string;
  p_description: string | null;
  p_cover_image_url: string | null;
  p_location_name: string;
  p_address: string | null;
  p_latitude: number;
  p_longitude: number;
  p_start_time: string;
  p_end_time: string | null;
  p_is_public: boolean;
  p_max_attendees: number | null;
};
export type PendingCreation = {
  version: 1;
  ownerId: string;
  status: "pending" | "created";
  payload: CreationPayload;
  created: CreatedMeet | null;
};

const queues = new Map<string, Promise<unknown>>();
const keyFor = (ownerId: string) => `carmeet:pending-creation:v1:${encodeURIComponent(ownerId)}`;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nullableString = (value: unknown) => value === null || typeof value === "string";
const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const latitude = (value: unknown) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 90;
const longitude = (value: unknown) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 180;

export function isCreatedMeet(value: unknown): value is CreatedMeet {
  if (!value || typeof value !== "object") return false;
  const meet = value as CreatedMeet;
  return typeof meet.id === "string" && !!meet.id && latitude(meet.latitude) && longitude(meet.longitude);
}

function parseRecord(raw: string | null, ownerId: string): PendingCreation | null {
  if (raw === null) return null;
  try {
    const record = JSON.parse(raw) as PendingCreation;
    const p = record.payload;
    // All twelve RPC arguments are required; unexpected arguments fail closed.
    if (record.version === 1 && record.ownerId === ownerId && p && Object.keys(p).length === 12 &&
      typeof p.p_request_id === "string" && uuidPattern.test(p.p_request_id) &&
      typeof p.p_title === "string" && !!p.p_title.trim() &&
      typeof p.p_location_name === "string" && !!p.p_location_name.trim() &&
      nullableString(p.p_description) && nullableString(p.p_cover_image_url) && nullableString(p.p_address) &&
      latitude(p.p_latitude) && longitude(p.p_longitude) && timestamp(p.p_start_time) &&
      (p.p_end_time === null || (timestamp(p.p_end_time) && Date.parse(p.p_end_time) > Date.parse(p.p_start_time))) &&
      typeof p.p_is_public === "boolean" &&
      (p.p_max_attendees === null || (Number.isSafeInteger(p.p_max_attendees) && p.p_max_attendees > 0)) &&
      ((record.status === "pending" && record.created === null) ||
        (record.status === "created" && isCreatedMeet(record.created)))) return record;
  } catch { /* A damaged cache must not silently become a new request. */ }
  throw new Error("Saved meet creation could not be recovered. Please try again; no new request was sent.");
}

function serialized<T>(ownerId: string, operation: () => Promise<T>): Promise<T> {
  const result = (queues.get(ownerId) ?? Promise.resolve()).catch(() => {}).then(operation);
  queues.set(ownerId, result);
  void result.finally(() => {
    if (queues.get(ownerId) === result) queues.delete(ownerId);
  }).catch(() => {});
  return result;
}

export function loadPendingCreation(ownerId: string) {
  return serialized(ownerId, async () => parseRecord(await AsyncStorage.getItem(keyFor(ownerId)), ownerId));
}

// Read/compare/write operations share a per-owner queue across mounted screens.
// A late worker can neither replace a newer request nor downgrade a created one.
export function savePendingCreation(record: PendingCreation, active: () => boolean) {
  return serialized(record.ownerId, async () => {
    parseRecord(JSON.stringify(record), record.ownerId);
    const existing = parseRecord(await AsyncStorage.getItem(keyFor(record.ownerId)), record.ownerId);
    if (!active()) return existing;
    if (existing && (existing.payload.p_request_id !== record.payload.p_request_id || existing.status === "created")) return existing;
    await AsyncStorage.setItem(keyFor(record.ownerId), JSON.stringify(record));
    return record;
  });
}

export function clearPendingCreation(ownerId: string, requestId: string, active: () => boolean) {
  return serialized(ownerId, async () => {
    const existing = parseRecord(await AsyncStorage.getItem(keyFor(ownerId)), ownerId);
    if (!active()) return false;
    if (existing && existing.payload.p_request_id !== requestId) return false;
    await AsyncStorage.removeItem(keyFor(ownerId));
    return true;
  });
}

export function isDefiniteCreationFailure(error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error) || typeof error.code !== "string") return false;
  if (error.code === "40003") return false; // statement_completion_unknown
  // Recognized SQLSTATE classes, not arbitrary five-letter transport codes.
  // Connection exceptions (08) can have an unknown commit outcome.
  return /^(00|01|02|03|07|09|0A|0B|0F|0L|0P|0Z|20|21|22|23|24|25|26|27|28|2B|2D|2F|34|38|39|3B|3D|3F|40|42|44|53|54|55|57|58|F0|HV|P0|XX)[0-9A-Z]{3}$/.test(error.code) ||
    error.code === "PGRST202" || error.code === "PGRST203";
}
