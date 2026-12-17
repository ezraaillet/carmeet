import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import * as Linking from "expo-linking";
import { MaterialCommunityIcons } from "@expo/vector-icons";

import s from "@/styles/profilestyles";
import { supabase } from "../database/supabase";
import { useMapData } from "@/components/MapDataProvider";
import { useUserAccount } from "@/components/UserAccountProvider";
import { router, useLocalSearchParams } from "expo-router";
import { useFocusEffect, useIsFocused } from "@react-navigation/native";
import {
  ensureMinimalProfileExists,
  hasMapProfileData,
} from "@/utils/profileReadiness";

type ProfileRow = {
  id: string;
  username: string | null;
  display_name: string | null;
  photo_url: string | null;
  location_visibility: string | null;
  bio?: string | null;
  city?: string | null;
  state?: string | null;
  instagram_handle?: string | null;
  tiktok_handle?: string | null;
  twitter_handle?: string | null;
  snapchat_handle?: string | null;
  banner_url?: string | null;
};

type ProfileTab = "cars" | "meets";

type CarRow = {
  id: string;
  user_id: string;
  make: string | null;
  model: string | null;
  year: number | null;
  trim: string | null;
  color: string | null;
  description: string | null;
  photo_url: string | null;
  is_primary: boolean | null;
  is_sandbox?: boolean;
};

type GoingMeet = {
  meet_id: string;
  meets: {
    title: string | null;
    description: string | null;
    location_name: string | null;
    start_time: string | null;
  } | null;
};

type OwnedLoad<T> = {
  owner: string;
  data: T;
  loading: boolean;
  error: string | null;
};

