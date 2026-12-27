import * as ImagePicker from "expo-image-picker";
import * as Location from "expo-location";

import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { MaterialCommunityIcons } from "@expo/vector-icons";
import { colors } from "@/styles/themes";
import { router, useLocalSearchParams } from "expo-router";
import styles from "@/styles/homestyles";
import { supabase } from "@/database/supabase";
import { useFocusEffect } from "@react-navigation/native";
import { useMapData } from "@/components/MapDataProvider";

type MeetCoordinates = {
  latitude: number;
  longitude: number;
};

type EditableMeet = {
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
  max_attendees: number | null;
  status: "upcoming" | "cancelled" | "completed";
  moderation_removed?: boolean;
};
function localDateKey(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function defaultMeetDate() {
  return localDateKey(new Date());
}

function dateFromKey(dateKey: string) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(year, month - 1, day, 12, 0, 0, 0);
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  next.setHours(12, 0, 0, 0);
  return next;
}

function addMonths(date: Date, months: number) {
  return new Date(date.getFullYear(), date.getMonth() + months, 1, 12, 0, 0, 0);
}

function monthStartForKey(dateKey: string) {
  const date = dateFromKey(dateKey);
  return new Date(date.getFullYear(), date.getMonth(), 1, 12, 0, 0, 0);
}

function buildCalendarDays(monthDate: Date) {
  const firstOfMonth = new Date(
    monthDate.getFullYear(),
    monthDate.getMonth(),
    1,
    12,
    0,
    0,
    0,
  );
  const mondayOffset = (firstOfMonth.getDay() + 6) % 7;
  const firstCalendarDay = addDays(firstOfMonth, -mondayOffset);
  return Array.from({ length: 42 }, (_unused, index) =>
    addDays(firstCalendarDay, index),
  );
}

function toDateKey(date: Date) {
  return localDateKey(date);
}

function combineDateAndTime(dateKey: string, timeValue: string) {
  const parsed = new Date(`${dateKey}T${timeValue}:00`);
  if (!Number.isFinite(parsed.getTime())) return null;

  return parsed.toISOString();
}

