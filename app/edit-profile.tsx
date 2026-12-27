import * as ImagePicker from "expo-image-picker";
import * as Location from "expo-location";

import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Linking,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  Share,
  Text,
  TextInput,
  View,
} from "react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ComponentProps } from "react";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useFocusEffect } from "@react-navigation/native";
import { colors } from "@/styles/themes";
import { ensureMinimalProfileExists } from "@/utils/profileReadiness";
import {
  getLocationTrackingMode,
  setLocationTrackingMode,
  type LocationTrackingMode,
} from "@/features/location/locationTracking";
import { removePushTokenForUser, suspendPushNotificationRegistration } from "@/features/notifications/pushNotifications";
import {
  getPremiumOffering,
  hasPremiumEntitlement,
  purchasePremiumPackage,
  reconcilePremium,
  restorePremiumPurchases,
} from "@/features/billing/billingService";
import { PREMIUM_FEATURES, PREMIUM_PRODUCTS, premiumProductId } from "@/features/billing/premiumFeatures";
import { completeBillingAction, refreshBillingAccount } from "@/features/billing/purchaseFlow";
import type { PurchasesPackage } from "react-native-purchases";
import { router, useLocalSearchParams } from "expo-router";
import s from "@/styles/profilestyles";
import { supabase } from "../database/supabase";
import { useMapData } from "@/components/MapDataProvider";
import { useUserAccount } from "@/components/UserAccountProvider";
import CarManager from "@/components/CarManager";
import { getSupportLinks } from "@/features/support/supportLinks";

type ProfileRow = {
  id: string;
  username: string | null;
  display_name: string | null;
  photo_url: string | null;
  location_visibility: string | null;
  home_privacy_lat?: number | null;
  home_privacy_lng?: number | null;
  home_privacy_radius_m?: number | null;
  home_privacy_loaded?: boolean;
  home_privacy_error?: string | null;
  bio?: string | null;
  city?: string | null;
  state?: string | null;
  instagram_handle?: string | null;
  tiktok_handle?: string | null;
  twitter_handle?: string | null;
  snapchat_handle?: string | null;
  banner_url?: string | null;
  onboarded?: boolean | null;
};

type ProfileCustomizationRow = {
  user_id: string;
  accent_color: string | null;
};

type SettingsSection =
  | "main"
  | "profile"
  | "privacy"
  | "subscription"
  | "cars"
  | "account";

const DEFAULT_ACCENT_COLOR = "#ef4444";
const HOME_PRIVACY_MIN_MILES = 0.05;
const HOME_PRIVACY_MAX_MILES = 2;
const HOME_PRIVACY_STEP_MILES = 0.01;
const ACCENT_COLOR_PRESETS = [
  "#ef4444",
  "#dc2626",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#06b6d4",
  "#3b82f6",
  "#a855f7",
];
const PREMIUM_FEATURE_ICONS: ComponentProps<typeof MaterialCommunityIcons>["name"][] = [
  "map-marker-plus-outline",
  "account-multiple-check-outline",
  "link-variant",
  "palette-outline",
];

function HomePrivacyRadiusSlider({
  value,
  min,
  max,
  step,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  const [width, setWidth] = useState(0);
  const trackRef = useRef<any>(null);
  const trackLeftRef = useRef(0);
  const fraction = (value - min) / (max - min);
  const updateFromX = useCallback((pageX: number) => {
    if (!width) return;
    const x = pageX - trackLeftRef.current;
    const raw = min + Math.max(0, Math.min(1, x / width)) * (max - min);
    onChange(Math.round(raw / step) * step);
  }, [max, min, onChange, step, width]);
  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (_event, gestureState) => {
      trackRef.current?.measureInWindow((x: number) => {
        trackLeftRef.current = x;
        updateFromX(gestureState.x0);
      });
    },
    onPanResponderMove: (_event, gestureState) => updateFromX(gestureState.moveX),
    onPanResponderRelease: (_event, gestureState) => updateFromX(gestureState.moveX),
  }), [updateFromX]);

  return (
    <View
      ref={trackRef}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      {...responder.panHandlers}
      style={s.homePrivacySlider}
    >
      <View style={s.homePrivacySliderTrack}>
        <View style={[s.homePrivacySliderFill, { width: `${fraction * 100}%` }]} />
        <View style={[s.homePrivacySliderThumb, { left: `${fraction * 100}%` }]} />
      </View>
    </View>
  );
}

