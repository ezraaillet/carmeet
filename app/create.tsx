import * as ImagePicker from "expo-image-picker";
import * as Location from "expo-location";
import { uuid } from "expo-modules-core";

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
import { router } from "expo-router";
import styles from "@/styles/homestyles";
import { supabase } from "@/database/supabase";
import { useFocusEffect } from "@react-navigation/native";
import { useMapData } from "@/components/MapDataProvider";
import { useUserAccount } from "@/components/UserAccountProvider";
import {
  clearPendingCreation, isCreatedMeet, isDefiniteCreationFailure,
  loadPendingCreation, savePendingCreation, type PendingCreation,
} from "@/features/meets/pendingCreation";

type MeetCoordinates = {
  latitude: number;
  longitude: number;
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

export default function CreateScreen() {
  const { myUserId, refreshMeets } = useMapData();
  const { account, isPremium, accessScope, refreshAccount } = useUserAccount();
  const effectiveUserId = myUserId && account?.userId && myUserId !== account.userId
    ? null : myUserId ?? account?.userId ?? null;
  const identity = JSON.stringify([myUserId, account?.userId]);
  const [recoveryEpoch, setRecoveryEpoch] = useState(0);
  const owner = useMemo(() => ({ identity, recoveryEpoch, active: true, ready: false }), [identity, recoveryEpoch]);
  const currentOwner = useRef(owner);
  if (currentOwner.current !== owner) {
    currentOwner.current.active = false;
    currentOwner.current = owner;
  }
  const ownerReady = owner.ready;
  const focused = useRef(true);
  const [recovering, setRecovering] = useState(true);
  const [hasPendingAttempt, setHasPendingAttempt] = useState(false);

  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const creationAttempt = useRef<PendingCreation | null>(null);
  const unconfirmedDispatch = useRef(false);
  const navigatingAfterCreation = useRef(false);
  const navigationBlurred = useRef(false);
  const [createdMeetReady, setCreatedMeetReady] = useState(false);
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

  useEffect(() => {
    owner.active = true;
    owner.ready = false;
    submitting.current = false;
    creationAttempt.current = null;
    unconfirmedDispatch.current = false;
    navigatingAfterCreation.current = false;
    navigationBlurred.current = false;
    setSaving(false);
    setRecovering(true);
    setHasPendingAttempt(false);
    setCreatedMeetReady(false);
    setLocating(false);
    setCoverUploading(false);
    const date = defaultMeetDate();
    setTitle("");
    setDescription("");
    setLocationName("");
    setAddress("");
    setCoordinates(null);
    setCoverImageUrl(null);
    setSelectedDate(date);
    setVisibleMonth(monthStartForKey(date));
    setStartTime("19:00");
    setEndTime("");
    setOpenTimePicker(null);
    setIsDateTimePickerOpen(false);
    setMaxAttendees("");
    setIsPublic(true);
    setError(null);
    let active = true;
    if (effectiveUserId) {
      void loadPendingCreation(effectiveUserId).then((attempt) => {
        if (!active || currentOwner.current !== owner) return;
        creationAttempt.current = attempt;
        unconfirmedDispatch.current = !!attempt && !attempt.created;
        setHasPendingAttempt(!!attempt);
        setCreatedMeetReady(!!attempt?.created);
        if (attempt) {
          const p = attempt.payload;
          const start = new Date(p.p_start_time);
          const time = (value: Date) => `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
          setTitle(p.p_title);
          setDescription(p.p_description ?? "");
          setLocationName(p.p_location_name);
          setAddress(p.p_address ?? "");
          setCoordinates({ latitude: p.p_latitude, longitude: p.p_longitude });
          setCoverImageUrl(p.p_cover_image_url);
          setSelectedDate(localDateKey(start));
          setVisibleMonth(monthStartForKey(localDateKey(start)));
          setStartTime(time(start));
          setEndTime(p.p_end_time ? time(new Date(p.p_end_time)) : "");
          setMaxAttendees(p.p_max_attendees === null ? "" : String(p.p_max_attendees));
          setIsPublic(p.p_is_public);
        }
        owner.ready = true;
        setRecovering(false);
      }).catch((failure: unknown) => {
        if (active && currentOwner.current === owner) {
          setError(failure instanceof Error ? failure.message : "Could not recover saved creation. Please try again.");
          setRecovering(false);
        }
      });
    }
    return () => { active = false; owner.active = false; owner.ready = false; };
  }, [owner, effectiveUserId, recoveryEpoch]);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      focused.current = true;
      // Only an actual blur after navigation permits an intentional new draft.
      if (navigationBlurred.current) {
        navigationBlurred.current = false;
        setRecoveryEpoch(value => value + 1);
      }

      const focusOwner = currentOwner.current;
      (async () => {
        const { data } = await supabase.auth.getUser();
        if (active && focusOwner.active && currentOwner.current === focusOwner && !data.user) {
          router.replace("/auth?redirectTo=/create");
        }
      })().catch(() => {});

      return () => {
        active = false;
        focused.current = false;
        const attempt = creationAttempt.current;
        if (navigatingAfterCreation.current && attempt?.created) {
          navigationBlurred.current = true;
          void clearPendingCreation(attempt.ownerId, attempt.payload.p_request_id, () => true).catch(() => {});
        }
      };
    }, []),
  );

  const canSubmit = useMemo(() => {
    return (
      (hasPendingAttempt || (
        Boolean(title.trim()) &&
        Boolean(locationName.trim()) &&
        (Boolean(address.trim()) || Boolean(coordinates)) &&
        Boolean(selectedDate) &&
        Boolean(startTime.trim())
      )) &&
      !saving &&
      !recovering && ownerReady &&
      !coverUploading &&
      !locating
    );
  }, [
    address,
    coordinates,
    coverUploading,
    hasPendingAttempt,
    recovering,
    ownerReady,
    locating,
    locationName,
    saving,
    selectedDate,
    startTime,
    title,
  ]);

  function isCurrentOwner() {
    return ownerReady && owner.active && currentOwner.current === owner;
  }
  const editingDisabled = saving || recovering || !ownerReady || hasPendingAttempt;
  function edit(change: () => void) {
    if (isCurrentOwner() && owner.ready && !submitting.current && !creationAttempt.current) change();
  }
  async function uploadMeetCoverImage(
    asset: ImagePicker.ImagePickerAsset,
    userId: string,
  ) {
    const response = await fetch(asset.uri);
    const arrayBuffer = await response.arrayBuffer();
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
    if (!isCurrentOwner() || !owner.ready || !effectiveUserId || coverUploading || submitting.current || creationAttempt.current) return;

    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!isCurrentOwner()) return;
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

    if (!isCurrentOwner() || submitting.current || creationAttempt.current) return;
    if (result.canceled || !result.assets[0]) return;

    setCoverUploading(true);
    try {
      const uploadedUrl = await uploadMeetCoverImage(
        result.assets[0],
        effectiveUserId,
      );
      if (isCurrentOwner()) setCoverImageUrl(uploadedUrl);
    } catch (e: any) {
      if (isCurrentOwner()) Alert.alert("Could not upload cover", e?.message ?? "Try again.");
    } finally {
      if (isCurrentOwner()) setCoverUploading(false);
    }
  }
  async function useCurrentLocation() {
    if (!isCurrentOwner() || !owner.ready || submitting.current || creationAttempt.current) return;
    setLocating(true);
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (!isCurrentOwner()) return;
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

      if (!isCurrentOwner()) return;
      setCoordinates({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
      });
      if (!locationName.trim()) setLocationName("Current location");
    } catch (e: any) {
      if (isCurrentOwner()) Alert.alert("Could not get location", e?.message ?? "Try again.");
    } finally {
      if (isCurrentOwner()) setLocating(false);
    }
  }

  function pickDate(dateKey: string) {
    edit(() => {
      setSelectedDate(dateKey);
      setVisibleMonth(monthStartForKey(dateKey));
    });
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

  async function createMeet() {
    // React state alone cannot reject two taps from the same render.
    if (!isCurrentOwner() || !owner.ready || !focused.current || submitting.current || coverUploading || locating) return;
    submitting.current = true;
    setSaving(true);
    setError(null);
    let navigationStarted = false;
    let rpcDispatched = false;
    let hadUnconfirmedDispatch = false;
    try {
      const { data: { user }, error: authError } = await supabase.auth.getUser();
      if (!isCurrentOwner()) return;
      if (authError) throw authError;
      if (!user) throw new Error("You must be signed in to create a meet.");
      const ownerId = user.id;
      if (ownerId !== effectiveUserId) throw new Error("Your account changed. Please try again.");

      let attempt = creationAttempt.current;
      if (attempt && attempt.ownerId !== ownerId) throw new Error("Your account changed. Please try again.");
      if (!attempt?.created) {
        const latestAccount = await refreshAccount(ownerId, user.email ?? account?.email ?? null);
        if (!isCurrentOwner()) return;
        if (!latestAccount?.isPremium) throw new Error("Premium access could not be verified. Please try again.");

        if (!attempt) {
          const parsedStart = combineDateAndTime(selectedDate, startTime);
          const parsedEnd = endTime ? combineDateAndTime(selectedDate, endTime) : null;
          const parsedMax = maxAttendees.trim() ? Number(maxAttendees.trim()) : null;
          if (!title.trim() || !locationName.trim()) throw new Error("Title and location name are required.");
          if (!address.trim() && !coordinates) throw new Error("Address is required unless you use current location.");
          if (!parsedStart) throw new Error("Choose a valid date and start time.");
          if (endTime && !parsedEnd) throw new Error("Choose a valid end time.");
          if (parsedEnd && Date.parse(parsedEnd) <= Date.parse(parsedStart)) throw new Error("End time must be after the start time.");
          if (parsedMax !== null && (!Number.isSafeInteger(parsedMax) || parsedMax <= 0)) throw new Error("Max attendees must be a positive whole number.");

          let resolvedCoordinates = coordinates;
          if (!resolvedCoordinates) {
            const [firstResult] = await Location.geocodeAsync([address.trim(), locationName.trim()].filter(Boolean).join(" "));
            if (!isCurrentOwner()) return;
            if (!firstResult) throw new Error("Could not find that address. Try a more specific address.");
            resolvedCoordinates = { latitude: firstResult.latitude, longitude: firstResult.longitude };
          }
          if (!Number.isFinite(resolvedCoordinates.latitude) || Math.abs(resolvedCoordinates.latitude) > 90 ||
            !Number.isFinite(resolvedCoordinates.longitude) || Math.abs(resolvedCoordinates.longitude) > 180) {
            throw new Error("Choose a valid location.");
          }
          attempt = { version: 1, ownerId, status: "pending", created: null, payload: {
            p_title: title.trim(), p_description: description.trim() || null,
            p_cover_image_url: coverImageUrl, p_location_name: locationName.trim(), p_address: address.trim() || null,
            p_latitude: resolvedCoordinates.latitude, p_longitude: resolvedCoordinates.longitude,
            p_start_time: parsedStart, p_end_time: parsedEnd, p_is_public: isPublic, p_max_attendees: parsedMax,
            p_request_id: uuid.v4(),
          } };
        }
        // No dispatch is allowed until the exact request has durable local recovery.
        creationAttempt.current = attempt;
        setHasPendingAttempt(true);
        attempt = await savePendingCreation(attempt, isCurrentOwner);
        if (!isCurrentOwner() || !attempt) return;
        creationAttempt.current = attempt;
        setCreatedMeetReady(!!attempt.created);
        if (!attempt.created) {
          const { data: current, error: sessionError } = await supabase.auth.getSession();
          if (!isCurrentOwner()) return;
          if (sessionError) throw sessionError;
          if (current.session?.user.id !== ownerId || !current.session.access_token) throw new Error("Your account changed. Please try again.");
          hadUnconfirmedDispatch = unconfirmedDispatch.current;
          unconfirmedDispatch.current = true;
          rpcDispatched = true;
          // Pin the checked session: the shared client may resolve another token
          // between this check and its asynchronous HTTP dispatch.
          const { data, error: insertError } = await supabase.rpc("create_meet", attempt.payload)
            .setHeader("Authorization", `Bearer ${current.session.access_token}`);
          if (!isCurrentOwner()) return;
          if (insertError) throw insertError;
          if (!isCreatedMeet(data)) {
            throw new Error("Creation could not be confirmed. Retry to check the same request.");
          }
          attempt = { ...attempt, status: "created", created: {
            id: data.id, latitude: data.latitude, longitude: data.longitude,
          } };
          creationAttempt.current = attempt;
          setCreatedMeetReady(true);
        }
      }

      // A post-commit refresh/navigation failure retries completion, never INSERT.
      await savePendingCreation(attempt, isCurrentOwner);
      if (!isCurrentOwner()) return;
      const created = attempt.created!;
      await refreshMeets(ownerId);
      if (!isCurrentOwner()) return;
      const { data: current, error: sessionError } = await supabase.auth.getSession();
      if (!isCurrentOwner() || !focused.current) return;
      if (sessionError) throw sessionError;
      if (current.session?.user.id !== ownerId) throw new Error("Your account changed. Please try again.");
      navigatingAfterCreation.current = true;
      router.navigate({ pathname: "/map", params: {
        focusMeetId: created.id, latitude: String(created.latitude), longitude: String(created.longitude),
      } });
      navigationStarted = true;
    } catch (failure: unknown) {
      if (!isCurrentOwner()) return;
      const attempt = creationAttempt.current;
      // A rejected replay cannot disprove a previous unknown commit.
      if (rpcDispatched && !hadUnconfirmedDispatch && attempt && !attempt.created && isDefiniteCreationFailure(failure)) {
        unconfirmedDispatch.current = false;
        try {
          const cleared = await clearPendingCreation(attempt.ownerId, attempt.payload.p_request_id, isCurrentOwner);
          if (!isCurrentOwner()) return;
          if (cleared) {
            creationAttempt.current = null;
            setHasPendingAttempt(false);
          }
        } catch (storageFailure: unknown) {
          if (!isCurrentOwner()) return;
          failure = storageFailure;
        }
      }
      navigatingAfterCreation.current = false;
      const message = failure && typeof failure === "object" && "message" in failure && typeof failure.message === "string"
        ? failure.message : "Could not create meet. Please try again.";
      setError(creationAttempt.current?.created ? "Your meet was created. Tap Open created meet to finish opening it." : message);
    } finally {
      if (isCurrentOwner() && !navigationStarted) {
        submitting.current = false;
        setSaving(false);
      }
    }
  }

  if (!effectiveUserId) {
    return (
      <View style={styles.createPlaceholderContainer}>
        <ActivityIndicator />
      </View>
    );
  }

  if (!isPremium) {
    return (
      <View style={styles.createPremiumScreen}>
        <View style={styles.createPremiumCard}>
          <View style={styles.createPremiumIconWrap}>
            <MaterialCommunityIcons
              name="calendar-star"
              size={30}
              color={colors.primary}
            />
          </View>
          <Text style={styles.createPremiumTitle}>
            Create meets with Premium
          </Text>
          <Text style={styles.createPremiumSubtitle}>
            Host cruises, parking lot hangs, cars and coffee runs, and invite
            the local scene to pull up.
          </Text>

          <View style={styles.createPremiumFeatureList}>
            <View style={styles.createPremiumFeatureRow}>
              <MaterialCommunityIcons
                name="map-marker-plus"
                size={19}
                color={colors.primary}
              />
              <Text style={styles.createPremiumFeatureText}>
                Drop public meet pins on the map
              </Text>
            </View>
            <View style={styles.createPremiumFeatureRow}>
              <MaterialCommunityIcons
                name="account-group"
                size={19}
                color={colors.primary}
              />
              <Text style={styles.createPremiumFeatureText}>
                Track Going and Interested drivers
              </Text>
            </View>
            <View style={styles.createPremiumFeatureRow}>
              <MaterialCommunityIcons
                name="palette-outline"
                size={19}
                color={colors.primary}
              />
              <Text style={styles.createPremiumFeatureText}>
                Unlock profile customizations and socials
              </Text>
            </View>
          </View>

          <Pressable
            style={styles.createPremiumButton}
            onPress={() =>
              router.push({
                pathname: "/edit-profile",
                params: { section: "subscription" },
              })
            }
          >
            <Text style={styles.createPremiumButtonText}>
              Upgrade to Premium
            </Text>
          </Pressable>
        </View>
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
          <Text style={styles.createTitle}>Create Meet</Text>
          <Text style={styles.createSubtitle}>
            Set the spot, time, and details so drivers can find it on the map.
          </Text>
          {accessScope === "sandbox" ? (
            <Text style={styles.createSubtitle}>Sandbox Premium: up to 3 upcoming test meets. Public test meets are visible only to sandbox participants and do not send notifications to normal users.</Text>
          ) : null}
        </View>

        <View style={styles.createFormCard}>
          <Text style={styles.createMeetFieldLabel}>Meet title</Text>
          <TextInput
            value={title}
            editable={!editingDisabled}
            onChangeText={(value) => edit(() => setTitle(value))}
            placeholder="Cars and Coffee Lafayette"
            placeholderTextColor="#8a8a8a"
            style={styles.homeInput}
          />

          <Text style={styles.createMeetFieldLabel}>Location name</Text>
          <TextInput
            value={locationName}
            editable={!editingDisabled}
            onChangeText={(value) => edit(() => setLocationName(value))}
            placeholder="Night Shift Garage"
            placeholderTextColor="#8a8a8a"
            style={styles.homeInput}
          />

          <Text style={styles.createMeetFieldLabel}>Address</Text>
          <TextInput
            value={address}
            editable={!editingDisabled}
            onChangeText={(value) => edit(() => {
              setAddress(value);
              setCoordinates(null);
            })}
            placeholder="5620 Johnston St, Lafayette, LA"
            placeholderTextColor="#8a8a8a"
            style={styles.homeInput}
          />

          <Pressable
            onPress={useCurrentLocation}
            disabled={locating || editingDisabled}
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
            disabled={coverUploading || editingDisabled}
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
              onPress={() => edit(() => setCoverImageUrl(null))}
              disabled={coverUploading || editingDisabled}
              style={styles.createCoverRemoveButton}
            >
              <Text style={styles.createCoverRemoveText}>
                Remove cover photo
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            onPress={() => edit(() => setIsDateTimePickerOpen(true))}
            disabled={editingDisabled}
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
            value={description}
            editable={!editingDisabled}
            onChangeText={(value) => edit(() => setDescription(value))}
            placeholder="Bring the daily, the project, or whatever is running."
            placeholderTextColor="#8a8a8a"
            multiline
            style={[styles.homeInput, styles.createDescriptionInput]}
          />

          <View style={styles.createTwoColumnRow}>
            <View style={styles.createTwoColumnField}>
              <Text style={styles.createMeetFieldLabel}>Max attendees</Text>
              <TextInput
                value={maxAttendees}
                editable={!editingDisabled}
                onChangeText={(value) => edit(() => setMaxAttendees(value))}
                placeholder="Optional"
                placeholderTextColor="#8a8a8a"
                keyboardType="number-pad"
                style={styles.homeInput}
              />
            </View>
            <View style={styles.createTwoColumnField}>
              <Text style={styles.createMeetFieldLabel}>Visibility</Text>
              <Pressable
                onPress={() => edit(() => setIsPublic((prev) => !prev))}
                disabled={editingDisabled}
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

          {error ? <Text style={styles.homeErrorText}>{error}</Text> : null}
          {recovering ? <ActivityIndicator /> : !owner.ready ? (
            <Pressable onPress={() => setRecoveryEpoch(value => value + 1)}>
              <Text>Retry recovery</Text>
            </Pressable>
          ) : null}

          <Pressable
            onPress={createMeet}
            disabled={!canSubmit}
            accessibilityRole="button"
            accessibilityLabel={createdMeetReady ? "Open created meet" : hasPendingAttempt ? "Retry creation" : "Create Meet"}
            accessibilityState={{ disabled: !canSubmit, busy: saving }}
            style={[styles.createSubmitButton, !canSubmit && { opacity: 0.55 }]}
          >
            {saving ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.createSubmitButtonText}>{createdMeetReady ? "Open created meet" : hasPendingAttempt ? "Retry creation" : "Create Meet"}</Text>
            )}
          </Pressable>
        </View>
      </ScrollView>
      <Modal
        animationType="fade"
        transparent
        visible={isDateTimePickerOpen && !editingDisabled}
        onRequestClose={() => edit(() => {
          setOpenTimePicker(null);
          setIsDateTimePickerOpen(false);
        })}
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
                onPress={() => edit(() => setVisibleMonth(monthStartForKey(selectedDate)))}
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
                onPress={() => edit(() => setVisibleMonth((month) => addMonths(month, -1)))}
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
                onPress={() => edit(() => setVisibleMonth((month) => addMonths(month, 1)))}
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
                  onPress={() => edit(() =>
                    setOpenTimePicker((current) =>
                      current === "start" ? null : "start",
                    )
                  )}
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
                        onPress={() => edit(() => {
                          setStartTime(time);
                          setOpenTimePicker(null);
                        })}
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
                  onPress={() => edit(() =>
                    setOpenTimePicker((current) =>
                      current === "end" ? null : "end",
                    )
                  )}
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
                        onPress={() => edit(() => {
                          setEndTime(time);
                          setOpenTimePicker(null);
                        })}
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
                onPress={() => edit(() => {
                  setOpenTimePicker(null);
                  setIsDateTimePickerOpen(false);
                })}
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