function timeValueFromDate(value: string | null | undefined) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}`;
}
const TIME_OPTIONS = [
  "06:00",
  "07:00",
  "08:00",
  "09:00",
  "10:00",
  "11:00",
  "12:00",
  "13:00",
  "14:00",
  "15:00",
  "16:00",
  "17:00",
  "18:00",
  "19:00",
  "20:00",
  "21:00",
  "22:00",
  "23:00",
];

const CALENDAR_WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const END_TIME_OPTIONS = ["", ...TIME_OPTIONS];

function formatDateOption(dateKey: string) {
  return dateFromKey(dateKey).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

function formatTimeOption(value: string) {
  const [hourRaw, minuteRaw] = value.split(":");
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  const date = new Date();
  date.setHours(hour, minute, 0, 0);
  return date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function EditMeetScreen() {
  const params = useLocalSearchParams<{ meetId?: string | string[] }>();
  const meetId = Array.isArray(params.meetId) ? params.meetId[0] : params.meetId;
  const { myUserId, sessionEpoch, refreshMeets } = useMapData();
  const effectiveUserId = myUserId;
  const identity = useMemo(() => ({ myUserId, sessionEpoch, meetId }), [myUserId, sessionEpoch, meetId]);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const mountedRef = useRef(true);
  const saveRef = useRef<{ identity: typeof identity; busy: boolean; committed: MeetCoordinates & { id: string } | null }>({ identity, busy: false, committed: null });
  const [loadedIdentity, setLoadedIdentity] = useState<typeof identity | null>(null);
  const [committed, setCommitted] = useState(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    saveRef.current = { identity, busy: false, committed: null };
    setSaving(false);
    setCommitted(false);
    setLocating(false);
    setCoverUploading(false);
  }, [identity]);

  const [loadingMeet, setLoadingMeet] = useState(true);
  const [saving, setSaving] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [locationName, setLocationName] = useState("");
  const [address, setAddress] = useState("");
  const [coordinates, setCoordinates] = useState<MeetCoordinates | null>(null);
  const [coverImageUrl, setCoverImageUrl] = useState<string | null>(null);
  const [coverUploading, setCoverUploading] = useState(false);
  const [selectedDate, setSelectedDate] = useState(defaultMeetDate);
  const [visibleMonth, setVisibleMonth] = useState(() =>
    monthStartForKey(defaultMeetDate()),
  );
  const [startTime, setStartTime] = useState("19:00");
  const [endTime, setEndTime] = useState("");
  const [openTimePicker, setOpenTimePicker] = useState<"start" | "end" | null>(
    null,
  );
  const [isDateTimePickerOpen, setIsDateTimePickerOpen] = useState(false);
  const [maxAttendees, setMaxAttendees] = useState("");
  const [isPublic, setIsPublic] = useState(true);
  const [status, setStatus] = useState<EditableMeet["status"]>("upcoming");
  const calendarDays = useMemo(
    () => buildCalendarDays(visibleMonth),
    [visibleMonth],
  );
  const calendarWeeks = useMemo(
    () =>
      Array.from({ length: 6 }, (_unused, index) =>
        calendarDays.slice(index * 7, index * 7 + 7),
      ),
    [calendarDays],
  );

  useFocusEffect(
    useCallback(() => {
      let active = true;

      (async () => {
        const { data } = await supabase.auth.getUser();
        if (active && !data.user) {
          router.replace("/auth?redirectTo=/map");
        }
      })().catch(() => {});

      return () => {
        active = false;
      };
    }, []),
  );

  useEffect(() => {
    let cancelled = false;
    const current = () => !cancelled && mountedRef.current && identityRef.current === identity;

    async function loadMeet() {
      setTitle("");
      setLoadedIdentity(null);
      if (!meetId || !myUserId) {
        setError("Meet not found.");
        setLoadingMeet(false);
        return;
      }

      setLoadingMeet(true);
      setError(null);

      const { data, error: loadErr } = await supabase
        .from("meets")
        .select(
          "id, title, description, cover_image_url, location_name, address, latitude, longitude, start_time, end_time, created_by, is_public, max_attendees, status, moderation_removed",
        )
        .eq("id", meetId)
        .maybeSingle<EditableMeet>();

      if (!current()) return;

      if (loadErr || !data) {
        setError(loadErr?.message ?? "Meet not found.");
        setLoadingMeet(false);
        return;
      }

      if (data.created_by !== myUserId || data.moderation_removed) {
        setError(data.moderation_removed ? "This meet was removed by moderation and cannot be edited." : "Only the host can edit this meet.");
        setLoadingMeet(false);
        return;
      }

      const start = new Date(data.start_time);
      const nextDate = Number.isFinite(start.getTime())
        ? localDateKey(start)
        : defaultMeetDate();

      setTitle(data.title ?? "");
      setDescription(data.description ?? "");
      setLocationName(data.location_name ?? "");
      setAddress(data.address ?? "");
      setCoordinates({ latitude: data.latitude, longitude: data.longitude });
      setCoverImageUrl(data.cover_image_url ?? null);
      setSelectedDate(nextDate);
      setVisibleMonth(monthStartForKey(nextDate));
      setStartTime(timeValueFromDate(data.start_time) || "19:00");
      setEndTime(timeValueFromDate(data.end_time));
      setMaxAttendees(data.max_attendees ? String(data.max_attendees) : "");
      setIsPublic(Boolean(data.is_public));
      setStatus(data.status ?? "upcoming");
      setLoadedIdentity(identity);
      setLoadingMeet(false);
    }

    void loadMeet().catch((failure) => {
      if (!current()) return;
      setError(failure?.message ?? "Could not load meet.");
      setLoadingMeet(false);
    });

    return () => {
      cancelled = true;
    };
  }, [meetId, myUserId, identity]);
  const canSubmit = useMemo(() => {
    return (
      loadedIdentity === identity &&
      (committed || (Boolean(title.trim()) &&
      Boolean(locationName.trim()) &&
      (Boolean(address.trim()) || Boolean(coordinates)) &&
      Boolean(selectedDate) &&
      Boolean(startTime.trim()))) &&
      !saving &&
      !locating &&
      !coverUploading
    );
  }, [
    address,
    coordinates,
    coverUploading,
    locationName,
    saving,
    selectedDate,
    startTime,
    title,
    committed,
    identity,
    loadedIdentity,
    locating,
  ]);

  async function uploadMeetCoverImage(
    asset: ImagePicker.ImagePickerAsset,
    userId: string,
    current: () => boolean,
  ) {
    const response = await fetch(asset.uri);
    const arrayBuffer = await response.arrayBuffer();
    if (!current()) throw new Error("Your account changed. Please try again.");
    const uriParts = asset.uri.split(".");
    const ext = uriParts.length > 1 ? uriParts.pop() || "jpg" : "jpg";
    const path = `${userId}/meets/${Date.now()}.${ext}`;

    const { error: uploadErr } = await supabase.storage
      .from("avatars")
      .upload(path, arrayBuffer, {
        contentType: asset.mimeType ?? "image/jpeg",
        upsert: true,
      });

    if (uploadErr) throw uploadErr;

    const { data } = supabase.storage.from("avatars").getPublicUrl(path);
    return data.publicUrl;
  }

  async function pickMeetCoverImage() {
    const current = () => mountedRef.current && identityRef.current === identity;
    if (!current() || !effectiveUserId || coverUploading || saving || committed) return;

    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!current()) return;
    if (!permission.granted) {
      Alert.alert(
        "Photo access needed",
        "Allow photo library access to add a meet cover image.",
      );
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsEditing: true,
      aspect: [16, 9],
      quality: 0.85,
    });

    if (!current() || result.canceled || !result.assets[0]) return;

    setCoverUploading(true);
    try {
      const uploadedUrl = await uploadMeetCoverImage(
        result.assets[0],
        effectiveUserId,
        current,
      );
      if (!current()) return;
      setCoverImageUrl(uploadedUrl);
    } catch (e: any) {
      if (current()) Alert.alert("Could not upload cover", e?.message ?? "Try again.");
    } finally {
      if (current()) setCoverUploading(false);
    }
  }
  async function useCurrentLocation() {
    const current = () => mountedRef.current && identityRef.current === identity;
    if (!current() || saving || committed || locating) return;
    setLocating(true);
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (!current()) return;
      if (perm.status !== "granted") {
        Alert.alert(
          "Location needed",
          "Allow location access to use your current spot.",
        );
        return;
      }

      const pos = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      if (!current()) return;

      setCoordinates({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
      });
      if (!locationName.trim()) setLocationName("Current location");
    } catch (e: any) {
      if (current()) Alert.alert("Could not get location", e?.message ?? "Try again.");
    } finally {
      if (current()) setLocating(false);
    }
  }

  function pickDate(dateKey: string) {
    setSelectedDate(dateKey);
    setVisibleMonth(monthStartForKey(dateKey));
  }

  const todayKey = localDateKey(new Date());
  const tomorrowKey = toDateKey(addDays(new Date(), 1));
  const activeQuickDate =
    selectedDate === todayKey
      ? "today"
      : selectedDate === tomorrowKey
        ? "tomorrow"
        : "more";
  const monthLabel = visibleMonth.toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
  const dateTimeSummary = `${formatDateOption(selectedDate)} / ${formatTimeOption(startTime)}${
    endTime ? ` - ${formatTimeOption(endTime)}` : ""
  }`;

  async function saveMeet() {
    const operation = saveRef.current;
    const current = () => mountedRef.current && identityRef.current === identity && saveRef.current === operation;
    if (!current() || operation.identity !== identity || operation.busy || !effectiveUserId || !meetId ||
        loadedIdentity !== identity || coverUploading || locating) return;
    operation.busy = true;
    let navigated = false;
    setSaving(true);
    setError(null);
    try {
      if (!operation.committed) {
        const parsedStart = combineDateAndTime(selectedDate, startTime);
        const parsedEnd = endTime ? combineDateAndTime(selectedDate, endTime) : null;
        const parsedMax = maxAttendees.trim() ? Number(maxAttendees.trim()) : null;

        if (!title.trim() || !locationName.trim()) {
          throw new Error("Title and location name are required.");
        }
        if (!address.trim() && !coordinates) {
          throw new Error("Address is required unless you use current location.");
        }
        if (!parsedStart) throw new Error("Choose a valid date and start time.");
        if (endTime && !parsedEnd) throw new Error("Choose a valid end time.");
        if (parsedEnd && new Date(parsedEnd).getTime() <= new Date(parsedStart).getTime()) {
          throw new Error("End time must be after the start time.");
        }
        if (parsedMax !== null && (!Number.isSafeInteger(parsedMax) || parsedMax <= 0)) {
          throw new Error("Max attendees must be a positive whole number.");
        }

        let resolvedCoordinates = coordinates;
        if (!resolvedCoordinates) {
          const geocodeQuery = [address.trim(), locationName.trim()].filter(Boolean).join(" ");
          const geocodeResults = await Location.geocodeAsync(geocodeQuery);
          if (!current()) return;
          const firstResult = geocodeResults[0];
          if (!firstResult) {
            throw new Error("Could not find that address. Try a more specific address.");
          }
          resolvedCoordinates = { latitude: firstResult.latitude, longitude: firstResult.longitude };
          setCoordinates(resolvedCoordinates);
        }
        if (!Number.isFinite(resolvedCoordinates.latitude) || !Number.isFinite(resolvedCoordinates.longitude)) {
          throw new Error("Choose a valid location.");
        }
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        if (!current()) return;
        const session = sessionData.session;
        if (sessionError) throw sessionError;
        if (!session?.access_token || session.user.id !== effectiveUserId) {
          throw new Error("Your account changed. Please try again.");
        }

        const { data, error: updateErr } = await supabase.from("meets")
          .update({
            title: title.trim(),
            description: description.trim() || null,
            cover_image_url: coverImageUrl,
            location_name: locationName.trim(),
            address: address.trim() || null,
            latitude: resolvedCoordinates.latitude,
            longitude: resolvedCoordinates.longitude,
            start_time: parsedStart,
            end_time: parsedEnd,
            is_public: isPublic,
            max_attendees: parsedMax,
            status,
          })
          .eq("id", meetId)
          .eq("created_by", effectiveUserId)
          .eq("moderation_removed", false)
          .select("id, latitude, longitude")
          .setHeader("Authorization", `Bearer ${session.access_token}`)
          .single<{ id: string; latitude: number; longitude: number }>();

        if (!current()) return;
        if (updateErr || !data) {
          throw updateErr ?? new Error("Could not update meet. It may have been removed or is no longer editable.");
        }
        operation.committed = data;
        setCommitted(true);
      }
      await refreshMeets(effectiveUserId);
      if (!current()) return;
      const { data: completion, error: completionError } = await supabase.auth.getSession();
      if (!current()) return;
      if (completionError || completion.session?.user.id !== effectiveUserId) {
        throw new Error("Your account changed. Please try again.");
      }
      const data = operation.committed!;
      router.replace({
        pathname: "/map",
        params: { focusMeetId: data.id, latitude: String(data.latitude), longitude: String(data.longitude) },
      });
      // Keep the synchronous lock after navigation until this screen unmounts.
      navigated = true;
    } catch (failure: any) {
      if (current()) setError(operation.committed
        ? "Your meet was saved. Tap Open saved meet to retry refreshing and opening it."
        : failure?.message ?? "Could not save meet. Please try again.");
    } finally {
      if (current() && !navigated) {
        operation.busy = false;
        setSaving(false);
      }
    }
  }
  if (!effectiveUserId || loadingMeet || (loadedIdentity !== identity && !error)) {
    return (
      <View style={styles.createPlaceholderContainer}>
        <ActivityIndicator />
      </View>
    );
  }

  if (error && !title.trim()) {
    return (
      <View style={styles.createPlaceholderContainer}>
        <Text style={styles.homeErrorText}>{error}</Text>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={styles.createScreen}
    >
      <ScrollView
        style={styles.createScroll}
        contentContainerStyle={styles.createContent}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.createHeader}>
          <Text style={styles.createTitle}>Edit Meet</Text>
          <Text style={styles.createSubtitle}>
            Update the spot, time, and details for your meet.
          </Text>
        </View>

        <View style={styles.createFormCard}>
          <Text style={styles.createMeetFieldLabel}>Meet title</Text>
          <TextInput
            editable={!saving && !committed}
            value={title}
            onChangeText={setTitle}
            placeholder="Cars and Coffee Lafayette"
            placeholderTextColor="#8a8a8a"
            style={styles.homeInput}
          />

          <Text style={styles.createMeetFieldLabel}>Location name</Text>
          <TextInput
            editable={!saving && !committed}
            value={locationName}
            onChangeText={setLocationName}
            placeholder="Night Shift Garage"
            placeholderTextColor="#8a8a8a"
            style={styles.homeInput}
          />

          <Text style={styles.createMeetFieldLabel}>Address</Text>
          <TextInput
            editable={!saving && !committed}
            value={address}
            onChangeText={(value) => {
              setAddress(value);
              setCoordinates(null);
            }}
            placeholder="5620 Johnston St, Lafayette, LA"
            placeholderTextColor="#8a8a8a"
            style={styles.homeInput}
          />

          <Pressable
            onPress={useCurrentLocation}
            disabled={locating || saving || committed}
            style={[styles.createSecondaryAction, locating && { opacity: 0.7 }]}
          >
            {locating ? (
              <ActivityIndicator />
            ) : (
              <>
                <MaterialCommunityIcons
                  name="crosshairs-gps"
                  size={18}
                  color={colors.offwhite}
                />
                <Text style={styles.createSecondaryActionText}>
                  Use current location
                </Text>
              </>
            )}
          </Pressable>
          {coordinates ? (
            <Text style={styles.createLocationResolvedText}>
              Pin ready from {address.trim() ? "address" : "current location"}.
            </Text>
          ) : null}

          <Text style={styles.createMeetFieldLabel}>Cover photo</Text>
          <Pressable
            onPress={pickMeetCoverImage}
            disabled={coverUploading || saving || committed}
            style={[
              styles.createCoverPicker,
              coverImageUrl && styles.createCoverPickerFilled,
              coverUploading && { opacity: 0.72 },
            ]}
          >
            {coverImageUrl ? (
              <Image
                source={{ uri: coverImageUrl }}
                style={styles.createCoverImagePreview}
              />
            ) : (
              <View style={styles.createCoverPlaceholder}>
                <MaterialCommunityIcons
                  name="image-plus"
                  size={28}
                  color={colors.primary}
                />
              </View>
            )}
            <View style={styles.createCoverActionOverlay}>
              {coverUploading ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <>
                  <MaterialCommunityIcons
                    name={coverImageUrl ? "image-edit" : "image-plus"}
                    size={17}
                    color={colors.offwhite}
                  />
                  <Text style={styles.createCoverActionText}>
                    {coverImageUrl ? "Change cover" : "Choose image"}
                  </Text>
                </>
              )}
            </View>
          </Pressable>
          {coverImageUrl ? (
            <Pressable
              onPress={() => setCoverImageUrl(null)}
              disabled={coverUploading || saving || committed}
              style={styles.createCoverRemoveButton}
            >
              <Text style={styles.createCoverRemoveText}>
                Remove cover photo
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            disabled={saving || committed}
            onPress={() => setIsDateTimePickerOpen(true)}
            style={styles.createDateTimeTrigger}
          >
            <View style={styles.createDateTimeTriggerIcon}>
              <MaterialCommunityIcons
                name="calendar-clock"
                size={21}
                color={colors.primary}
              />
            </View>
            <View style={styles.createDateTimeTriggerTextWrap}>
              <Text style={styles.createDateTimeTriggerTitle}>
                Choose date & time
              </Text>
              <Text style={styles.createDateTimeTriggerSummary}>
                {dateTimeSummary}
              </Text>
            </View>
            <MaterialCommunityIcons
              name="chevron-down"
              size={23}
              color={colors.silver}
            />
          </Pressable>

          <Text style={styles.createMeetFieldLabel}>Description</Text>
          <TextInput
            editable={!saving && !committed}
            value={description}
            onChangeText={setDescription}
            placeholder="Bring the daily, the project, or whatever is running."
            placeholderTextColor="#8a8a8a"
            multiline
            style={[styles.homeInput, styles.createDescriptionInput]}
          />

          <View style={styles.createTwoColumnRow}>
            <View style={styles.createTwoColumnField}>
              <Text style={styles.createMeetFieldLabel}>Max attendees</Text>
              <TextInput
                editable={!saving && !committed}
                value={maxAttendees}
                onChangeText={setMaxAttendees}
                placeholder="Optional"
                placeholderTextColor="#8a8a8a"
                keyboardType="number-pad"
                style={styles.homeInput}
              />
            </View>
            <View style={styles.createTwoColumnField}>
              <Text style={styles.createMeetFieldLabel}>Visibility</Text>
              <Pressable
                disabled={saving || committed}
                onPress={() => setIsPublic((prev) => !prev)}
                style={[
                  styles.createVisibilityToggle,
                  isPublic && styles.createVisibilityToggleActive,
                ]}
              >
                <MaterialCommunityIcons
                  name={isPublic ? "earth" : "lock-outline"}
                  size={18}
                  color={isPublic ? colors.black : colors.offwhite}
                />
                <Text
                  style={[
                    styles.createVisibilityToggleText,
                    isPublic && styles.createVisibilityToggleTextActive,
                  ]}
                >
                  {isPublic ? "Public" : "Private"}
                </Text>
              </Pressable>
            </View>
          </View>

          <Text style={styles.createMeetFieldLabel}>Status</Text>
          <View style={styles.createDateQuickRow}>
            {(["upcoming", "cancelled", "completed"] as const).map(
              (nextStatus) => {
                const selected = status === nextStatus;
                return (
                    <Pressable
                      disabled={saving || committed}
                      key={nextStatus}
                    onPress={() => setStatus(nextStatus)}
                    style={[
                      styles.createDateQuickButton,
                      selected && styles.createDateQuickButtonActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.createDateQuickButtonText,
                        selected && styles.createDateQuickButtonTextActive,
                      ]}
                    >
                      {nextStatus.charAt(0).toUpperCase() +
                        nextStatus.slice(1)}
                    </Text>
                  </Pressable>
                );
              },
            )}
          </View>
          {error ? <Text style={styles.homeErrorText}>{error}</Text> : null}

          <Pressable
            onPress={saveMeet}
            accessibilityRole="button"
            accessibilityLabel={committed ? "Open saved meet" : "Save Meet"}
            accessibilityState={{ disabled: !canSubmit, busy: saving }}
            disabled={!canSubmit}
            style={[styles.createSubmitButton, !canSubmit && { opacity: 0.55 }]}
          >
            {saving ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.createSubmitButtonText}>{committed ? "Open saved meet" : "Save Meet"}</Text>
            )}
          </Pressable>
        </View>
      </ScrollView>
      <Modal
        animationType="fade"
        transparent
        visible={isDateTimePickerOpen}
        onRequestClose={() => {
          setOpenTimePicker(null);
          setIsDateTimePickerOpen(false);
        }}
      >
        <View style={styles.createDateTimeModalBackdrop}>
          <View style={styles.createDateTimeModalCard}>
            <View style={styles.createDateQuickRow}>
              <Pressable
                onPress={() => pickDate(todayKey)}
                style={[
                  styles.createDateQuickButton,
                  activeQuickDate === "today" &&
                    styles.createDateQuickButtonActive,
                ]}
              >
                <Text
                  style={[
                    styles.createDateQuickButtonText,
                    activeQuickDate === "today" &&
                      styles.createDateQuickButtonTextActive,
                  ]}
                >
                  Today
                </Text>
              </Pressable>
              <Pressable
                onPress={() => pickDate(tomorrowKey)}
                style={[
                  styles.createDateQuickButton,
                  activeQuickDate === "tomorrow" &&
                    styles.createDateQuickButtonActive,
                ]}
              >
                <Text
                  style={[
                    styles.createDateQuickButtonText,
                    activeQuickDate === "tomorrow" &&
                      styles.createDateQuickButtonTextActive,
                  ]}
                >
                  Tomorrow
                </Text>
              </Pressable>
              <Pressable
                onPress={() => setVisibleMonth(monthStartForKey(selectedDate))}
                style={[
                  styles.createDateQuickButton,
                  activeQuickDate === "more" &&
                    styles.createDateQuickButtonActive,
                ]}
              >
                <Text
                  style={[
                    styles.createDateQuickButtonText,
                    activeQuickDate === "more" &&
                      styles.createDateQuickButtonTextActive,
                  ]}
                >
                  More
                </Text>
                <MaterialCommunityIcons
                  name="chevron-down"
                  size={16}
                  color={
                    activeQuickDate === "more" ? colors.black : colors.silver
                  }
                />
              </Pressable>
            </View>

            <View style={styles.createCalendarHeader}>
              <Pressable
                onPress={() => setVisibleMonth((month) => addMonths(month, -1))}
                style={styles.createCalendarNavButton}
              >
                <MaterialCommunityIcons
                  name="chevron-left"
                  size={22}
                  color={colors.offwhite}
                />
              </Pressable>
              <Text style={styles.createCalendarMonthText}>{monthLabel}</Text>
              <Pressable
                onPress={() => setVisibleMonth((month) => addMonths(month, 1))}
                style={styles.createCalendarNavButton}
              >
                <MaterialCommunityIcons
                  name="chevron-right"
                  size={22}
                  color={colors.offwhite}
                />
              </Pressable>
            </View>

            <View style={styles.createCalendarWeekRow}>
              {CALENDAR_WEEKDAYS.map((weekday) => (
                <Text key={weekday} style={styles.createCalendarWeekdayText}>
                  {weekday}
                </Text>
              ))}
            </View>

            <View style={styles.createCalendarGrid}>
              {calendarWeeks.map((week, weekIndex) => (
                <View
                  key={`week-${weekIndex}`}
                  style={styles.createCalendarWeekDatesRow}
                >
                  {week.map((date) => {
                    const key = toDateKey(date);
                    const selected = selectedDate === key;
                    const muted = date.getMonth() !== visibleMonth.getMonth();
                    const today = key === todayKey;

                    return (
                      <View key={key} style={styles.createCalendarDaySlot}>
                        <Pressable
                          onPress={() => pickDate(key)}
                          style={[
                            styles.createCalendarDayButton,
                            today && styles.createCalendarDayToday,
                            selected && styles.createCalendarDaySelected,
                          ]}
                        >
                          <Text
                            style={[
                              styles.createCalendarDayText,
                              muted && styles.createCalendarDayTextMuted,
                              selected && styles.createCalendarDayTextSelected,
                            ]}
                          >
                            {date.getDate()}
                          </Text>
                          {today ? (
                            <View
                              style={[
                                styles.createCalendarTodayDot,
                                selected &&
                                  styles.createCalendarTodayDotSelected,
                              ]}
                            />
                          ) : null}
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              ))}
            </View>

            <View style={styles.createTimeFieldGroup}>
              <View style={styles.createTimeFieldRow}>
                <Text style={styles.createTimeFieldLabel}>Start time</Text>
                <Pressable
                  onPress={() =>
                    setOpenTimePicker((current) =>
                      current === "start" ? null : "start",
                    )
                  }
                  style={styles.createTimeField}
                >
                  <Text style={styles.createTimeFieldText}>
                    {formatTimeOption(startTime)}
                  </Text>
                  <MaterialCommunityIcons
                    name="chevron-down"
                    size={19}
                    color={colors.silver}
                  />
                </Pressable>
              </View>
              {openTimePicker === "start" ? (
                <View style={styles.createTimeDropdownGrid}>
                  {TIME_OPTIONS.map((time) => {
                    const selected = startTime === time;
                    return (
                      <Pressable
                        key={time}
                        onPress={() => {
                          setStartTime(time);
                          setOpenTimePicker(null);
                        }}
                        style={[
                          styles.createTimeDropdownOption,
                          selected && styles.createTimeDropdownOptionSelected,
                        ]}
                      >
                        <Text
                          style={[
                            styles.createTimeDropdownOptionText,
                            selected &&
                              styles.createTimeDropdownOptionTextSelected,
                          ]}
                        >
                          {formatTimeOption(time)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              <View style={styles.createTimeFieldRow}>
                <Text style={styles.createTimeFieldLabel}>End time</Text>
                <Pressable
                  onPress={() =>
                    setOpenTimePicker((current) =>
                      current === "end" ? null : "end",
                    )
                  }
                  style={styles.createTimeField}
                >
                  <Text style={styles.createTimeFieldText}>
                    {endTime ? formatTimeOption(endTime) : "No end"}
                  </Text>
                  <MaterialCommunityIcons
                    name="chevron-down"
                    size={19}
                    color={colors.silver}
                  />
                </Pressable>
              </View>
              {openTimePicker === "end" ? (
                <View style={styles.createTimeDropdownGrid}>
                  {END_TIME_OPTIONS.map((time) => {
                    const selected = endTime === time;
                    return (
                      <Pressable
                        key={time || "no-end"}
                        onPress={() => {
                          setEndTime(time);
                          setOpenTimePicker(null);
                        }}
                        style={[
                          styles.createTimeDropdownOption,
                          selected && styles.createTimeDropdownOptionSelected,
                        ]}
                      >
                        <Text
                          style={[
                            styles.createTimeDropdownOptionText,
                            selected &&
                              styles.createTimeDropdownOptionTextSelected,
                          ]}
                        >
                          {time ? formatTimeOption(time) : "No end"}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
            </View>

            <View style={styles.createDateTimeActionsRow}>
              <Pressable
                onPress={() => {
                  setOpenTimePicker(null);
                  setIsDateTimePickerOpen(false);
                }}
                style={styles.createDateTimeDoneButton}
              >
                <Text style={styles.createDateTimeDoneText}>Done</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}