export default function EditProfileScreen() {
  const params = useLocalSearchParams<{ section?: string }>();
  const {
    myUserId,
    sessionEpoch = 0,
    profilesById,
    refresh,
    loading: mapDataLoading,
  } = useMapData();
  const { account, isPremium: accountIsPremium, accessScope, refreshAccount } = useUserAccount();
  const identity = useMemo(() => ({ userId: myUserId, epoch: sessionEpoch }), [myUserId, sessionEpoch]);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const mountedRef = useRef(true);
  const saveFlightRef = useRef<object | null>(null);
  const billingFlightRef = useRef<object | null>(null);
  const accountFlightRef = useRef<object | null>(null);
  const pinGenerationRef = useRef(0);
  const support = getSupportLinks();
  const isCurrent = (owner: typeof identity) => mountedRef.current && identityRef.current === owner;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const [activeSection, setActiveSection] = useState<SettingsSection>(() =>
    params.section === "subscription" || params.section === "cars" ? params.section : "main",
  );
  const [profile, setProfile] = useState<ProfileRow | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [bannerUrl, setBannerUrl] = useState<string | null>(null);
  const [locationVis, setLocationVis] = useState("none");
  const [homePrivacyEnabled, setHomePrivacyEnabled] = useState(false);
  const [homePrivacyLat, setHomePrivacyLat] = useState<number | null>(null);
  const [homePrivacyLng, setHomePrivacyLng] = useState<number | null>(null);
  const [homePrivacyRadiusMiles, setHomePrivacyRadiusMiles] = useState(HOME_PRIVACY_MIN_MILES);
  const [homePrivacyLoading, setHomePrivacyLoading] = useState(false);
  const [homePrivacyError, setHomePrivacyError] = useState<string | null>(null);
  const [homePrivacyLoaded, setHomePrivacyLoaded] = useState(false);
  const [homePrivacyDirty, setHomePrivacyDirty] = useState(false);
  const [privacyRetry, setPrivacyRetry] = useState(0);
  const [locationTrackingMode, setLocationTrackingModeState] =
    useState<LocationTrackingMode>("while_using");
  const [locationTrackingError, setLocationTrackingError] = useState<string | null>(null);
  const [locationTrackingRequesting, setLocationTrackingRequesting] = useState(false);
  const [bio, setBio] = useState("");
  const [instagramHandle, setInstagramHandle] = useState("");
  const [tiktokHandle, setTiktokHandle] = useState("");
  const [twitterHandle, setTwitterHandle] = useState("");
  const [snapchatHandle, setSnapchatHandle] = useState("");
  const [city, setCity] = useState<string | null>(null);
  const [state, setState] = useState<string | null>(null);
  const [accentColor, setAccentColor] = useState(DEFAULT_ACCENT_COLOR);
  const [customizationLoading, setCustomizationLoading] = useState(false);
  const [customizationSavingColor, setCustomizationSavingColor] = useState<
    string | null
  >(null);
  const [loadingLocal, setLoadingLocal] = useState(true);
  const [saving, setSaving] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [accountActionLoading, setAccountActionLoading] = useState(false);
  const deletionRef = useRef<{ owner: typeof identity; cleaned: boolean; deleted: boolean } | null>(null);
  const [deletionStatus, setDeletionStatus] = useState<{ owner: typeof identity; deleted: boolean } | null>(null);
  const [premiumPackages, setPremiumPackages] = useState<PurchasesPackage[]>([]);
  const [offeringLoading, setOfferingLoading] = useState(false);
  const [offeringError, setOfferingError] = useState<string | null>(null);
  const [offeringReload, setOfferingReload] = useState(0);
  const [billingLoading, setBillingLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      return () => {
        pinGenerationRef.current++;
        setActiveSection("main");
        setLocationTrackingError(null);
      };
    }, []),
  );

  useEffect(() => {
    if (params.section === "subscription" || params.section === "cars") setActiveSection(params.section);
  }, [params.section]);

  useEffect(() => {
    if (activeSection !== "subscription" || !myUserId) return;
    let cancelled = false;
    setOfferingLoading(true);
    setOfferingError(null);
    setPremiumPackages([]);
    void getPremiumOffering(myUserId)
      .then((offering) => {
        if (cancelled) return;
        const order = Object.keys(PREMIUM_PRODUCTS);
        const packages = (offering?.availablePackages ?? [])
          .filter((item) => premiumProductId(item.product.identifier))
          .sort((a, b) => order.indexOf(a.product.identifier) - order.indexOf(b.product.identifier));
        setPremiumPackages(packages);
        if (!packages.length) setOfferingError("Subscription options are unavailable. Please try again shortly.");
      })
      .catch(() => {
        if (!cancelled) setOfferingError("Could not load subscription options. Please try again.");
      })
      .finally(() => { if (!cancelled) setOfferingLoading(false); });
    return () => { cancelled = true; };
  }, [activeSection, myUserId, offeringReload]);

  const initials = useMemo(() => {
    const src = displayName || username || email || "";
    return src
      .split(" ")
      .map((p) => p[0])
      .join("")
      .slice(0, 2)
      .toUpperCase();
  }, [displayName, username, email]);

  const membership = account?.userId === myUserId ? account?.membership : null;
  const membershipPlan = membership?.plan ?? "free";
  const membershipStatus = membership?.status ?? "inactive";
  const isPremium = account?.userId === myUserId && accountIsPremium;
  const appliedAccentColor = isPremium ? accentColor : DEFAULT_ACCENT_COLOR;
  const hasLocation = Boolean(city || state);
  const locationText = [city, state].filter(Boolean).join(", ");
  const loading = profile?.id !== myUserId && (loadingLocal || mapDataLoading);
  const cachedSelfProfile = myUserId ? profilesById?.[myUserId] as ProfileRow | undefined : undefined;

  const hydrateProfile = useCallback((row: ProfileRow | null) => {
    setProfile(row);
    setUsername(row?.username ?? "");
    setDisplayName(row?.display_name ?? "");
    setPhotoUrl(row?.photo_url ?? null);
    setBannerUrl(row?.banner_url ?? null);
    setLocationVis(row?.location_visibility ?? "none");
    const hasHomePrivacy = Number.isFinite(row?.home_privacy_lat) && Number.isFinite(row?.home_privacy_lng) &&
      Number.isFinite(row?.home_privacy_radius_m);
    setHomePrivacyEnabled(hasHomePrivacy);
    setHomePrivacyLat(hasHomePrivacy ? row?.home_privacy_lat ?? null : null);
    setHomePrivacyLng(hasHomePrivacy ? row?.home_privacy_lng ?? null : null);
    setHomePrivacyRadiusMiles(hasHomePrivacy
      ? Math.min(HOME_PRIVACY_MAX_MILES, Math.max(HOME_PRIVACY_MIN_MILES, (row?.home_privacy_radius_m ?? 0) / 1609.344))
      : HOME_PRIVACY_MIN_MILES);
    setHomePrivacyLoaded(row?.home_privacy_loaded === true);
    if (row?.home_privacy_loaded === true) setHomePrivacyLoading(false);
    setHomePrivacyDirty(false);
    setHomePrivacyError(row?.home_privacy_error ?? null);
    setBio(row?.bio ?? "");
    setInstagramHandle(row?.instagram_handle ?? "");
    setTiktokHandle(row?.tiktok_handle ?? "");
    setTwitterHandle(row?.twitter_handle ?? "");
    setSnapchatHandle(row?.snapchat_handle ?? "");
    setCity(row?.city ?? null);
    setState(row?.state ?? null);
  }, []);

  useEffect(() => {
    let mounted = true;
    let authChanged = false;

    (async () => {
      const { data } = await supabase.auth.getUser();
      if (!mounted || authChanged) return;
      setEmail(data.user?.email ?? null);
    })();

    const { data: sub } = supabase.auth.onAuthStateChange((_evt, session) => {
      if (!mounted) return;
      authChanged = true;
      setEmail(session?.user?.email ?? null);
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setSaving(false);
    setSigningOut(false);
    setAccountActionLoading(false);
    setBillingLoading(false);
    setLocationTrackingRequesting(false);
    setHomePrivacyLoading(false);
    pinGenerationRef.current++;
    setLocationTrackingModeState("while_using");
    void getLocationTrackingMode().then((mode) => {
      if (!cancelled) setLocationTrackingModeState(mode);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [identity]);

  useEffect(() => {
    const generation = pinGenerationRef;
    return () => { generation.current++; };
  }, [activeSection, identity]);

  useEffect(() => {
    let cancelled = false;

    hydrateProfile(null);

    (async () => {
      setError(null);

      if (!myUserId) {
        setProfile(null);
        setLoadingLocal(false);
        return;
      }

      const cached = cachedSelfProfile;
      if (cached?.id === myUserId) {
        if (!cancelled) {
          hydrateProfile(cached);
          setLoadingLocal(false);
        }
        return;
      }

      try {
        setLoadingLocal(true);
        const row = (await ensureMinimalProfileExists(myUserId)) as ProfileRow;
        if (cancelled || row.id !== myUserId) return;
        hydrateProfile(row);
      } catch (e: any) {
        if (!cancelled) setError(e?.message ?? "Failed to load profile.");
      } finally {
        if (!cancelled) setLoadingLocal(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [hydrateProfile, myUserId, sessionEpoch, cachedSelfProfile]);

  useEffect(() => {
    if (activeSection !== "privacy" || !myUserId || homePrivacyLoaded) {
      setHomePrivacyLoading(false);
      return;
    }
    let cancelled = false;
    const owner = identity;
    setHomePrivacyLoading(true);
    void (async () => {
      try {
        const { data, error: privacyError } = await supabase.from("user_home_privacy")
          .select("lat, lng, radius_m").eq("user_id", myUserId).maybeSingle();
        if (cancelled || identityRef.current !== owner) return;
        if (privacyError) throw privacyError;
        setHomePrivacyEnabled(Boolean(data));
        setHomePrivacyLat(data?.lat ?? null);
        setHomePrivacyLng(data?.lng ?? null);
        setHomePrivacyRadiusMiles(data ? data.radius_m / 1609.344 : HOME_PRIVACY_MIN_MILES);
        setHomePrivacyLoaded(true);
        setHomePrivacyDirty(false);
        setHomePrivacyError(null);
        setProfile((previous) => previous?.id === myUserId ? { ...previous, home_privacy_loaded: true,
          home_privacy_error: null, home_privacy_lat: data?.lat ?? null, home_privacy_lng: data?.lng ?? null,
          home_privacy_radius_m: data?.radius_m ?? null } : previous);
      } catch {
        if (!cancelled && identityRef.current === owner) {
          setHomePrivacyError("Could not load your home privacy zone. Retry before changing privacy settings. Your saved zone has not been changed.");
        }
      } finally {
        if (!cancelled && identityRef.current === owner) setHomePrivacyLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [activeSection, homePrivacyLoaded, identity, myUserId, privacyRetry]);

  useEffect(() => {
    let cancelled = false;
    setAccentColor(DEFAULT_ACCENT_COLOR);
    setCustomizationLoading(Boolean(myUserId));
    setCustomizationSavingColor(null);
    if (myUserId) void (async () => {
      try {
        const { data, error: loadErr } = await supabase
          .from("profile_customizations")
          .select("user_id, accent_color")
          .eq("user_id", myUserId)
          .maybeSingle<ProfileCustomizationRow>();
        if (!cancelled && !loadErr && data?.user_id === myUserId) {
          setAccentColor(data.accent_color || DEFAULT_ACCENT_COLOR);
        }
      } finally {
        if (!cancelled) setCustomizationLoading(false);
      }
    })().catch(() => {});
    return () => { cancelled = true; };
  }, [myUserId]);

  async function uploadImageToStorage(
    asset: ImagePicker.ImagePickerAsset,
    bucket: string,
    pathPrefix: string,
  ): Promise<string> {
    const ext =
      asset.fileName?.split(".").pop() || asset.uri.split(".").pop() || "jpg";
    const path = `${pathPrefix}/${Date.now()}.${ext}`;
    const contentType =
      asset.mimeType ||
      (ext === "png"
        ? "image/png"
        : ext === "jpg" || ext === "jpeg"
          ? "image/jpeg"
          : "image/*");

    const response = await fetch(asset.uri);
    const arrayBuffer = await response.arrayBuffer();

    const { error: upErr } = await supabase.storage
      .from(bucket)
      .upload(path, arrayBuffer, {
        contentType,
        upsert: true,
      });

    if (upErr) throw upErr;

    const { data } = supabase.storage.from(bucket).getPublicUrl(path);
    return data.publicUrl;
  }

  async function pickProfileImage() {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (perm.status !== "granted") {
      Alert.alert("Permission needed", "We need access to your photos.");
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: "images",
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.9,
    });

    if (result.canceled || !result.assets[0]) return;

    try {
      if (!myUserId) throw new Error("No user id");
      const uploadedUrl = await uploadImageToStorage(
        result.assets[0],
        "avatars",
        `${myUserId}`,
      );
      setPhotoUrl(uploadedUrl);
    } catch (e: any) {
      Alert.alert("Upload failed", e?.message ?? "Unknown error");
    }
  }

  async function pickBannerImage() {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (perm.status !== "granted") {
      Alert.alert("Permission needed", "We need access to your photos.");
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: "images",
      allowsEditing: true,
      aspect: [16, 9],
      quality: 0.9,
    });

    if (result.canceled || !result.assets[0]) return;

    try {
      if (!myUserId) throw new Error("No user id");
      const uploadedUrl = await uploadImageToStorage(
        result.assets[0],
        "avatars",
        `${myUserId}/banners`,
      );
      setBannerUrl(uploadedUrl);
    } catch (e: any) {
      Alert.alert("Upload failed", e?.message ?? "Unknown error");
    }
  }

  function goBackFromSettings() {
    if (activeSection !== "main") {
      setActiveSection("main");
      return;
    }
    router.replace("/profile");
  }

  function cancelSectionEditing() {
    if (saving) return;
    pinGenerationRef.current++;
    setHomePrivacyLoading(false);
    if (profile) hydrateProfile(profile);
    const owner = identity;
    void getLocationTrackingMode().then((mode) => {
      if (isCurrent(owner)) setLocationTrackingModeState(mode);
    }).catch(() => {});
    setLocationTrackingError(null);
    setActiveSection("main");
  }

  function chooseLocationTrackingMode(mode: LocationTrackingMode) {
    if (saving) return;
    setLocationTrackingModeState(mode);
    setLocationTrackingError(null);
  }

  function openLocationSettings() {
    void Linking.openSettings().catch(() => {
      Alert.alert(
        "Open iPhone Settings",
        "Open Settings > Privacy & Security > Location Services > Cruizr and choose Always.",
      );
    });
  }

  async function setHomePrivacyPin() {
    if (!homePrivacyLoaded || saving) return;
    const owner = identity;
    const pinGeneration = ++pinGenerationRef.current;
    const currentPin = () => isCurrent(owner) && pinGenerationRef.current === pinGeneration;
    setHomePrivacyLoading(true);
    setHomePrivacyError(null);
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (!currentPin()) return;
      if (permission.status !== "granted") {
        setHomePrivacyError("Location permission is needed to set your home pin.");
        return;
      }
      const position = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      });
      if (!currentPin()) return;
      setHomePrivacyLat(position.coords.latitude);
      setHomePrivacyLng(position.coords.longitude);
      setHomePrivacyEnabled(true);
      setHomePrivacyDirty(true);
    } catch {
      if (currentPin()) setHomePrivacyError("Could not get your current location. Please try again.");
    } finally {
      if (currentPin()) setHomePrivacyLoading(false);
    }
  }

  async function checkedSession(owner: typeof identity) {
    const { data, error: sessionError } = await supabase.auth.getSession();
    if (!isCurrent(owner) || sessionError || !data.session?.access_token || data.session.user.id !== owner.userId) {
      throw new Error("Your session changed. Please try again.");
    }
    return data.session;
  }

  async function saveProfile(returnToMain = false) {
    if (!myUserId || !isCurrent(identity) || saveFlightRef.current === identity) return;
    const owner = identity;
    const privacySection = activeSection === "privacy";
    if (!privacySection && !username.trim() && !displayName.trim()) {
      setError("Choose a username or display name before saving your profile.");
      return;
    }
    if (privacySection && (!homePrivacyLoaded || homePrivacyLoading)) {
      setError("Load your saved home privacy settings before saving this section.");
      return;
    }
    if (privacySection && homePrivacyEnabled && (homePrivacyLat === null || homePrivacyLng === null)) {
      setError("Set a home pin before saving the home privacy zone.");
      return;
    }
    saveFlightRef.current = owner;
    setSaving(true);
    setError(null);
    try {
      const session = await checkedSession(owner);
      const payload = privacySection ? { location_visibility: locationVis } : {
      username: username.trim() || null,
      display_name: displayName.trim() || null,
      photo_url: photoUrl || null,
      banner_url: bannerUrl || null,
      bio: bio.trim() || null,
      ...(isPremium ? {
        instagram_handle: instagramHandle.trim() || null,
        tiktok_handle: tiktokHandle.trim() || null,
        twitter_handle: twitterHandle.trim() || null,
        snapchat_handle: snapchatHandle.trim() || null,
      } : {}),
      onboarded: true,
      };
      const { data, error: upErr } = await supabase.from("profiles").update(payload)
        .eq("id", myUserId).setHeader("Authorization", `Bearer ${session.access_token}`)
        .select("*").single<ProfileRow>();
      if (!isCurrent(owner)) return;
      if (upErr || !data) throw upErr ?? new Error("Your profile could not be saved.");

      // Only an explicit edit of successfully loaded privacy settings may mutate the zone.
      if (privacySection && homePrivacyDirty) {
        const privacySession = await checkedSession(owner);
        const query = homePrivacyEnabled
          ? supabase.from("user_home_privacy").upsert({ user_id: myUserId, lat: homePrivacyLat,
              lng: homePrivacyLng, radius_m: homePrivacyRadiusMiles * 1609.344 }, { onConflict: "user_id" })
          : supabase.from("user_home_privacy").delete().eq("user_id", myUserId);
        const result = await query.setHeader("Authorization", `Bearer ${privacySession.access_token}`);
        if (!isCurrent(owner)) return;
        if (result.error) throw result.error;
      }
      if (privacySection) {
        await checkedSession(owner);
        setLocationTrackingRequesting(true);
        const trackingResult = await setLocationTrackingMode(locationTrackingMode, myUserId);
        if (!isCurrent(owner)) return;
        setLocationTrackingModeState(trackingResult.mode);
        if (trackingResult.denied) {
          setLocationTrackingError("Your visibility settings were saved, but iPhone did not grant Always access. Open iPhone Settings to enable it, then save again.");
          return;
        }
        setLocationTrackingError(null);
      }
      hydrateProfile({ ...profile, ...data, home_privacy_loaded: homePrivacyLoaded,
        home_privacy_lat: homePrivacyEnabled ? homePrivacyLat : null,
        home_privacy_lng: homePrivacyEnabled ? homePrivacyLng : null,
        home_privacy_radius_m: homePrivacyEnabled ? homePrivacyRadiusMiles * 1609.344 : null });
      await refresh(myUserId);
      if (!isCurrent(owner)) return;
      if (returnToMain) setActiveSection("main");
      else router.back();
    } catch (saveError: unknown) {
      if (isCurrent(owner)) setError(saveError instanceof Error ? saveError.message : (saveError as { message?: string })?.message ?? "Could not save settings. Please try again.");
    } finally {
      if (saveFlightRef.current === owner) saveFlightRef.current = null;
      if (isCurrent(owner)) {
        setSaving(false);
        setLocationTrackingRequesting(false);
      }
    }
  }

  async function saveAccentColor(nextColor: string) {
    if (!myUserId || !isPremium) return;
    setCustomizationSavingColor(nextColor);

    // Test styling is never promoted into production. A real purchase may
    // replace the owner's test-only singleton with a new production row.
    if (accessScope === "production") {
      const { error: deleteError } = await supabase.from("profile_customizations")
        .delete().eq("user_id", myUserId).eq("is_sandbox", true);
      if (deleteError) {
        Alert.alert("Could not save color", "Please try again.");
        setCustomizationSavingColor(null);
        return;
      }
    }

    const { error: upsertErr } = await supabase
      .from("profile_customizations")
      .upsert(
        {
          user_id: myUserId,
          accent_color: nextColor,
        },
        { onConflict: "user_id" },
      );

    if (upsertErr) {
      Alert.alert("Could not save color", upsertErr.message);
      setCustomizationSavingColor(null);
      return;
    }

    setAccentColor(nextColor);
    setCustomizationSavingColor(null);
    await refresh(myUserId);
  }

  async function handleSignOut() {
    if (accountFlightRef.current === identity) return;
    const owner = identity;
    const resumePush = myUserId ? suspendPushNotificationRegistration(myUserId) : () => {};
    let signedOut = false;
    accountFlightRef.current = owner;
    setSigningOut(true);
    try {
      if (deletionRef.current?.owner !== owner || !deletionRef.current.cleaned) {
        await checkedSession(owner);
        await setLocationTrackingMode("while_using", myUserId ?? undefined);
        if (!isCurrent(owner)) return;
        if (myUserId) await removePushTokenForUser(myUserId);
        await checkedSession(owner);
      }
      if (!isCurrent(owner)) return;
      const { error: signOutErr } = await supabase.auth.signOut(
        deletionRef.current?.owner === owner ? { scope: "local" } : undefined);
      if (signOutErr) throw signOutErr;
      signedOut = true;
      if (isCurrent(owner)) router.replace("/map");
    } catch {
      if (isCurrent(owner)) Alert.alert("Could not safely sign out", deletionRef.current?.owner === owner
        ? "Your location and notification cleanup is complete. Session sign-out could not finish; reconnect and use Finish signing out to retry without repeating deletion."
        : "Location or notification cleanup could not finish. Check your connection and try again.");
    } finally {
      if (!signedOut && isCurrent(owner) && deletionRef.current?.owner !== owner) resumePush();
      if (accountFlightRef.current === owner) accountFlightRef.current = null;
      if (isCurrent(owner)) setSigningOut(false);
    }
  }

  async function exportAccountData() {
    if (accountFlightRef.current === identity) return;
    const owner = identity;
    accountFlightRef.current = owner;
    setAccountActionLoading(true);
    try {
      const session = await checkedSession(owner);
      const { data, error: exportError } = await supabase.rpc("export_my_account_data")
        .setHeader("Authorization", `Bearer ${session.access_token}`);
      if (!isCurrent(owner)) return;
      if (exportError || !data) throw exportError ?? new Error("No export returned");
      await Share.share({ title: "Cruizr account data export", message: JSON.stringify(data, null, 2) });
    } catch {
      if (isCurrent(owner)) Alert.alert("Could not export data", "Check your connection and try again.");
    } finally {
      if (accountFlightRef.current === owner) accountFlightRef.current = null;
      if (isCurrent(owner)) setAccountActionLoading(false);
    }
  }

  async function runBillingAction(kind: "purchase" | "restore", premiumPackage?: PurchasesPackage) {
    if (!myUserId || !isCurrent(identity) || billingFlightRef.current === identity ||
      (kind === "purchase" && (isPremium || !premiumPackage))) return;
    const owner = identity;
    billingFlightRef.current = owner;
    const userId = myUserId;
    setBillingLoading(true);
    try {
      let databaseHasPremium = false;
      const { snapshot, hadStoreEntitlement } = await completeBillingAction({
        store: () => {
          if (!isCurrent(owner)) throw new Error("Billing session changed");
          return kind === "purchase" ? purchasePremiumPackage(userId, premiumPackage!) : restorePremiumPurchases(userId);
        },
        sdkHasPremium: hasPremiumEntitlement,
        reconcile: () => reconcilePremium(userId),
        refresh: async () => {
          const refreshed = await refreshBillingAccount({
            userId,
            refresh: () => refreshAccount(userId, email),
            authenticatedUserId: async () => {
              const { data, error } = await supabase.auth.getSession();
              return error ? null : data.session?.user.id ?? null;
            },
          });
          databaseHasPremium = refreshed.isPremium === true;
        },
      });
      const { data: current } = await supabase.auth.getSession();
      if (!isCurrent(owner) || current.session?.user.id !== userId) return;
      if (snapshot.isPremium && databaseHasPremium) {
        Alert.alert(kind === "restore" ? "Purchases restored" : "Premium active",
          snapshot.accessScope === "sandbox"
            ? "Your Apple sandbox purchase is verified. Premium test features are available; test content stays separate from normal users."
            : "Your Premium access has been verified.");
      } else if (hadStoreEntitlement || kind === "purchase") {
        Alert.alert("Confirmation pending", "Premium has not been confirmed by the server yet. Try Restore purchases shortly.");
      } else {
        Alert.alert("No eligible purchases", "No active Premium purchase was verified for this account and store environment.");
      }
    } catch (billingError: unknown) {
      const cancelled = typeof billingError === "object" && billingError !== null &&
        "userCancelled" in billingError && billingError.userCancelled === true;
      if (isCurrent(owner) && !cancelled) Alert.alert("Billing could not be confirmed", "Your purchase or restoration has not been verified. Check your connection and try Restore purchases again. Do not purchase again if the store already charged you.");
    } finally {
      if (billingFlightRef.current === owner) billingFlightRef.current = null;
      if (isCurrent(owner)) setBillingLoading(false);
    }
  }

  async function deleteAccount(owner: typeof identity) {
    if (!isCurrent(owner) || accountFlightRef.current === owner) return;
    accountFlightRef.current = owner;
    const resumePush = owner.userId ? suspendPushNotificationRegistration(owner.userId) : () => {};
    setAccountActionLoading(true);
    try {
      if (deletionRef.current?.owner === owner && deletionRef.current.deleted) {
        const { error: signOutError } = await supabase.auth.signOut({ scope: "local" });
        if (signOutError) throw signOutError;
        if (isCurrent(owner)) router.replace("/auth");
        return;
      }
      if (deletionRef.current?.owner !== owner || !deletionRef.current.cleaned) {
        await checkedSession(owner);
        await setLocationTrackingMode("while_using", owner.userId ?? undefined);
        if (!isCurrent(owner)) return;
        if (owner.userId) await removePushTokenForUser(owner.userId);
        if (!isCurrent(owner)) return;
        deletionRef.current = { owner, cleaned: true, deleted: false };
        setDeletionStatus({ owner, deleted: false });
      }
      const session = await checkedSession(owner);
      const { data, error: deleteError } = await supabase.functions.invoke("delete-account", {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!isCurrent(owner)) return;
      if (deleteError) {
        // A lost response may have followed a committed deletion. Only an explicit
        // invalid-user/session result permits reset, never a network failure.
        const verified = await supabase.auth.getUser(session.access_token);
        if (!isCurrent(owner)) return;
        if (verified.error && ["user_not_found", "session_not_found"].includes(verified.error.code ?? "")) {
          const { error: signOutError } = await supabase.auth.signOut({ scope: "local" });
          if (signOutError) throw signOutError;
          if (isCurrent(owner)) router.replace("/auth");
          return;
        }
        throw deleteError;
      }
      if (data?.deleted !== true) {
        if (data?.code === "cleanup_pending") {
          Alert.alert("Deletion in progress", "Your account is locked for deletion while uploaded media is removed. Choose Delete account again to continue cleanup. Your Apple subscription is not cancelled by deletion.");
          return;
        }
        throw new Error("Deletion was not confirmed");
      }
      deletionRef.current = { owner, cleaned: true, deleted: true };
      setDeletionStatus({ owner, deleted: true });
      // The SDK may still make a logout request. Retry it independently if offline.
      const { error: signOutError } = await supabase.auth.signOut({ scope: "local" });
      if (signOutError) throw signOutError;
      if (isCurrent(owner)) router.replace("/auth");
    } catch {
      if (isCurrent(owner)) Alert.alert(deletionRef.current?.owner === owner && deletionRef.current.deleted
        ? "Account deleted; sign-out pending" : "Could not complete deletion",
        deletionRef.current?.owner === owner && deletionRef.current.deleted
          ? "Your account was deleted. Reconnect and choose Finish signing out. You do not need to repeat account or media deletion."
          : "Check your connection and choose Delete account again to retry. If cleanup already started, the account remains locked until deletion completes. Apple subscriptions must be cancelled separately in your store settings.");
    } finally {
      if (isCurrent(owner) && deletionRef.current?.owner !== owner) resumePush();
      if (accountFlightRef.current === owner) accountFlightRef.current = null;
      if (isCurrent(owner)) setAccountActionLoading(false);
    }
  }

  function confirmDeleteAccount() {
    const owner = identity;
    if (accountFlightRef.current === owner) return;
    Alert.alert(
      "Delete account permanently?",
      "This permanently removes your account and uploaded media. Anonymized safety records may be retained. This cannot be undone. Deleting your account does NOT cancel an Apple subscription. Cancel separately in your store settings to stop future charges; cancellation is not required to delete your account.",
      [
        { text: "Cancel", style: "cancel" },
        ...(Platform.OS === "ios" ? [{ text: "Manage subscriptions", onPress: () => {
          void Linking.openURL("https://apps.apple.com/account/subscriptions").catch(() => {
            if (isCurrent(owner)) Alert.alert("Open iPhone Settings", "Manage subscriptions under your Apple Account in Settings.");
          });
        } }] : []),
        {
          text: "Delete account",
          style: "destructive",
          onPress: () => { void deleteAccount(owner); },
        },
      ],
    );
  }

  const profilePreview = [
    displayName.trim() || "No display name",
    username.trim() ? `@${username.trim()}` : "@username",
  ]
    .filter(Boolean)
    .join(" ");
  const premiumText = isPremium ? accessScope === "sandbox" ? "Sandbox Premium active" : "Premium active" : "Premium upgrade required";
  const sectionTitle =
    activeSection === "main"
      ? "Edit Profile"
      : activeSection === "profile"
        ? "Profile"
        : activeSection === "privacy"
          ? "Privacy & Location"
          : activeSection === "subscription"
            ? "Subscription"
            : activeSection === "cars"
              ? "My cars"
              : "Account";

  function renderSectionHeader(subtitle: string) {
    return (
      <View style={s.editScreenHeader}>
        <Pressable
          onPress={goBackFromSettings}
          style={[s.backButton, activeSection === "cars" && { width: 48, height: 48, borderRadius: 24 }]}
          accessibilityRole="button"
          accessibilityLabel={
            activeSection === "main" ? "Back to profile" : "Back to settings"
          }
        >
          <MaterialCommunityIcons name="chevron-left" size={26} color="#fff" />
        </Pressable>
        <View style={s.editHeaderTextWrap}>
          <Text style={s.editScreenTitle}>{sectionTitle}</Text>
          <Text style={s.editScreenSubtitle}>{subtitle}</Text>
        </View>
      </View>
    );
  }

  function renderSectionRow(
    section: Exclude<SettingsSection, "main">,
    icon: ComponentProps<typeof MaterialCommunityIcons>["name"],
    title: string,
    subtitle: string,
  ) {
    return (
      <Pressable
        key={section}
        onPress={() => setActiveSection(section)}
        style={s.settingsRowCard}
        accessibilityRole="button"
        accessibilityLabel={`Open ${title} settings`}
      >
        <View style={s.settingsRowIcon}>
          <MaterialCommunityIcons
            name={icon}
            size={22}
            color={colors.primary}
          />
        </View>
        <View style={s.settingsRowTextWrap}>
          <Text style={s.settingsRowTitle}>{title}</Text>
          <Text style={s.settingsRowSubtitle} numberOfLines={2}>
            {subtitle}
          </Text>
        </View>
        <MaterialCommunityIcons
          name="chevron-right"
          size={24}
          color={colors.silver}
        />
      </Pressable>
    );
  }

  function renderSectionActions() {
    return (
      <>
        {error ? <Text style={s.error}>{error}</Text> : null}
        <View style={s.btnRow}>
          <Pressable
            onPress={() => {
              void saveProfile(true);
            }}
            disabled={saving || (activeSection === "privacy" && (!homePrivacyLoaded || homePrivacyLoading))}
            style={[
              s.primaryBtn,
              s.sectionActionButton,
              saving && { opacity: 0.7 },
            ]}
          >
            {saving ? (
              <ActivityIndicator />
            ) : (
              <Text style={s.primaryBtnText}>Save</Text>
            )}
          </Pressable>
          <Pressable
            onPress={cancelSectionEditing}
            disabled={saving}
            style={[s.secondaryBtn, s.sectionActionButton]}
          >
            <Text style={s.secondaryBtnText}>Cancel</Text>
          </Pressable>
        </View>
      </>
    );
  }

  function renderMainSettings() {
    return (
      <>
        {renderSectionHeader(
          "Choose a section to update your Cruizr profile.",
        )}
        <View style={s.settingsList}>
          {renderSectionRow(
            "profile",
            "account-circle",
            "Profile",
            profilePreview,
          )}
          {renderSectionRow(
            "cars",
            "car-outline",
            "My cars",
            "Add cars, update your build, and choose your primary car.",
          )}
          {renderSectionRow(
            "privacy",
            "shield-lock-outline",
            "Privacy & Location",
            `${locationVis || "none"} visibility${hasLocation ? ` - ${locationText}` : ""}`,
          )}
          {renderSectionRow(
            "subscription",
            "credit-card-outline",
            "Subscription",
            premiumText,
          )}
          {renderSectionRow(
            "account",
            "cog-outline",
            "Account",
            email ?? "Signed in",
          )}
        </View>
      </>
    );
  }

  function renderProfileSection() {
    return (
      <>
        {renderSectionHeader("Update your public identity and photos.")}
        <View style={s.settingsSectionCard}>
          <View style={s.field}>
            <Text style={s.label}>Profile photo</Text>
            <View style={s.settingsPhotoRow}>
              <View
                style={[
                  s.settingsPhotoWrap,
                  { borderColor: appliedAccentColor },
                ]}
              >
                {photoUrl ? (
                  <Image
                    source={{ uri: photoUrl }}
                    style={s.settingsPhotoPreview}
                  />
                ) : (
                  <View style={[s.settingsPhotoPreview, s.avatarFallback]}>
                    <Text style={s.avatarInitials}>{initials || "?"}</Text>
                  </View>
                )}
              </View>
              <Pressable onPress={pickProfileImage} style={s.secondaryBtn}>
                <Text style={s.secondaryBtnText}>Change photo</Text>
              </Pressable>
            </View>
          </View>

          <View style={s.field}>
            <Text style={s.label}>Banner photo</Text>
            {bannerUrl ? (
              <Image source={{ uri: bannerUrl }} style={s.bannerPreview} />
            ) : null}
            <Pressable onPress={pickBannerImage} style={s.secondaryBtn}>
              <Text style={s.secondaryBtnText}>
                {bannerUrl ? "Change banner" : "Choose banner"}
              </Text>
            </Pressable>
          </View>

          <View style={s.field}>
            <Text style={s.label}>Username</Text>
            <TextInput
              value={username}
              onChangeText={setUsername}
              placeholder="username"
              style={s.input}
              placeholderTextColor="#9ca3af"
              autoCapitalize="none"
            />
          </View>

          <View style={s.field}>
            <Text style={s.label}>Display name</Text>
            <TextInput
              value={displayName}
              onChangeText={setDisplayName}
              placeholder="Your name"
              style={s.input}
              placeholderTextColor="#9ca3af"
            />
          </View>

          <View style={s.field}>
            <Text style={s.label}>Bio</Text>
            <TextInput
              value={bio}
              onChangeText={setBio}
              placeholder="Tell people about yourself"
              multiline
              style={[s.input, s.textarea]}
              placeholderTextColor="#9ca3af"
            />
          </View>

          <View style={s.field}>
            <Text style={s.label}>Social handles</Text>
            {isPremium ? (
              <>
                <TextInput
                  value={instagramHandle}
                  onChangeText={setInstagramHandle}
                  placeholder="Instagram handle"
                  style={s.input}
                  autoCapitalize="none"
                  placeholderTextColor="#9ca3af"
                />
                <TextInput
                  value={tiktokHandle}
                  onChangeText={setTiktokHandle}
                  placeholder="TikTok handle"
                  style={[s.input, s.socialInput]}
                  autoCapitalize="none"
                  placeholderTextColor="#9ca3af"
                />
                <TextInput
                  value={twitterHandle}
                  onChangeText={setTwitterHandle}
                  placeholder="Twitter/X handle"
                  style={[s.input, s.socialInput]}
                  autoCapitalize="none"
                  placeholderTextColor="#9ca3af"
                />
                <TextInput
                  value={snapchatHandle}
                  onChangeText={setSnapchatHandle}
                  placeholder="Snapchat handle"
                  style={[s.input, s.socialInput]}
                  autoCapitalize="none"
                  placeholderTextColor="#9ca3af"
                />
              </>
            ) : (
              <Text style={s.placeholderText}>
                Premium required to add social handles. Upgrade to unlock this
                section.
              </Text>
            )}
          </View>

          <View style={s.field}>
            <Text style={s.label}>Profile outline color</Text>
            {isPremium ? (
              <View style={s.accentPickerRow}>
                {ACCENT_COLOR_PRESETS.map((color) => {
                  const selected = accentColor === color;
                  const savingThis = customizationSavingColor === color;
                  return (
                    <Pressable
                      key={color}
                      disabled={savingThis || customizationLoading}
                      onPress={() => {
                        void saveAccentColor(color);
                      }}
                      style={[
                        s.accentSwatch,
                        { backgroundColor: color },
                        selected && s.accentSwatchSelected,
                        (savingThis || customizationLoading) && {
                          opacity: 0.7,
                        },
                      ]}
                    >
                      {selected ? (
                        <MaterialCommunityIcons
                          name="check"
                          size={15}
                          color="#fff"
                        />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            ) : (
              <Text style={s.placeholderText}>
                Premium unlocks custom profile outline colors.
              </Text>
            )}
          </View>
        </View>
        {renderSectionActions()}
      </>
    );
  }

  function renderPrivacySection() {
    return (
      <>
        {renderSectionHeader("Control visibility for profile and map details.")}
        <View style={s.settingsSectionCard}>
          <View style={s.infoRow}>
            <Text style={s.label}>Profile visibility</Text>
            <Text style={s.placeholderText}>
              Your Cruizr profile is visible through current app profile rules.
            </Text>
          </View>
          <View style={s.infoRow}>
            <Text style={s.label}>Social handles visibility</Text>
            <Text style={s.placeholderText}>
              Handles appear while the matching Premium access is active. Leave a handle blank to hide it.
            </Text>
          </View>
          <View style={s.field}>
            <Text style={s.label}>Location visibility</Text>
            <View style={s.locationRow}>
              {["everyone", "friends", "none"].map((val) => {
                const selected = locationVis === val;
                return (
                  <Pressable
                    key={val}
                    disabled={saving}
                    onPress={() => setLocationVis(val)}
                    style={[
                      s.locationOption,
                      selected && s.locationOptionSelected,
                    ]}
                  >
                    <Text
                      style={[
                        s.locationOptionText,
                        selected && s.locationOptionTextSelected,
                      ]}
                    >
                      {val === "none" ? "nobody" : val}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          <View style={s.field}>
            <Text style={s.label}>Home privacy zone</Text>
            <Text style={[s.placeholderText, s.settingsHelperText]}>
              Hide your live location from non-friends around home. Friends can still see you normally.
            </Text>
            {!homePrivacyLoaded ? (
              <View>
                {homePrivacyLoading ? <ActivityIndicator /> : null}
                <Text style={s.homePrivacyError}>{homePrivacyError ?? "Loading saved privacy settings..."}</Text>
                {!homePrivacyLoading ? <Pressable style={s.secondaryBtn} onPress={() => setPrivacyRetry((value) => value + 1)}>
                  <Text style={s.secondaryBtnText}>Retry privacy settings</Text>
                </Pressable> : null}
              </View>
            ) : null}
            <Pressable
              testID="home-privacy-toggle"
              accessibilityLabel="Home privacy zone"
              accessibilityRole="switch"
              accessibilityState={{ checked: homePrivacyEnabled, disabled: !homePrivacyLoaded || saving }}
              disabled={!homePrivacyLoaded || saving}
              onPress={() => {
                if (!homePrivacyLoaded || saving) return;
                setHomePrivacyEnabled((enabled) => !enabled);
                setHomePrivacyDirty(true);
                setHomePrivacyError(null);
              }}
              style={[s.homePrivacyToggle, homePrivacyEnabled && s.homePrivacyToggleSelected]}
            >
              <Text style={[s.homePrivacyToggleText, homePrivacyEnabled && s.homePrivacyToggleTextSelected]}>
                {!homePrivacyLoaded ? "Unavailable" : homePrivacyEnabled ? "Enabled" : "Disabled"}
              </Text>
            </Pressable>
            {homePrivacyEnabled ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void setHomePrivacyPin()}
                  disabled={homePrivacyLoading || saving || !homePrivacyLoaded}
                  style={s.homePrivacyPinButton}
                >
                  {homePrivacyLoading ? <ActivityIndicator color="#fff" /> : <MaterialCommunityIcons name="crosshairs-gps" size={18} color="#fff" />}
                  <Text style={s.homePrivacyPinButtonText}>
                    {homePrivacyLat === null ? "Set pin at my current location" : "Update home pin"}
                  </Text>
                </Pressable>
                {homePrivacyLat !== null && homePrivacyLng !== null ? (
                  <Text style={s.homePrivacyStatus}>Home pin saved. Your exact pin is never shared.</Text>
                ) : null}
                <Text style={[s.label, s.homePrivacyRadiusLabel]}>Privacy radius</Text>
                <HomePrivacyRadiusSlider
                  value={homePrivacyRadiusMiles}
                  min={HOME_PRIVACY_MIN_MILES}
                  max={HOME_PRIVACY_MAX_MILES}
                  step={HOME_PRIVACY_STEP_MILES}
                  onChange={(radius) => {
                    if (!homePrivacyLoaded || saving) return;
                    setHomePrivacyRadiusMiles(radius);
                    setHomePrivacyDirty(true);
                  }}
                />
                <Text style={s.homePrivacyRadiusValue}>
                  {homePrivacyRadiusMiles.toFixed(2)} mi ({(homePrivacyRadiusMiles * 1.60934).toFixed(2)} km)
                </Text>
                {homePrivacyError ? <Text style={s.homePrivacyError}>{homePrivacyError}</Text> : null}
              </>
            ) : null}
          </View>
          <View style={s.field}>
            <Text style={s.label}>Location tracking</Text>
            <View style={s.locationRow}>
              {(["while_using", "always"] as const).map((mode) => {
                const selected = locationTrackingMode === mode;
                return (
                  <Pressable
                    key={mode}
                    testID={`location-tracking-${mode}`}
                    accessibilityLabel={mode === "while_using" ? "Location tracking while using" : "Location tracking always"}
                    onPress={() => void chooseLocationTrackingMode(mode)}
                    disabled={locationTrackingRequesting || saving}
                    style={[
                      s.locationOption,
                      selected && s.locationOptionSelected,
                    ]}
                  >
                    <Text
                      style={[
                        s.locationOptionText,
                        selected && s.locationOptionTextSelected,
                      ]}
                    >
                      {mode === "while_using" ? "while using" : "always"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={[s.placeholderText, s.settingsHelperText]}>
              Tracking changes apply when you tap Save. Always tracking can share fresh location while Cruizr is closed according to your visibility settings. iOS may show a location indicator. It ends when you sign out or start a new session.
            </Text>
            {locationTrackingError ? (
              <View style={s.locationPermissionCallout}>
                <MaterialCommunityIcons name="map-marker-alert-outline" size={20} color={colors.primary} />
                <View style={s.locationPermissionCopy}>
                  <Text style={s.locationPermissionText}>{locationTrackingError}</Text>
                  {Platform.OS === "ios" ? (
                    <Pressable
                      onPress={openLocationSettings}
                      style={s.locationPermissionButton}
                      accessibilityRole="button"
                      accessibilityLabel="Open iPhone Settings for location"
                    >
                      <Text style={s.locationPermissionButtonText}>Open iPhone Settings</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ) : null}
          </View>
          <Text style={s.placeholderText}>
            {hasLocation
              ? `Current profile location: ${locationText}`
              : "No city or state is saved yet."}
          </Text>
          <Text style={[s.placeholderText, s.settingsHelperText]}>
            Your saved location is managed by Cruizr location services; this
            setting controls who can see it on the map and profile.
          </Text>
        </View>
        {renderSectionActions()}
      </>
    );
  }

  function renderSubscriptionSection() {
    return (
      <>
        {renderSectionHeader("Make more of every drive with Cruizr Premium.")}
        <View style={s.subscriptionHero}>
          <View style={s.subscriptionHeroIcon}>
            <MaterialCommunityIcons name="lightning-bolt" size={28} color="#fff" />
          </View>
          <View style={s.subscriptionHeroCopy}>
            <Text style={s.subscriptionEyebrow}>CRUIZR PREMIUM</Text>
            <Text style={s.subscriptionHeroTitle}>
              More meets. More style. More ways to show up.
            </Text>
            <Text style={s.subscriptionHeroSubtitle}>
              Unlock the tools that make your car community feel like yours.
            </Text>
          </View>
        </View>
        <View style={s.settingsSectionCard}>
          <View style={s.subscriptionStatusCard}>
            <View style={s.subscriptionStatusIcon}>
              <MaterialCommunityIcons
                name={isPremium ? "check-bold" : "crown-outline"}
                size={20}
                color={isPremium ? "#22c55e" : colors.primary}
              />
            </View>
            <View style={s.subscriptionStatusCopy}>
              <Text style={s.subscriptionStatusLabel}>YOUR MEMBERSHIP</Text>
              <Text style={isPremium ? s.subscriptionStatus : s.subscriptionFreeStatus}>
                {isPremium ? accessScope === "sandbox" ? "Sandbox Premium active" : "Premium active" : "Free plan"}
              </Text>
              <Text style={s.placeholderText}>
                {isPremium && accessScope === "sandbox" ? "Verified test access" : membershipPlan === "premium" && !isPremium ? "Confirmation required or expired" : membershipStatus}
              </Text>
            </View>
          </View>
          {isPremium && accessScope === "sandbox" ? (
            <View style={s.infoRow}>
              <Text style={s.placeholderText}>Apple sandbox purchase verified. Access renews while the purchase remains valid. Test meets, garage additions and styling stay separate from production content. Test meets do not send notifications.</Text>
            </View>
          ) : null}
          <View style={s.subscriptionBenefitsHeader}>
            <Text style={s.subscriptionBenefitsTitle}>Premium unlocks</Text>
            <Text style={s.subscriptionBenefitsSubtitle}>Everything you need to build your scene.</Text>
          </View>
          <View style={s.subscriptionFeatureGrid}>
            {PREMIUM_FEATURES.map((feature, index) => (
              <View key={feature.key} style={s.subscriptionFeatureCard}>
                <View style={s.subscriptionFeatureIcon}>
                  <MaterialCommunityIcons name={PREMIUM_FEATURE_ICONS[index]} size={18} color={colors.primary} />
                </View>
                <Text style={s.subscriptionFeatureTitle}>{feature.title}</Text>
                <Text style={s.subscriptionFeatureDescription}>{feature.description}</Text>
              </View>
            ))}
          </View>
          {!isPremium ? (
            <View style={s.subscriptionActions}>
              {offeringLoading ? <ActivityIndicator color={colors.silver} /> : null}
              {offeringError ? (
                <View style={s.subscriptionActions}>
                  <Text style={s.placeholderText}>{offeringError}</Text>
                  <Pressable style={[s.secondaryBtn, s.subscriptionButton, s.subscriptionSecondaryButton]} disabled={billingLoading || offeringLoading}
                    onPress={() => setOfferingReload((value) => value + 1)}>
                    <Text style={[s.secondaryBtnText, s.subscriptionButtonText]}>Retry subscription options</Text>
                  </Pressable>
                </View>
              ) : null}
              {premiumPackages.map((premiumPackage) => {
                const productId = premiumProductId(premiumPackage.product.identifier)!;
                const product = PREMIUM_PRODUCTS[productId];
                return [
                    productId === "yearly" ? (
                      <View key={`${premiumPackage.identifier}-best-value`} style={s.subscriptionBestValueRow}>
                        <MaterialCommunityIcons name="star-four-points" size={14} color={colors.primary} />
                        <Text style={s.subscriptionBestValueText}>BEST VALUE FOR DRIVERS</Text>
                      </View>
                    ) : null,
                    <Pressable
                      key={premiumPackage.identifier}
                      onPress={() => void runBillingAction("purchase", premiumPackage)}
                      disabled={billingLoading}
                      style={[s.primaryBtn, s.subscriptionButton, s.subscriptionPurchaseButton, billingLoading && { opacity: 0.7 }]}
                    >
                      {billingLoading ? (
                        <ActivityIndicator color={colors.offwhite} />
                      ) : (
                        <Text style={[s.primaryBtnText, s.subscriptionButtonText]}>
                          {product.title} - {premiumPackage.product.priceString}{"\n"}{product.detail}
                        </Text>
                      )}
                    </Pressable>,
                ];
              })}
            </View>
          ) : null}
          {/* Keep the lower-cost account controls visually secondary to the offer. */}
          <View style={[s.subscriptionActions, s.subscriptionManagement]}>
            <Pressable
              onPress={() => void runBillingAction("restore")}
              disabled={billingLoading}
              style={[s.secondaryBtn, s.subscriptionButton, s.subscriptionSecondaryButton]}
            >
              <Text style={[s.secondaryBtnText, s.subscriptionButtonText]}>Restore purchases</Text>
            </Pressable>
            {Platform.OS === "ios" ? (
              <Pressable style={[s.secondaryBtn, s.subscriptionButton, s.subscriptionSecondaryButton]} onPress={() => {
                void Linking.openURL("https://apps.apple.com/account/subscriptions").catch(() =>
                  Alert.alert("Could not open subscriptions", "Manage your subscriptions in iPhone Settings."));
              }}>
                <Text style={[s.secondaryBtnText, s.subscriptionButtonText]}>Manage Apple subscriptions</Text>
              </Pressable>
            ) : null}
            <Text style={s.subscriptionFinePrint}>Subscriptions renew automatically unless cancelled in your store settings. Lifetime is a one-time purchase and does not cancel an existing subscription.</Text>
            <View style={s.subscriptionLegalRow}>
              <Pressable style={s.subscriptionLegalPressable} onPress={() => router.push({ pathname: "/legal", params: { document: "terms", returnTo: "/edit-profile" } })}>
                <Text style={s.subscriptionLegalText}>Terms of service</Text>
              </Pressable>
              <Text style={s.subscriptionLegalDot}>•</Text>
              <Pressable style={s.subscriptionLegalPressable} onPress={() => router.push({ pathname: "/legal", params: { document: "privacy", returnTo: "/edit-profile" } })}>
                <Text style={s.subscriptionLegalText}>Privacy policy</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </>
    );
  }

  function renderAccountSection() {
    const deletionStarted = deletionStatus?.owner === identity;
    const renderAccountAction = (
      icon: ComponentProps<typeof MaterialCommunityIcons>["name"],
      title: string,
      subtitle: string,
      onPress: () => void,
      danger = false,
    ) => (
      <Pressable
        onPress={onPress}
        disabled={accountActionLoading}
        style={({ pressed }) => [
          s.accountActionRow,
          danger && s.accountActionRowDanger,
          pressed && s.accountActionRowPressed,
          accountActionLoading && { opacity: 0.6 },
        ]}
      >
        <View style={[s.accountActionIcon, danger && s.accountActionIconDanger]}>
          <MaterialCommunityIcons name={icon} size={20} color={danger ? colors.primary : colors.offwhite} />
        </View>
        <View style={s.accountActionCopy}>
          <Text style={[s.accountActionTitle, danger && s.accountActionTitleDanger]}>{title}</Text>
          <Text style={s.accountActionSubtitle}>{subtitle}</Text>
        </View>
        <MaterialCommunityIcons name="chevron-right" size={22} color={colors.silver} />
      </Pressable>
    );

    return (
      <>
        {renderSectionHeader("Manage your signed-in account and data.")}
        <View style={s.accountIdentityCard}>
          <View style={s.accountIdentityIcon}>
            <MaterialCommunityIcons name="account-circle-outline" size={28} color={colors.primary} />
          </View>
          <View style={s.accountIdentityCopy}>
            <Text style={s.accountIdentityTitle}>Signed in as</Text>
            <Text style={s.accountIdentityEmail}>{email ?? "No email available"}</Text>
          </View>
        </View>
        <View style={s.accountActionsCard}>
          {renderAccountAction(
            "shield-lock-outline",
            "Privacy policy",
            "How Cruizr handles your information.",
            () => router.push({ pathname: "/legal", params: { document: "privacy", returnTo: "/edit-profile" } }),
          )}
          {renderAccountAction(
            "file-document-outline",
            "Terms of service",
            "The rules for using Cruizr.",
            () => router.push({ pathname: "/legal", params: { document: "terms", returnTo: "/edit-profile" } }),
          )}
          {renderAccountAction(
            "help-circle-outline",
            "Contact support",
            support.supportUrl ? "Get help or make a privacy request." : "Support contact must be configured before release.",
            () => {
              if (!support.supportUrl) {
                Alert.alert("Support is not configured", "A real Cruizr support contact must be configured before public release.");
                return;
              }
              void Linking.openURL(support.supportUrl).catch(() => Alert.alert("Could not open support", "Please try again later."));
            },
          )}
          {renderAccountAction(
            "download-outline",
            "Export my data",
            "Share a copy of the data tied to your account.",
            () => void exportAccountData(),
          )}
        </View>
        <View style={s.signOutWrap}>
          {deletionStarted ? <Text style={s.placeholderText}>
            {deletionStatus.deleted ? "Your account is deleted. Finish signing out to clear this session."
              : "Deletion cleanup has started. Continue deletion to finish removing your account, or finish signing out of this session."}
          </Text> : null}
          {renderAccountAction(
            "delete-outline",
            "Delete account",
            "Permanently remove your account and its data.",
            confirmDeleteAccount,
            true,
          )}
          {renderAccountAction(
            "logout",
            signingOut ? "Signing out" : deletionStarted ? "Finish signing out" : "Sign out",
            "End this session on this device.",
            () => void handleSignOut(),
          )}
        </View>
      </>
    );
  }

  function renderActiveSection() {
    if (activeSection === "cars") return (
      <>
        {renderSectionHeader("Manage the cars in your garage.")}
        <CarManager key={myUserId ?? "signed-out"} userId={myUserId} isPremium={isPremium}
          accessScope={isPremium ? accessScope : "none"} onUpgrade={() => setActiveSection("subscription")} />
      </>
    );
    if (activeSection === "profile") return renderProfileSection();
    if (activeSection === "privacy") return renderPrivacySection();
    if (activeSection === "subscription") return renderSubscriptionSection();
    if (activeSection === "account") return renderAccountSection();
    return renderMainSettings();
  }

  if (loading) {
    return (
      <View style={s.center}>
        <ActivityIndicator />
        <Text style={s.placeholderText}>Loading settings...</Text>
      </View>
    );
  }

  if (!profile || profile.id !== myUserId) {
    return (
      <View style={s.center}>
        <Text style={s.placeholderText}>Profile not found.</Text>
        {error ? <Text style={s.error}>{error}</Text> : null}
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={s.screen}
    >
      <ScrollView
        style={s.scroll}
        contentContainerStyle={s.settingsContainer}
        showsVerticalScrollIndicator={false}
        overScrollMode="never"
        bounces={false}
      >
        {renderActiveSection()}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
