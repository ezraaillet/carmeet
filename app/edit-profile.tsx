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
import { removePushTokenForUser } from "@/features/notifications/pushNotifications";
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

type ProfileRow = {
  id: string;
  username: string | null;
  display_name: string | null;
  photo_url: string | null;
  location_visibility: string | null;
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
    profilesById,
    refresh,
    loading: mapDataLoading,
  } = useMapData();
  const { account, isPremium: accountIsPremium, accessScope, refreshAccount } = useUserAccount();

  const [activeSection, setActiveSection] = useState<SettingsSection>(() =>
    params.section === "subscription" || params.section === "cars" ? params.section : "main",
  );
  const [profile, setProfile] = useState<ProfileRow | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [bannerUrl, setBannerUrl] = useState<string | null>(null);
  const [locationVis, setLocationVis] = useState("everyone");
  const [homePrivacyEnabled, setHomePrivacyEnabled] = useState(false);
  const [homePrivacyLat, setHomePrivacyLat] = useState<number | null>(null);
  const [homePrivacyLng, setHomePrivacyLng] = useState<number | null>(null);
  const [homePrivacyRadiusMiles, setHomePrivacyRadiusMiles] = useState(HOME_PRIVACY_MIN_MILES);
  const [homePrivacyLoading, setHomePrivacyLoading] = useState(false);
  const [homePrivacyError, setHomePrivacyError] = useState<string | null>(null);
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
  const [premiumPackages, setPremiumPackages] = useState<PurchasesPackage[]>([]);
  const [offeringLoading, setOfferingLoading] = useState(false);
  const [offeringError, setOfferingError] = useState<string | null>(null);
  const [offeringReload, setOfferingReload] = useState(0);
  const [billingLoading, setBillingLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      return () => {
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
    setLocationVis(row?.location_visibility ?? "everyone");
    const hasHomePrivacy = Number.isFinite(row?.home_privacy_lat) && Number.isFinite(row?.home_privacy_lng) &&
      Number.isFinite(row?.home_privacy_radius_m);
    setHomePrivacyEnabled(hasHomePrivacy);
    setHomePrivacyLat(hasHomePrivacy ? row?.home_privacy_lat ?? null : null);
    setHomePrivacyLng(hasHomePrivacy ? row?.home_privacy_lng ?? null : null);
    setHomePrivacyRadiusMiles(hasHomePrivacy
      ? Math.min(HOME_PRIVACY_MAX_MILES, Math.max(HOME_PRIVACY_MIN_MILES, (row?.home_privacy_radius_m ?? 0) / 1609.344))
      : HOME_PRIVACY_MIN_MILES);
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
    void getLocationTrackingMode().then(setLocationTrackingModeState);
  }, []);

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
  }, [hydrateProfile, myUserId, cachedSelfProfile]);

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
    if (profile) hydrateProfile(profile);
    void getLocationTrackingMode().then(setLocationTrackingModeState);
    setLocationTrackingError(null);
    setActiveSection("main");
  }

  async function chooseLocationTrackingMode(mode: LocationTrackingMode) {
    setLocationTrackingModeState(mode);
    setLocationTrackingError(null);
    if (mode !== "always") return;

    setLocationTrackingRequesting(true);
    const result = await setLocationTrackingMode("always");
    setLocationTrackingRequesting(false);
    setLocationTrackingModeState(result.mode);
    if (result.denied) {
      setLocationTrackingError(
        "iPhone did not grant Always access. Tap Open iPhone Settings, choose Location, set Cruizr to Always, then return here and save again.",
      );
    }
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
    setHomePrivacyLoading(true);
    setHomePrivacyError(null);
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (permission.status !== "granted") {
        setHomePrivacyError("Location permission is needed to set your home pin.");
        return;
      }
      const position = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      });
      setHomePrivacyLat(position.coords.latitude);
      setHomePrivacyLng(position.coords.longitude);
      setHomePrivacyEnabled(true);
    } catch {
      setHomePrivacyError("Could not get your current location. Please try again.");
    } finally {
      setHomePrivacyLoading(false);
    }
  }

  async function saveProfile(returnToMain = false) {
    if (!myUserId) return;

    setSaving(true);
    setError(null);

    if (activeSection === "privacy") {
      const trackingResult = await setLocationTrackingMode(
        locationTrackingMode,
      );
      setLocationTrackingModeState(trackingResult.mode);
      if (trackingResult.denied) {
        setLocationTrackingError(
          "iPhone did not grant Always access. Open iPhone Settings, choose Location, set Cruizr to Always, then return here and save again.",
        );
        setSaving(false);
        return;
      }
      setLocationTrackingError(null);
      if (homePrivacyEnabled && (homePrivacyLat === null || homePrivacyLng === null)) {
        setError("Set a home pin before saving the home privacy zone.");
        setSaving(false);
        return;
      }
    }

    const payload = {
      username: username.trim() || null,
      display_name: displayName.trim() || null,
      photo_url: photoUrl || null,
      banner_url: bannerUrl || null,
      location_visibility: locationVis || null,
      bio: bio.trim() || null,
      instagram_handle: instagramHandle.trim() || null,
      tiktok_handle: tiktokHandle.trim() || null,
      twitter_handle: twitterHandle.trim() || null,
      snapchat_handle: snapchatHandle.trim() || null,
      onboarded: true,
    };

    const { data, error: upErr } = await supabase
      .from("profiles")
      .update(payload)
      .eq("id", myUserId)
      .select("*")
      .single<ProfileRow>();

    if (upErr) {
      setError(upErr.message);
      setSaving(false);
      return;
    }

    const privacyResult = homePrivacyEnabled
      ? await supabase.from("user_home_privacy").upsert({
          user_id: myUserId,
          lat: homePrivacyLat,
          lng: homePrivacyLng,
          radius_m: homePrivacyRadiusMiles * 1609.344,
        }, { onConflict: "user_id" })
      : await supabase.from("user_home_privacy").delete().eq("user_id", myUserId);
    if (privacyResult.error) {
      setError(privacyResult.error.message);
      setSaving(false);
      return;
    }

    hydrateProfile(data);
    await refresh(myUserId);
    setSaving(false);
    if (returnToMain) {
      setActiveSection("main");
    } else {
      router.back();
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
    setSigningOut(true);
    if (myUserId) await removePushTokenForUser(myUserId);
    await setLocationTrackingMode("while_using");
    const { error: signOutErr } = await supabase.auth.signOut();
    setSigningOut(false);

    if (signOutErr) {
      Alert.alert("Could not sign out", signOutErr.message);
      return;
    }

    router.replace("/map");
  }

  async function exportAccountData() {
    setAccountActionLoading(true);
    const { data, error: exportError } = await supabase.rpc("export_my_account_data");
    setAccountActionLoading(false);
    if (exportError || !data) {
      Alert.alert("Could not export data", exportError?.message ?? "Try again.");
      return;
    }
    await Share.share({
      title: "Cruizr account data export",
      message: JSON.stringify(data, null, 2),
    });
  }

  async function runBillingAction(kind: "purchase" | "restore", premiumPackage?: PurchasesPackage) {
    if (!myUserId || billingLoading || (kind === "purchase" && (isPremium || !premiumPackage))) return;
    const userId = myUserId;
    setBillingLoading(true);
    try {
      let databaseHasPremium = false;
      const { snapshot, hadStoreEntitlement } = await completeBillingAction({
        store: () => kind === "purchase"
          ? purchasePremiumPackage(userId, premiumPackage!) : restorePremiumPurchases(userId),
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
      if (current.session?.user.id !== userId) return;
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
      if (!cancelled) Alert.alert("Billing could not be confirmed", "Your purchase or restoration has not been verified. Check your connection and try Restore purchases again. Do not purchase again if the store already charged you.");
    } finally {
      setBillingLoading(false);
    }
  }

  function confirmDeleteAccount() {
    Alert.alert(
      "Delete account permanently?",
      "This removes your profile, cars, meets, friendships, reports, and account data. This cannot be undone.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete account",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setAccountActionLoading(true);
              const { error: deleteError } = await supabase.rpc("delete_my_account");
              if (deleteError) {
                setAccountActionLoading(false);
                Alert.alert("Could not delete account", deleteError.message);
                return;
              }
              await supabase.auth.signOut();
              setAccountActionLoading(false);
              router.replace("/auth");
            })();
          },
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
            disabled={saving}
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
            `${locationVis || "everyone"} visibility${hasLocation ? ` - ${locationText}` : ""}`,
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
              Handles appear on your profile and map card when saved. Leave a
              handle blank to hide it.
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
            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: homePrivacyEnabled }}
              onPress={() => {
                setHomePrivacyEnabled((enabled) => !enabled);
                setHomePrivacyError(null);
              }}
              style={[s.homePrivacyToggle, homePrivacyEnabled && s.homePrivacyToggleSelected]}
            >
              <Text style={[s.homePrivacyToggleText, homePrivacyEnabled && s.homePrivacyToggleTextSelected]}>
                {homePrivacyEnabled ? "Enabled" : "Disabled"}
              </Text>
            </Pressable>
            {homePrivacyEnabled ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void setHomePrivacyPin()}
                  disabled={homePrivacyLoading}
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
                  onChange={setHomePrivacyRadiusMiles}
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
                    onPress={() => void chooseLocationTrackingMode(mode)}
                    disabled={locationTrackingRequesting}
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
              Always tracking lets friends see your fresh location while Cruizr
              is closed. iOS may show a location indicator and you can change
              this anytime in iPhone Settings.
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
            "download-outline",
            "Export my data",
            "Share a copy of the data tied to your account.",
            () => void exportAccountData(),
          )}
        </View>
        <View style={s.signOutWrap}>
          {renderAccountAction(
            "delete-outline",
            "Delete account",
            "Permanently remove your account and its data.",
            confirmDeleteAccount,
            true,
          )}
          {renderAccountAction(
            "logout",
            signingOut ? "Signing out" : "Sign out",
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