const DEFAULT_ACCENT_COLOR = "#ef4444";
export default function ProfileScreen() {
  const params = useLocalSearchParams<{ onboarding?: string }>();
  const { account, isPremium: accountIsPremium } = useUserAccount();
  const { myUserId, myEmail, authHydrated, sessionEpoch, profilesById } = useMapData();
  const isFocused = useIsFocused();
  const cachedSelfProfile = myUserId ? profilesById?.[myUserId] as ProfileRow | undefined : undefined;
  const owner = JSON.stringify([authHydrated, myUserId, sessionEpoch]);
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const emailRef = useRef(myEmail);
  emailRef.current = myEmail;

  const [profileLoad, setProfileLoad] = useState<OwnedLoad<ProfileRow | null>>({
    owner, data: null, loading: true, error: null,
  });
  const [activeTab, setActiveTab] = useState<ProfileTab>("cars");
  const [carsLoad, setCarsLoad] = useState<OwnedLoad<CarRow[]>>({
    owner, data: [], loading: true, error: null,
  });
  const [meetsLoad, setMeetsLoad] = useState<OwnedLoad<GoingMeet[]>>({
    owner, data: [], loading: true, error: null,
  });
  const [customization, setCustomization] = useState({ owner, accentColor: DEFAULT_ACCENT_COLOR });

  // Owner tags also hide old data during the render before effect cleanup runs.
  const profile = authHydrated && profileLoad.owner === owner && profileLoad.data?.id === myUserId
    ? profileLoad.data : null;
  const cars = carsLoad.owner === owner ? carsLoad.data : [];
  const carsLoading = carsLoad.owner !== owner || carsLoad.loading;
  const carsError = carsLoad.owner === owner ? carsLoad.error : null;
  const goingMeets = meetsLoad.owner === owner ? meetsLoad.data : [];
  const meetsLoading = meetsLoad.owner !== owner || meetsLoad.loading;
  const meetsError = meetsLoad.owner === owner ? meetsLoad.error : null;
  const error = profileLoad.owner === owner ? profileLoad.error : null;
  const loading = !profile && (profileLoad.owner !== owner || profileLoad.loading);

  useEffect(() => {
    if (!authHydrated || !myUserId) return;
    let cancelled = false;
    const isCurrent = () => !cancelled && ownerRef.current === owner;
    function hydrateProfile(row: ProfileRow) {
      if (isCurrent() && row.id === myUserId) {
        setProfileLoad({ owner, data: row, loading: false, error: null });
      }
    }

    if (cachedSelfProfile?.id === myUserId) {
      hydrateProfile(cachedSelfProfile);
    } else {
      setProfileLoad({ owner, data: null, loading: true, error: null });
      void (async () => {
        try {
          const row = await ensureMinimalProfileExists(myUserId, emailRef.current);
          hydrateProfile(row as ProfileRow);
        } catch (e: any) {
          if (isCurrent()) {
            setProfileLoad({ owner, data: null, loading: false, error: e?.message ?? "Failed to load profile." });
          }
        }
      })();
    }
    return () => { cancelled = true; };
  }, [authHydrated, myUserId, owner, cachedSelfProfile]);

  useEffect(() => {
    if (!isFocused || !authHydrated) return;
    if (!myUserId) {
      router.replace("/auth?redirectTo=/profile");
    } else if (profile?.id === myUserId &&
      (params.onboarding === "1" || !hasMapProfileData(profile))) {
      router.push("/edit-profile");
    }
  }, [isFocused, authHydrated, myUserId, params.onboarding, profile]);

  useFocusEffect(
    useCallback(() => {
      if (!authHydrated || !myUserId || activeTab !== "cars") return;
      let active = true;
      const isCurrent = () => active && ownerRef.current === owner;
      setCarsLoad((previous) => ({
        owner, data: previous.owner === owner ? previous.data : [], loading: true, error: null,
      }));
      void (async () => {
        try {
          const { data, error: loadError } = await supabase
            .from("cars")
            .select("id, user_id, make, model, year, trim, color, description, photo_url, is_primary, is_sandbox")
            .eq("user_id", myUserId)
            .order("is_primary", { ascending: false })
            .order("year", { ascending: false, nullsFirst: false });
          if (loadError) throw loadError;
          if (isCurrent()) setCarsLoad({ owner, data: (data ?? []) as CarRow[], loading: false, error: null });
        } catch (e: any) {
          if (isCurrent()) setCarsLoad({ owner, data: [], loading: false, error: e?.message ?? "Failed to load cars." });
        }
      })();
      return () => { active = false; };
    }, [authHydrated, myUserId, owner, activeTab])
  );

  useFocusEffect(
    useCallback(() => {
      if (!authHydrated || !myUserId || activeTab !== "meets") return;
      let active = true;
      const isCurrent = () => active && ownerRef.current === owner;
      setMeetsLoad((previous) => ({
        owner, data: previous.owner === owner ? previous.data : [], loading: true, error: null,
      }));
      void (async () => {
        try {
          const { data, error: loadError } = await supabase
            .from("meet_attendees")
            .select("meet_id, meets:meets!meet_attendees_meet_id_fkey(id, title, description, location_name, start_time, status)")
            .eq("user_id", myUserId)
            .eq("status", "going")
            .order("start_time", { ascending: true, foreignTable: "meets" });
          if (loadError) throw loadError;
          if (isCurrent()) setMeetsLoad({ owner, data: (data ?? []) as unknown as GoingMeet[], loading: false, error: null });
        } catch (e: any) {
          if (isCurrent()) setMeetsLoad({ owner, data: [], loading: false, error: e?.message ?? "Failed to load meets." });
        }
      })();
      return () => { active = false; };
    }, [authHydrated, myUserId, owner, activeTab])
  );

  useFocusEffect(
    useCallback(() => {
      if (!authHydrated || !myUserId) return;
      let active = true;
      void (async () => {
        try {
          const { data, error: loadError } = await supabase
            .from("profile_customizations")
            .select("user_id, accent_color")
            .eq("user_id", myUserId)
            .maybeSingle();
          if (loadError) throw loadError;
          if (active && ownerRef.current === owner) {
            setCustomization({ owner, accentColor: data?.accent_color || DEFAULT_ACCENT_COLOR });
          }
        } catch {
          if (active && ownerRef.current === owner) {
            setCustomization({ owner, accentColor: DEFAULT_ACCENT_COLOR });
          }
        }
      })();
      return () => { active = false; };
    }, [authHydrated, myUserId, owner])
  );

  const username = profile?.username ?? "";
  const displayName = profile?.display_name ?? "";
  const photoUrl = profile?.photo_url;
  const bio = profile?.bio ?? "";
  const bannerUrl = profile?.banner_url;
  const hasLocation = Boolean(profile?.city || profile?.state);
  const locationText = [profile?.city, profile?.state].filter(Boolean).join(", ");
  const initials = (displayName || username || myEmail || "")
    .split(" ").map((part) => part[0]).join("").slice(0, 2).toUpperCase();
  const isPremium = account?.userId === myUserId && accountIsPremium;
  const appliedAccentColor = isPremium && customization.owner === owner
    ? customization.accentColor : DEFAULT_ACCENT_COLOR;

  function renderTabButton(label: string, tab: ProfileTab) {
    const selected = activeTab === tab;
    return (
      <Pressable
        key={tab}
        onPress={() => setActiveTab(tab)}
        style={[s.tabButton, selected && s.tabButtonActive]}
      >
        <Text style={[s.tabButtonText, selected && s.tabButtonTextActive]}>
          {label}
        </Text>
      </Pressable>
    );
  }

  function openSocialLink(url: string) {
    void Linking.openURL(url);
  }

  function normalizedHandle(handle: string | null | undefined) {
    return (handle ?? "").trim().replace(/^@/, "");
  }

  const socialLinks = [
    {
      key: "instagram",
      icon: "instagram",
      handle: normalizedHandle(profile?.instagram_handle),
      url: (handle: string) => `https://instagram.com/${handle}`,
    },
    {
      key: "tiktok",
      icon: "music-note",
      handle: normalizedHandle(profile?.tiktok_handle),
      url: (handle: string) => `https://www.tiktok.com/@${handle}`,
    },
    {
      key: "twitter",
      icon: "twitter",
      handle: normalizedHandle(profile?.twitter_handle),
      url: (handle: string) => `https://x.com/${handle}`,
    },
    {
      key: "snapchat",
      icon: "snapchat",
      handle: normalizedHandle(profile?.snapchat_handle),
      url: (handle: string) => `https://www.snapchat.com/add/${handle}`,
    },
  ].filter((social) => isPremium && Boolean(social.handle));

  function renderCarsSection() {
    return (
      <View style={s.carsSection}>
        {profile?.id === myUserId ? (
          <Pressable
            onPress={() => router.push({ pathname: "/edit-profile", params: { section: "cars" } })}
            style={({ pressed }) => [s.carsManagerCard, pressed && s.carsManagerCardPressed]}
            accessibilityRole="button"
            accessibilityLabel="Manage cars"
          >
            <View style={s.carsManagerIconWrap}>
              <MaterialCommunityIcons name="car-multiple" size={22} color="#ef4444" />
            </View>
            <View style={s.carsManagerCopy}>
              <Text style={s.carsManagerTitle}>Manage your garage</Text>
              <Text style={s.carsManagerSubtitle}>Add or update your cars</Text>
            </View>
            <MaterialCommunityIcons name="chevron-right" size={22} color="#aaa" />
          </Pressable>
        ) : null}
        {carsError ? <Text style={s.error}>{carsError}</Text> : null}

        {carsLoading ? (
          <View style={s.carsLoadingWrap}>
            <ActivityIndicator />
            <Text style={s.placeholderText}>Loading cars…</Text>
          </View>
        ) : cars.length === 0 ? (
          <Text style={s.placeholderText}>No cars added yet.</Text>
        ) : (
          cars.map((car) => {
            const carTitle = [car.year, car.make, car.model]
              .filter(Boolean)
              .join(" ")
              .trim() || "Untitled car";
            const carDetails = [
              car.color,
              car.trim,
              car.is_primary ? "Primary" : null,
              car.is_sandbox ? "Sandbox test car" : null,
            ]
              .filter(Boolean)
              .join(" • ");

            return (
              <View key={car.id} style={s.carCard}>
                <View style={s.carImageWrap}>
                  {car.photo_url ? (
                    <Image source={{ uri: car.photo_url }} style={s.carImage} />
                  ) : (
                    <View style={s.carImagePlaceholder}>
                      <Text style={s.carPlaceholderText}>No photo</Text>
                    </View>
                  )}
                  <View style={s.carImageOverlay} />
                  <Text style={s.carImageTitle}>{carTitle}</Text>
                </View>

                <View style={s.carContent}>
                  {car.description ? (
                    <Text style={s.carDescription}>{car.description}</Text>
                  ) : null}
                  {carDetails ? <Text style={s.carMeta}>{carDetails}</Text> : null}
                </View>
              </View>
            );
          })
        )}
      </View>
    );
  }

  function renderMeetsSection() {
    return (
      <View style={s.sectionCard}>
        <Text style={s.sectionTitle}>Meets Going</Text>
        {meetsError ? <Text style={s.error}>{meetsError}</Text> : null}
        {meetsLoading ? (
          <View style={s.carsLoadingWrap}>
            <ActivityIndicator />
            <Text style={s.placeholderText}>Loading meets…</Text>
          </View>
        ) : goingMeets.length === 0 ? (
          <Text style={s.placeholderText}>You are not marked as going to any meets yet.</Text>
        ) : (
          goingMeets.map((entry) => (
            <View key={entry.meet_id} style={s.meetCard}>
              <Text style={s.carTitle}>{entry.meets?.title || "Untitled meet"}</Text>
              {entry.meets?.location_name ? <Text style={s.carMeta}>{entry.meets.location_name}</Text> : null}
              {entry.meets?.start_time ? <Text style={s.carMeta}>{new Date(entry.meets.start_time).toLocaleString()}</Text> : null}
              {entry.meets?.description ? <Text style={s.carMeta}>{entry.meets.description}</Text> : null}
            </View>
          ))
        )}
      </View>
    );
  }

  if (!authHydrated || !myUserId) {
    return (
      <View style={s.center}>
        <ActivityIndicator />
      </View>
    );
  }

  if (loading) {
    return (
      <View style={s.center}>
        <ActivityIndicator />
        <Text style={{ marginTop: 8 }}>Loading profile…</Text>
      </View>
    );
  }

  if (!profile) {
    return (
      <View style={s.center}>
        <Text>Profile not found.</Text>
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
        contentContainerStyle={s.container}
        showsVerticalScrollIndicator={false}
        overScrollMode="never"
        bounces={false}
      >
        <View style={s.bannerWrap}>
          <Image
            source={{
              uri:
                bannerUrl ||
                "https://images.unsplash.com/photo-1503376780353-7e6692767b70?auto=format&fit=crop&w=1400&q=80",
            }}
            style={s.bannerImage}
          />
          <View style={s.bannerFadeOverlay} pointerEvents="none" />
          {myUserId === profile.id ? (
            <Pressable
              onPress={() => router.push("/edit-profile")}
              style={s.headerEditButton}
              accessibilityRole="button"
              accessibilityLabel="Edit profile"
              hitSlop={8}
            >
              <MaterialCommunityIcons name="pencil" size={18} color="#fff" />
            </Pressable>
          ) : null}
        </View>
        <View style={s.headerTextWrap}>
          <View style={s.heroIdentityRow}>
            <View
              style={[
                s.avatarWrap,
                { borderColor: appliedAccentColor },
              ]}
            >
              {photoUrl ? (
                <Image source={{ uri: photoUrl }} style={s.avatar} />
              ) : (
                <View style={[s.avatar, s.avatarFallback]}>
                  <Text style={s.avatarInitials}>{initials || "?"}</Text>
                </View>
              )}
            </View>

            <View style={s.identityTextWrap}>
              <View style={s.displayNameRow}>
                <Text style={s.displayNameText}>
                  {displayName.trim() || "No display name"}
                </Text>
                {isPremium ? (
                  <View style={s.premiumBadge}>
                    <Text style={s.premiumBadgeText}>✓</Text>
                  </View>
                ) : null}
              </View>
              <Text style={s.usernameText}>
                @{username.trim() || "username"}
              </Text>
            </View>
          </View>

          {bio.trim() ? <Text style={s.bioText}>{bio}</Text> : null}
          {hasLocation ? <Text style={s.locationText}>{locationText}</Text> : null}
          {socialLinks.length > 0 ? (
            <View style={s.socialIconsRow}>
              {socialLinks.map((social) => (
                <Pressable
                  key={social.key}
                  onPress={() => openSocialLink(social.url(social.handle))}
                  style={s.socialIconButton}
                  accessibilityRole="button"
                  accessibilityLabel={`Open ${social.key}`}
                >
                  <MaterialCommunityIcons
                    name={social.icon as any}
                    size={20}
                    color="#fff"
                  />
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>

        <View style={s.tabRow}>
          {renderTabButton("Cars", "cars")}
          {renderTabButton("Meets", "meets")}
        </View>

        {activeTab === "cars" && renderCarsSection()}
        {activeTab === "meets" && renderMeetsSection()}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
