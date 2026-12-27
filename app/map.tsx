import * as ExpoLinking from "expo-linking";
import * as Location from "expo-location";

import {
  ActivityIndicator,
  Alert,
  Animated,
  KeyboardAvoidingView,
  Linking,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import { Image } from "expo-image";
import {
  Car,
  FriendRelationshipState,
  LiveLoc,
  Profile,
} from "@/features/map/mapTypes";
import MapView, {
  Marker,
  PROVIDER_GOOGLE,
  Region,
} from "react-native-maps";
import {
  PUBLIC_DISCOVERY_RADIUS_METERS,
  useMapData,
} from "@/components/MapDataProvider";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  distanceBetweenCoordsMeters,
  distanceInMeters,
  formatLastSeen,
  formatMeetStatus,
  isFresh,
} from "@/features/map/mapHelpers";
import {
  ensureMinimalProfileExists,
  hasMapProfileData,
} from "@/utils/profileReadiness";
import {
  fetchUserMarkerCardData,
  fetchUserCars,
  getCurrentAuthUser,
  insertFriendRequest,
  blockUser,
  unblockUser,
  submitContentReport,
  createMeetInviteLink,
  createMeetInvitation,
  approveMeetAttendee,
  removeMeetAttendee,
  redeemMeetInviteLink,
} from "@/features/map/mapService";
import {
  getLocationTrackingMode,
  setLocationTrackingMode,
} from "@/features/location/locationTracking";
import { useLocalSearchParams, useRouter } from "expo-router";

import { MaterialCommunityIcons } from "@expo/vector-icons";
import { colors } from "@/styles/themes";
import styles from "@/styles/mapstyles";
import { supabase } from "../database/supabase";
import { useIsFocused } from "@react-navigation/native";
import { useUserAccount } from "@/components/UserAccountProvider";
import {
  ClusterMapMarker,
  UserMapMarker,
  getMarkerInitials,
  type MarkerAvatarData,
} from "@/components/map/UserMapMarker";

const OVERLAP_THRESHOLD_METERS = 1.5;
const OVERLAP_SPREAD_RADIUS_METERS = 7;
const CLUSTER_CURRENT_USER_OVERLAP_THRESHOLD_METERS = 18;
const CLUSTER_MIN_SIZE = 4;
const CLUSTER_MAX_ZOOM_LATITUDE_DELTA = 0.012;
const DEFAULT_MARKER_BORDER_COLOR = colors.primary;
const OTHER_USER_MARKER_Z_INDEX = 100;
const MY_USER_MARKER_Z_INDEX = 1300;
const MEET_MARKER_Z_INDEX = 1000;
const CLUSTER_MARKER_Z_INDEX = 1200;
const INITIAL_LOCATION_LATITUDE_DELTA = 0.0725;
const FOLLOW_LOCATION_LATITUDE_DELTA = 0.0145;
const MARKER_PREFETCH_CONCURRENCY = 3;
const MARKER_CARD_CACHE_TTL_MS = 2 * 60 * 1000;
const INITIAL_MAP_REGION: Region = {
  latitude: 37.78825,
  longitude: -122.4324,
  latitudeDelta: 0.05,
  longitudeDelta: 0.05,
};

async function withLocationTimeout<T>(work: PromiseLike<T>, timeoutMs = 10000): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(work),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Location request timed out.")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

type UserMarkerItem = {
  type: "user";
  loc: LiveLoc;
  adjLat: number;
  adjLng: number;
};

type ClusterMarkerItem = {
  type: "cluster";
  key: string;
  lat: number;
  lng: number;
  count: number;
  members: { userId: string; latitude: number; longitude: number }[];
};

type RenderedMapMarker = UserMarkerItem | ClusterMarkerItem;

type MeetMarkerItem = ReturnType<typeof useMapData>["meets"][number] & {
  latitude: number;
  longitude: number;
};

type MeetAttendeeListStatus = "pending" | "going" | "interested";

type MeetAttendeeListItem = {
  userId: string;
  status: MeetAttendeeListStatus;
  updatedAt: string | null;
  profile: Profile | null;
};

type MarkerCardData = Awaited<ReturnType<typeof fetchUserMarkerCardData>>;
type MarkerCardCacheEntry = {
  signature: string;
  request: Promise<MarkerCardData>;
  expiresAt: number;
};

type ReportTarget =
  | { type: "user"; id: string; name: string }
  | { type: "meet"; id: string; name: string };

const REPORT_REASONS = [
  { value: "harassment", label: "Harassment or bullying" },
  { value: "spam", label: "Spam or misleading" },
  { value: "inappropriate", label: "Inappropriate content" },
  { value: "scam", label: "Scam or fraud" },
  { value: "other", label: "Other" },
] as const;
type ReportReason = (typeof REPORT_REASONS)[number]["value"];

function getProfileMarkerName(profile: Profile | undefined) {
  return profile?.display_name?.trim() || profile?.username?.trim() || "?";
}

function getProfileMarkerBorderColor(profile: Profile | undefined) {
  return profile?.is_active_premium && profile?.accent_color
    ? profile.accent_color
    : DEFAULT_MARKER_BORDER_COLOR;
}

function getProfileMarkerAvatar(
  profile: Profile | undefined,
  userId: string,
): MarkerAvatarData {
  const markerName = getProfileMarkerName(profile);

  return {
    userId,
    uri: profile?.photo_url ?? null,
    initials: getMarkerInitials(markerName),
    borderColor: getProfileMarkerBorderColor(profile),
    isPremium: Boolean(profile?.is_active_premium),
  };
}

function isPubliclyDiscoverableProfile(profile: Profile | undefined) {
  if (!profile) return false;

  const locationVisibility = (
    profile.location_visibility ?? "everyone"
  ).toLowerCase();
  const profileVisibility = (
    profile.profile_visibility ?? "public"
  ).toLowerCase();

  return (
    locationVisibility === "everyone" &&
    (profileVisibility === "public" || profileVisibility === "everyone")
  );
}

function getMeetRowStatusLabel(
  status?: string | null,
  startTime?: string | null,
  endTime?: string | null,
  nowMs = Date.now(),
) {
  const normalizedStatus = (status ?? "").toLowerCase();

  if (normalizedStatus === "cancelled") return "CANCELLED";
  if (normalizedStatus === "completed") return "COMPLETED";

  const startMs = startTime ? new Date(startTime).getTime() : Number.NaN;
  const endMs = endTime ? new Date(endTime).getTime() : Number.NaN;
  const comparisonMs = Number.isFinite(endMs) ? endMs : startMs;

  if (Number.isFinite(comparisonMs) && comparisonMs < nowMs) return "PAST";

  if (normalizedStatus === "upcoming") return "UPCOMING";

  return formatMeetStatus(status).toUpperCase();
}

function formatMeetRowTime(startTime?: string | null) {
  if (!startTime) return "TBD";
  const start = new Date(startTime);
  if (!Number.isFinite(start.getTime())) return "TBD";

  return start.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

const UserMarkerLayer = React.memo(function UserMarkerLayer({
  userMarkerItems,
  profilesById,
  effectiveMyUserId,
  clusterModeVersion,
  onUserMarkerPress,
}: {
  userMarkerItems: UserMarkerItem[];
  profilesById: Record<string, Profile>;
  effectiveMyUserId: string | null | undefined;
  clusterModeVersion: number;
  onUserMarkerPress: (userId: string) => void;
}) {
  return (
    <>
      {userMarkerItems.map((item) => {
        const { loc, adjLat, adjLng } = item;
        const p = profilesById[loc.user_id];

        const markerAvatar = getProfileMarkerAvatar(p, loc.user_id);

        const fresh = isFresh(loc.updated_at, 2 * 60 * 1000);
        return (
          <UserMapMarker
            key={`user-mode-${clusterModeVersion}-${loc.user_id}`}
            identifier={`user-${loc.user_id}`}
            coordinate={{ latitude: adjLat, longitude: adjLng }}
            centerOffset={{ x: 0, y: -32 }}
            zIndex={
              loc.user_id === effectiveMyUserId
                ? MY_USER_MARKER_Z_INDEX
                : OTHER_USER_MARKER_Z_INDEX
            }
            onPress={() => onUserMarkerPress(loc.user_id)}
            avatar={markerAvatar}
            fresh={fresh}
            stopPropagation
          />
        );
      })}
    </>
  );
});

const MeetMarkerLayer = React.memo(function MeetMarkerLayer({
  showMeetPins,
  meetMarkers,
  selectedMeetId,
  meetMarkerRedrawVersion,
  meetMarkersTrackViewChanges,
  onMeetMarkerPress,
}: {
  showMeetPins: boolean;
  meetMarkers: MeetMarkerItem[];
  selectedMeetId: string | null;
  meetMarkerRedrawVersion: number;
  meetMarkersTrackViewChanges: boolean;
  onMeetMarkerPress: (meetId: string) => void;
}) {
  return (
    <>
      {meetMarkers.map((meet) => {
        const isSelected = meet.id === selectedMeetId;

        return (
          <Marker
            key={`meet-${meetMarkerRedrawVersion}-${meet.id}`}
            identifier={`meet-${meet.id}`}
            coordinate={{ latitude: meet.latitude, longitude: meet.longitude }}
            zIndex={MEET_MARKER_Z_INDEX}
            tracksViewChanges={meetMarkersTrackViewChanges}
            opacity={showMeetPins ? 1 : 0}
            onPress={(event) => {
              if (!showMeetPins) return;
              event.stopPropagation?.();
              onMeetMarkerPress(meet.id);
            }}
            stopPropagation
          >
            <View
              style={[
                styles.meetMarkerWrap,
                isSelected ? styles.meetMarkerWrapSelected : null,
              ]}
            >
              <Text style={styles.meetMarkerIcon}>📍</Text>
            </View>
          </Marker>
        );
      })}
    </>
  );
});

const ClusterMarkerLayer = React.memo(function ClusterMarkerLayer({
  clusterMarkerItems,
  profilesById,
  currentUserLocation,
  clusterModeVersion,
  onClusterMarkerPress,
}: {
  clusterMarkerItems: ClusterMarkerItem[];
  profilesById: Record<string, Profile>;
  currentUserLocation: LiveLoc | null;
  clusterModeVersion: number;
  onClusterMarkerPress: (item: ClusterMarkerItem) => void;
}) {
  return (
    <>
      {clusterMarkerItems.map((item) => {
        const offsetAboveCurrentUser = currentUserLocation
          ? distanceBetweenCoordsMeters(
              { latitude: item.lat, longitude: item.lng },
              {
                latitude: currentUserLocation.lat,
                longitude: currentUserLocation.lng,
              },
            ) <= CLUSTER_CURRENT_USER_OVERLAP_THRESHOLD_METERS
          : false;
        const clusterAvatars = item.members
          .slice(0, 3)
          .map((member) =>
            getProfileMarkerAvatar(profilesById[member.userId], member.userId),
          );

        const clusterMarkerKey = `cluster-mode-${clusterModeVersion}-${item.key}`;

        return (
          <ClusterMapMarker
            key={clusterMarkerKey}
            identifier={clusterMarkerKey}
            coordinate={{ latitude: item.lat, longitude: item.lng }}
            anchor={{ x: 0.5, y: 1 }}
            title="Nearby group"
            description={`${item.count} people nearby`}
            zIndex={CLUSTER_MARKER_Z_INDEX}
            avatars={clusterAvatars}
            count={item.count}
            offsetAboveCurrentUser={offsetAboveCurrentUser}
            onPress={(event) => {
              event.stopPropagation?.();
              onClusterMarkerPress(item);
            }}
            stopPropagation
          />
        );
      })}
    </>
  );
});

export default function MapScreen() {
  const router = useRouter();
  const isMapFocused = useIsFocused();
  const params = useLocalSearchParams<{
    focusMeetId?: string;
    focusUserId?: string;
    inviteToken?: string;
    latitude?: string;
    longitude?: string;
  }>();
  const hasRequestedMeetTarget = useMemo(() => {
    const hasMeetId =
      typeof params.focusMeetId === "string" && params.focusMeetId.length > 0;
    const latitude = Number(params.latitude);
    const longitude = Number(params.longitude);
    const hasCoordinates =
      Number.isFinite(latitude) && Number.isFinite(longitude);
    return hasMeetId || hasCoordinates;
  }, [params.focusMeetId, params.latitude, params.longitude]);
  const mapRef = useRef<MapView | null>(null);
  const hasUserMovedMapRef = useRef(false);
  const isProgrammaticCameraMoveRef = useRef(false);
  const selectedMeetIdRef = useRef<string | null>(null);
  const selectedUserIdRef = useRef<string | null>(null);
  const consumedMeetFocusRef = useRef<string | null>(null);
  const consumedUserFocusRef = useRef<string | null>(null);
  const markerCardCacheRef = useRef(new Map<string, MarkerCardCacheEntry>());
  const { height: screenHeight, width: screenWidth } = useWindowDimensions();
  const collapsedSheetHeight = Math.round(screenHeight * 0.33);
  const expandedSheetHeight = Math.round(screenHeight * 0.76);
  const sheetHeightAnim = useRef(
    new Animated.Value(collapsedSheetHeight),
  ).current;
  const sheetDragStartHeightRef = useRef(collapsedSheetHeight);
  const sheetVisibleHeightRef = useRef(collapsedSheetHeight);

  const [myUserId, setMyUserId] = useState<string | null>(null);
  const authed = myUserId !== null;
  const { account, accessScope } = useUserAccount();
  const mapData = useMapData();
  const { authHydrated, sessionEpoch } = mapData;
  const renderIdentity = useMemo(() => ({ userId: myUserId, sessionEpoch }), [myUserId, sessionEpoch]);
  const identityRef = useRef(renderIdentity);
  // Invalidate old callbacks as soon as the provider publishes a new session.
  identityRef.current = renderIdentity;
  const [localIdentity, setLocalIdentity] = useState(renderIdentity);
  const identityReady = authHydrated && mapData.myUserId === myUserId && localIdentity === renderIdentity;
  const mapDataMatchesUser = authHydrated && !!myUserId && mapData.myUserId === myUserId;

  const {
    profilesById,
    locationsById,
    friendIds,
    blockedUserIds,
    meets,
    myMeetAttendanceByMeetId,
    meetAttendeeSummaryByMeetId,
    refresh,
    refreshMeets,
    loadMeetById,
    loading: mapDataLoading,
    error: mapDataError,
    setMyLiveLocation,
    setMyMarkerReady,
  } = useMemo(() => mapDataMatchesUser ? mapData : {
    ...mapData,
    profilesById: {}, locationsById: {}, friendIds: [], blockedUserIds: [], meets: [],
    myMeetAttendanceByMeetId: {}, meetAttendeeSummaryByMeetId: {}, error: null,
  }, [mapData, mapDataMatchesUser]);
  const refreshMeetsRef = useRef(refreshMeets);
  refreshMeetsRef.current = refreshMeets;
  const setMyMarkerReadyRef = useRef(setMyMarkerReady);
  setMyMarkerReadyRef.current = setMyMarkerReady;

  const [hasPermission, setHasPermission] = useState<boolean | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [locationPending, setLocationPending] = useState(false);
  const [locationRetry, setLocationRetry] = useState(0);
  const [meetRefreshError, setMeetRefreshError] = useState<string | null>(null);

  const [, setCheckingProfileReady] = useState(true);
  const [, setIsProfileReady] = useState<boolean>(true);

  const [gotFix, setGotFix] = useState(false);
  const [myMarkerRendered, setMyMarkerRendered] = useState(false);
  const [mapReady, setMapReady] = useState(false);
  const [markerClock, setMarkerClock] = useState(Date.now);

  const [region, setRegion] = useState<Region>(INITIAL_MAP_REGION);
  const [myLocationForMarker, setMyLocationForMarker] =
    useState<LiveLoc | null>(null);
  const latestFixTimestampRef = useRef(0);

  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [profileActionsOpen, setProfileActionsOpen] = useState(false);
  const [selectedProfile, setSelectedProfile] = useState<Profile | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [carsLoading, setCarsLoading] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [sendingRequest, setSendingRequest] = useState(false);
  const [blockActionLoading, setBlockActionLoading] = useState(false);
  const [selectedUserCars, setSelectedUserCars] = useState<Car[]>([]);
  const [friendRelationshipState, setFriendRelationshipState] =
    useState<FriendRelationshipState>("none");

  const [selectedMeetId, setSelectedMeetId] = useState<string | null>(null);
  const [meetAttendanceSavingStatus, setMeetAttendanceSavingStatus] = useState<
    string | null
  >(null);
  const [meetOwnerActionLoading, setMeetOwnerActionLoading] = useState<
    "cancel" | "delete" | null
  >(null);
  const [attendeeListOpen, setAttendeeListOpen] = useState(false);
  const [attendeeListTab, setAttendeeListTab] =
    useState<MeetAttendeeListStatus>("going");
  const [attendeeListLoading, setAttendeeListLoading] = useState(false);
  const [attendeeListError, setAttendeeListError] = useState<string | null>(null);
  const [meetAttendees, setMeetAttendees] = useState<MeetAttendeeListItem[]>([]);
  const [meetSearchQuery, setMeetSearchQuery] = useState("");
  const [reportTarget, setReportTarget] = useState<ReportTarget | null>(null);
  const [reportReason, setReportReason] = useState<ReportReason>("harassment");
  const [reportDetails, setReportDetails] = useState("");
  const [reportSubmitting, setReportSubmitting] = useState(false);
  const [inviteLinkLoading, setInviteLinkLoading] = useState(false);
  const [inviteFriendsOpen, setInviteFriendsOpen] = useState(false);
  const [inviteFriendId, setInviteFriendId] = useState<string | null>(null);
  const [showMeetPins, setShowMeetPins] = useState(true);
  const [meetMarkerRedrawVersion, setMeetMarkerRedrawVersion] =
    useState(0);
  const [meetMarkersTrackViewChanges, setMeetMarkersTrackViewChanges] =
    useState(false);
  const previousMeetMarkerRedrawStateRef = useRef({
    selectedMeetId,
    showMeetPins,
    meetIdsKey: "",
  });

  useEffect(() => {
    selectedMeetIdRef.current = selectedMeetId;
  }, [selectedMeetId]);

  useEffect(() => {
    selectedUserIdRef.current = selectedUserId;
    setProfileActionsOpen(false);
  }, [selectedUserId]);

  useEffect(() => {
    const previous = previousMeetMarkerRedrawStateRef.current;
    const meetIdsKey = meets.map((meet) => meet.id).join("|");
    const meetMarkerStateChanged =
      previous.selectedMeetId !== selectedMeetId ||
      previous.showMeetPins !== showMeetPins ||
      previous.meetIdsKey !== meetIdsKey;

    if (!meetMarkerStateChanged) return;

    previousMeetMarkerRedrawStateRef.current = {
      selectedMeetId,
      showMeetPins,
      meetIdsKey,
    };
    setMeetMarkerRedrawVersion((version) => version + 1);
    setMeetMarkersTrackViewChanges(true);

    const timeout = setTimeout(() => {
      setMeetMarkersTrackViewChanges(false);
    }, 350);

    return () => clearTimeout(timeout);
  }, [meets, selectedMeetId, showMeetPins]);
  const [focusedClusterKey, setFocusedClusterKey] = useState<string | null>(
    null,
  );
  useEffect(() => {
    let mounted = true;
    let authEventReceived = false;
    const applyIdentity = (userId: string | null) => {
      if (!mounted) return;
      if (identityRef.current.userId !== userId) {
        identityRef.current = { userId, sessionEpoch: identityRef.current.sessionEpoch };
      }
      setMyUserId(userId);
      setCheckingAuth(false);
    };
    const { data: sub } = supabase.auth.onAuthStateChange((_evt, session) => {
      authEventReceived = true;
      applyIdentity(session?.user?.id ?? null);
    });
    void withLocationTimeout(getCurrentAuthUser()).then((user) => {
      if (!authEventReceived) applyIdentity(user?.id ?? null);
    }).catch(() => {
      if (!authEventReceived) applyIdentity(null);
    });

    return () => {
      mounted = false;
      identityRef.current = { userId: null, sessionEpoch: identityRef.current.sessionEpoch };
      sub.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (localIdentity === renderIdentity) return;
    setMyLocationForMarker(null);
    latestFixTimestampRef.current = 0;
    setGotFix(false);
    setMyMarkerRendered(false);
    setMyMarkerReadyRef.current(false);
    setMapReady(false);
    setRegion(INITIAL_MAP_REGION);
    setHasPermission(null);
    setLocationError(null);
    setLocationPending(false);
    setMeetRefreshError(null);
    setSelectedUserId(null);
    setSelectedMeetId(null);
    setSelectedProfile(null);
    setSelectedUserCars([]);
    setCarsLoading(false);
    setProfileLoading(false);
    setProfileError(null);
    setFriendRelationshipState("none");
    setProfileActionsOpen(false);
    setAttendeeListOpen(false);
    setAttendeeListLoading(false);
    setAttendeeListError(null);
    setMeetAttendees([]);
    setReportTarget(null);
    setReportSubmitting(false);
    setMeetAttendanceSavingStatus(null);
    setMeetOwnerActionLoading(null);
    setInviteFriendsOpen(false);
    setInviteLinkLoading(false);
    setFocusedClusterKey(null);
    selectedUserIdRef.current = null;
    selectedMeetIdRef.current = null;
    hasUserMovedMapRef.current = false;
    isProgrammaticCameraMoveRef.current = false;
    consumedMeetFocusRef.current = null;
    consumedUserFocusRef.current = null;
    setLocalIdentity(renderIdentity);
  }, [localIdentity, renderIdentity]);

  useEffect(() => {
    markerCardCacheRef.current.clear();
  }, [renderIdentity]);

  useEffect(() => {
    if (identityReady && mapDataMatchesUser) setMyMarkerReady(myMarkerRendered);
  }, [identityReady, mapDataMatchesUser, myMarkerRendered, setMyMarkerReady]);

  useEffect(() => {
    if (!identityReady || !isMapFocused || !myUserId) return;
    const identity = renderIdentity;
    let cancelled = false;
    setMeetRefreshError(null);
    void refreshMeetsRef.current(myUserId).catch(() => {
      if (!cancelled && identityRef.current === identity) {
        setMeetRefreshError("Could not update meets. Previously loaded meets are still shown.");
      }
    });
    return () => { cancelled = true; };
  }, [identityReady, isMapFocused, myUserId, renderIdentity]);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      if (!identityReady || !authed || !myUserId) {
        setCheckingProfileReady(false);
        setIsProfileReady(false);
        return;
      }

      setCheckingProfileReady(true);

      try {
        const profile = await ensureMinimalProfileExists(myUserId);
        if (cancelled || identityRef.current !== renderIdentity) return;
        setIsProfileReady(hasMapProfileData(profile));
      } catch {
        if (cancelled || identityRef.current !== renderIdentity) return;
        setIsProfileReady(false);
      }

      setCheckingProfileReady(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [authed, identityReady, myUserId, renderIdentity]);

  useEffect(() => {
    if (!identityReady || !myUserId) return;
    const identity = renderIdentity;
    let cancelled = false;
    const current = () => !cancelled && identityRef.current === identity;
    setHasPermission(null);
    void (async () => {
      try {
        const fg = await withLocationTimeout(Location.requestForegroundPermissionsAsync(), 15000);
        if (!current()) return;
        setHasPermission(fg.status === "granted");
        if (fg.status !== "granted") {
          setLocationError("Location permission is denied. Enable it in Settings to show your map pin.");
          return;
        }
        // Background setup must not delay the foreground watch or first pin.
        void getLocationTrackingMode().then((mode) => {
          if (current() && mode === "always") return setLocationTrackingMode("always");
        }).catch(() => {});
      } catch {
        if (!current()) return;
        setHasPermission(false);
        setLocationError("Could not check location permission. Please try again.");
      }
    })();
    return () => { cancelled = true; };
  }, [identityReady, myUserId, locationRetry, renderIdentity]);

  const upsertMyLocation = useCallback(
    async (identity: { userId: string | null; sessionEpoch: number }, location: LiveLoc, signal: AbortSignal) => {
      const { data, error: sessionError } = await withLocationTimeout(supabase.auth.getSession(), 8000);
      const session = data.session;
      if (sessionError || !session?.access_token || session.user.id !== identity.userId ||
          identityRef.current !== identity || signal.aborted) return;

      // Pin dispatch to the checked owner even if the SDK resolves a new account token later.
      const { error } = await supabase.from("locations").upsert(location)
        .setHeader("Authorization", `Bearer ${session.access_token}`).abortSignal(signal);
      if (error && !signal.aborted) console.warn("Location upload failed:", error.message);
    },
    [],
  );

  const followMyLocationOnMap = useCallback(
    (
      target: { latitude: number; longitude: number },
      options: {
        duration?: number;
        latitudeDelta?: number;
        respectSheetOffset?: boolean;
      } = {},
    ) => {
      if (!mapRef.current) return;

      const latitudeDelta =
        options.latitudeDelta ?? FOLLOW_LOCATION_LATITUDE_DELTA;
      const respectSheetOffset = options.respectSheetOffset ?? true;
      const sheetHeight = respectSheetOffset
        ? Math.min(screenHeight, Math.max(0, sheetVisibleHeightRef.current))
        : 0;
      const visibleMapHeight = Math.max(1, screenHeight - sheetHeight);
      const latitudeOffset = respectSheetOffset
        ? (latitudeDelta * (screenHeight - visibleMapHeight)) /
          (2 * screenHeight)
        : 0;
      const longitudeDelta = latitudeDelta * (screenWidth / visibleMapHeight);

      isProgrammaticCameraMoveRef.current = true;
      mapRef.current.animateToRegion(
        {
          latitude: target.latitude - latitudeOffset,
          longitude: target.longitude,
          latitudeDelta,
          longitudeDelta,
        },
        options.duration ?? 650,
      );
    },
    [screenHeight, screenWidth],
  );

  useEffect(() => {
    if (!identityReady || !isMapFocused || !hasPermission || !myUserId) return;
    const identity = renderIdentity;
    let sub: Location.LocationSubscription | null = null;
    let cancelled = false;
    let hasAppliedFix = false;
    let upload: AbortController | null = null;
    const current = () => !cancelled && identityRef.current === identity;
    setLocationPending(true);
    setLocationError(null);

    const watchdog = setTimeout(() => {
      if (!current()) return;
      setLocationPending(false);
      if (!hasAppliedFix) setLocationError("No GPS fix yet. Check Location Services or try again. The map is still available.");
    }, 12000);

    const applyLocation = (position: Location.LocationObject, publish: boolean) => {
      if (!current() || !Number.isFinite(position.coords.latitude) ||
          !Number.isFinite(position.coords.longitude)) return;
      const timestamp = Number.isFinite(position.timestamp) ? position.timestamp : Date.now();
      if (timestamp < latestFixTimestampRef.current) return;
      latestFixTimestampRef.current = timestamp;
      const firstFix = !hasAppliedFix;
      hasAppliedFix = true;
      const nextLocation: LiveLoc = {
        user_id: myUserId,
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        heading: position.coords.heading ?? undefined,
        speed: position.coords.speed ?? undefined,
        updated_at: new Date(timestamp).toISOString(),
      };
      setMyLocationForMarker(nextLocation);
      setMyLiveLocation(nextLocation);
      setGotFix(true);
      setLocationPending(false);
      setLocationError(null);

      if (!hasRequestedMeetTarget && !hasUserMovedMapRef.current &&
          !selectedMeetIdRef.current && !selectedUserIdRef.current) {
        followMyLocationOnMap({ latitude: nextLocation.lat, longitude: nextLocation.lng }, {
          duration: 650,
          latitudeDelta: firstFix ? INITIAL_LOCATION_LATITUDE_DELTA : FOLLOW_LOCATION_LATITUDE_DELTA,
          respectSheetOffset: !firstFix,
        });
      }
      if (publish && !upload) {
        const controller = new AbortController();
        upload = controller;
        const timeout = setTimeout(() => controller.abort(), 8000);
        void withLocationTimeout(upsertMyLocation(identity, nextLocation, controller.signal), 8000).catch(() => {
          // Local GPS remains usable while uploads are offline.
        }).finally(() => {
          controller.abort();
          clearTimeout(timeout);
          if (upload === controller) upload = null;
        });
      }
    };

    // Start watching before (and independently of) one-shot GPS and network work.
    void Location.watchPositionAsync({
      accuracy: Location.Accuracy.BestForNavigation,
      distanceInterval: 5,
      timeInterval: 3000,
    }, (position) => applyLocation(position, true), () => {
      if (current() && !hasAppliedFix) {
        setLocationPending(false);
        setLocationError("Location updates are unavailable. Check Location Services or try again.");
      }
    }).then((subscription) => {
      if (!current()) subscription.remove();
      else sub = subscription;
    }).catch(() => {
      if (current() && !hasAppliedFix) {
        setLocationPending(false);
        setLocationError("Location updates could not start. Check Location Services or try again.");
      }
    });

    void withLocationTimeout(Location.getLastKnownPositionAsync({ maxAge: 120000 }), 1500)
      .then((position) => { if (position) applyLocation(position, false); }).catch(() => {});
    void withLocationTimeout(Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }))
      .then((position) => applyLocation(position, true)).catch(() => {});

    return () => {
      cancelled = true;
      clearTimeout(watchdog);
      upload?.abort();
      sub?.remove();
    };
  }, [
    identityReady,
    renderIdentity,
    isMapFocused,
    hasPermission,
    upsertMyLocation,
    setMyLiveLocation,
    myUserId,
    locationRetry,
    hasRequestedMeetTarget,
    followMyLocationOnMap,
  ]);

  const locationsByIdKeys = useMemo(
    () => Object.keys(locationsById),
    [locationsById],
  );
  const profilesByIdKeys = useMemo(
    () => Object.keys(profilesById),
    [profilesById],
  );
  const effectiveMyUserId = myUserId;

  useEffect(() => {
    if (isMapFocused) setMarkerClock(Date.now());
  }, [isMapFocused]);

  useEffect(() => {
    if (!isMapFocused) return;
    const strangers = Object.values(locationsById).filter((loc) => loc.user_id !== myUserId && !friendIds.includes(loc.user_id));
    const expirations = strangers.map((loc) => Date.parse(loc.updated_at ?? "") + 120000).filter((time) => time > Date.now());
    if (!expirations.length) return;
    const timer = setTimeout(() => setMarkerClock(Date.now()), Math.max(1, Math.min(...expirations) - Date.now()));
    return () => clearTimeout(timer);
  }, [isMapFocused, locationsById, friendIds, myUserId, markerClock]);

  const sourceLocations = useMemo(
    () =>
      Object.values(locationsById).filter(
        (loc) => Number.isFinite(loc.lat) && Number.isFinite(loc.lng),
      ),
    [locationsById],
  );

  const shouldShowClusters =
    region.latitudeDelta > CLUSTER_MAX_ZOOM_LATITUDE_DELTA;
  const previousClusterModeRef = useRef<boolean>(shouldShowClusters);
  const [clusterModeVersion, setClusterModeVersion] = useState(0);

  const debugTrackedDistantUserIds = useMemo(() => {
    return sourceLocations
      .map((loc) => ({
        userId: loc.user_id,
        distanceFromCenter: distanceBetweenCoordsMeters(
          { latitude: region.latitude, longitude: region.longitude },
          { latitude: loc.lat, longitude: loc.lng },
        ),
      }))
      .sort((a, b) => b.distanceFromCenter - a.distanceFromCenter)
      .slice(0, 2)
      .map((item) => item.userId);
  }, [region.latitude, region.longitude, sourceLocations]);

  const mapMarkers = useMemo(() => {
    const now = Math.max(markerClock, Date.now());
    const nearbyThresholdMeters = Math.max(
      20,
      Math.min(120, 40 * (region.latitudeDelta / 0.05)),
    );
    // Always derive marker output from the full live-location dataset.
    // Profile availability only changes marker presentation, never inclusion.
    const friendIdSet = new Set(friendIds);
    const baseLocationsById = new Map<string, LiveLoc>();
    const myLocation =
      effectiveMyUserId && locationsById[effectiveMyUserId]
        ? locationsById[effectiveMyUserId]
        : null;

    friendIds.forEach((friendId) => {
      const friendLocation = locationsById[friendId];
      if (
        friendLocation &&
        Number.isFinite(friendLocation.lat) &&
        Number.isFinite(friendLocation.lng)
      ) {
        baseLocationsById.set(friendId, friendLocation);
      }
    });

    sourceLocations.forEach((loc) => {
      if (!baseLocationsById.has(loc.user_id)) {
        baseLocationsById.set(loc.user_id, loc);
      }
    });

    const baseLocations = Array.from(baseLocationsById.values()).filter(
      (loc) => {
        if (loc.user_id === effectiveMyUserId || friendIdSet.has(loc.user_id)) {
          return true;
        }

        if (!myLocation || !(Date.parse(loc.updated_at ?? "") + 120000 > now)) return false;
        const profile = profilesById[loc.user_id];
        if (!isPubliclyDiscoverableProfile(profile)) return false;

        return (
          distanceInMeters(myLocation, loc) <= PUBLIC_DISCOVERY_RADIUS_METERS
        );
      },
    );
    const clusterableLocations = baseLocations.filter(
      (loc) =>
        loc.user_id !== effectiveMyUserId && !friendIdSet.has(loc.user_id),
    );
    const alwaysRenderedLocations = baseLocations.filter(
      (loc) =>
        loc.user_id === effectiveMyUserId || friendIdSet.has(loc.user_id),
    );

    const visited = new Set<string>();
    const groups: LiveLoc[][] = [];

    for (const loc of clusterableLocations) {
      if (visited.has(loc.user_id)) continue;

      const queue: LiveLoc[] = [loc];
      const group: LiveLoc[] = [];
      visited.add(loc.user_id);

      while (queue.length > 0) {
        const current = queue.shift();
        if (!current) continue;

        group.push(current);

        clusterableLocations.forEach((candidate) => {
          if (visited.has(candidate.user_id)) return;

          if (distanceInMeters(current, candidate) <= nearbyThresholdMeters) {
            visited.add(candidate.user_id);
            queue.push(candidate);
          }
        });
      }

      groups.push(group);
    }

    const renderedMarkers: RenderedMapMarker[] = [];
    const individualLocations: LiveLoc[] = [...alwaysRenderedLocations];

    groups.forEach((group, groupIdx) => {
      const groupKey = `cluster-${group
        .map((loc) => loc.user_id)
        .sort()
        .join("-")}-${groupIdx}`;
      if (shouldShowClusters && group.length >= CLUSTER_MIN_SIZE && focusedClusterKey !== groupKey) {
        const centerLat =
          group.reduce((sum, loc) => sum + loc.lat, 0) / group.length;
        const centerLng =
          group.reduce((sum, loc) => sum + loc.lng, 0) / group.length;

        renderedMarkers.push({
          type: "cluster",
          key: groupKey,
          lat: centerLat,
          lng: centerLng,
          count: group.length,
          members: group.map((loc) => ({
            userId: loc.user_id,
            latitude: loc.lat,
            longitude: loc.lng,
          })),
        });
        return;
      }

      individualLocations.push(...group);
    });

    const overlapVisited = new Set<string>();
    const overlapGroups: LiveLoc[][] = [];

    individualLocations.forEach((loc) => {
      if (overlapVisited.has(loc.user_id)) return;

      const overlapMembers = individualLocations.filter(
        (candidate) =>
          !overlapVisited.has(candidate.user_id) &&
          distanceInMeters(loc, candidate) <= OVERLAP_THRESHOLD_METERS,
      );

      overlapMembers.forEach((member) => overlapVisited.add(member.user_id));
      overlapGroups.push(overlapMembers);
    });

    overlapGroups.forEach((overlapGroup) => {
      if (overlapGroup.length <= 1) {
        const [loc] = overlapGroup;
        if (!loc) return;
        renderedMarkers.push({
          type: "user",
          loc,
          adjLat: loc.lat,
          adjLng: loc.lng,
        });
        return;
      }

      overlapGroup.forEach((loc, i) => {
        const angle = (2 * Math.PI * i) / overlapGroup.length;
        const latRad = (loc.lat * Math.PI) / 180;
        const metersPerDegLat = 111_111;
        const metersPerDegLng = 111_111 * Math.cos(latRad);

        const dx = OVERLAP_SPREAD_RADIUS_METERS * Math.cos(angle);
        const dy = OVERLAP_SPREAD_RADIUS_METERS * Math.sin(angle);

        renderedMarkers.push({
          type: "user",
          loc,
          adjLat: loc.lat + dy / metersPerDegLat,
          adjLng: loc.lng + dx / metersPerDegLng,
        });
      });
    });

    return renderedMarkers;
  }, [
    effectiveMyUserId,
    friendIds,
    locationsById,
    profilesById,
    region.latitudeDelta,
    focusedClusterKey,
    shouldShowClusters,
    sourceLocations,
    markerClock,
  ]);

  useEffect(() => {
    const previousMode = previousClusterModeRef.current;
    if (previousMode !== shouldShowClusters) {
      previousClusterModeRef.current = shouldShowClusters;
      setClusterModeVersion((v) => v + 1);
      console.log("[Map][ClusterThreshold] mode-cross", {
        previousMode,
        nextMode: shouldShowClusters,
        latitudeDelta: region.latitudeDelta,
        threshold: CLUSTER_MAX_ZOOM_LATITUDE_DELTA,
      });
    }
  }, [region.latitudeDelta, shouldShowClusters]);

  useEffect(() => {
    const renderedUserIds = mapMarkers
      .filter((item): item is UserMarkerItem => item.type === "user")
      .map((item) => item.loc.user_id);

    const renderedClusterMemberIds = mapMarkers
      .filter((item): item is ClusterMarkerItem => item.type === "cluster")
      .flatMap((item) => item.members.map((member) => member.userId));

    const allRenderedIds = new Set([
      ...renderedUserIds,
      ...renderedClusterMemberIds,
    ]);

    const acceptedFriendDiagnostics = friendIds.map((id) => ({
      userId: id,
      hasLocation: Boolean(locationsById[id]),
      hasValidLocation: sourceLocations.some((loc) => loc.user_id === id),
      hasProfile: Boolean(profilesById[id]),
      renderedAsUser: renderedUserIds.includes(id),
      renderedInClusterMembers: renderedClusterMemberIds.includes(id),
      renderedAnywhere: allRenderedIds.has(id),
    }));

    console.log("[Map][Markers] render-snapshot", {
      acceptedFriendCount: friendIds.length,
      friendIds,
      locationsByIdKeys,
      profilesByIdKeys,
      finalRenderedUserMarkerIds: renderedUserIds,
      finalRenderedClusterMemberIds: renderedClusterMemberIds,
      acceptedFriendDiagnostics,
      shouldShowClusters,
      latitudeDelta: region.latitudeDelta,
      threshold: CLUSTER_MAX_ZOOM_LATITUDE_DELTA,
      sourceCount: sourceLocations.length,
      renderedMarkerCount: mapMarkers.length,
      renderedUserMarkerCount: renderedUserIds.length,
      renderedClusterCount: mapMarkers.length - renderedUserIds.length,
      debugTrackedDistantUserIds,
      debugTrackedPresence: debugTrackedDistantUserIds.map((id) => ({
        userId: id,
        inSource: sourceLocations.some((loc) => loc.user_id === id),
        renderedAsUser: renderedUserIds.includes(id),
        renderedInClusterMembers: renderedClusterMemberIds.includes(id),
        renderedAnywhere: allRenderedIds.has(id),
      })),
    });
  }, [
    debugTrackedDistantUserIds,
    friendIds,
    locationsById,
    locationsByIdKeys,
    mapMarkers,
    profilesById,
    profilesByIdKeys,
    region.latitudeDelta,
    shouldShowClusters,
    sourceLocations,
  ]);

  const handleRegionChange = useCallback(
    (_nextRegion: Region, details?: { isGesture?: boolean }) => {
      if (identityRef.current !== renderIdentity) return;
      if (details?.isGesture) {
        hasUserMovedMapRef.current = true;
        isProgrammaticCameraMoveRef.current = false;
      }
    },
    [renderIdentity],
  );

  const handleRegionChangeComplete = useCallback(
    (nextRegion: Region, details?: { isGesture?: boolean }) => {
      if (identityRef.current !== renderIdentity) return;
      setRegion(nextRegion);

      if (isProgrammaticCameraMoveRef.current) {
        isProgrammaticCameraMoveRef.current = false;
      } else if (details?.isGesture === true) {
        hasUserMovedMapRef.current = true;
      }

      if (focusedClusterKey !== null && details?.isGesture === true) {
        setFocusedClusterKey(null);
      }
    },
    [focusedClusterKey, renderIdentity],
  );

  const meetMarkers = useMemo(() => {
    return meets
      .filter(
        (meet) =>
          Number.isFinite(meet.latitude) && Number.isFinite(meet.longitude),
      )
      .map((meet) => ({
        ...meet,
        latitude: Number(meet.latitude),
        longitude: Number(meet.longitude),
      }));
  }, [meets]);

  useEffect(() => {
    if (!identityReady || !myUserId || typeof params.focusMeetId !== "string" || !params.focusMeetId) return;
    let cancelled = false;
    void loadMeetById(params.focusMeetId, myUserId).catch(() => {
      if (!cancelled && identityRef.current === renderIdentity) setMeetRefreshError("Could not load the requested meet. Try opening it again.");
    });
    return () => { cancelled = true; };
  }, [identityReady, myUserId, params.focusMeetId, loadMeetById, renderIdentity]);

  useEffect(() => {
    const focusMeetId = params.focusMeetId;
    if (!focusMeetId) { consumedMeetFocusRef.current = null; return; }
    if (
      !identityReady || !mapReady ||
      !focusMeetId ||
      typeof focusMeetId !== "string" ||
      consumedMeetFocusRef.current === focusMeetId
    )
      return;

    const requestedMeet = meetMarkers.find((meet) => meet.id === focusMeetId);
    if (!requestedMeet) return;
    const targetLatitude = requestedMeet.latitude;
    const targetLongitude = requestedMeet.longitude;

    if (!Number.isFinite(targetLatitude) || !Number.isFinite(targetLongitude))
      return;

    setSelectedUserId(null);
    setSelectedProfile(null);
    setSelectedUserCars([]);
    setProfileError(null);
    setProfileLoading(false);
    setSelectedMeetId(focusMeetId);

    if (!mapRef.current) return;

    consumedMeetFocusRef.current = focusMeetId;
    router.setParams?.({ focusMeetId: undefined, latitude: undefined, longitude: undefined });
    isProgrammaticCameraMoveRef.current = true;
    mapRef.current.animateToRegion(
      {
        latitude: targetLatitude,
        longitude: targetLongitude,
        latitudeDelta: 0.015,
        longitudeDelta: 0.015,
      },
      700,
    );
  }, [identityReady, mapReady, meetMarkers, params.focusMeetId, router]);

  const userMarkerItems = useMemo(
    () =>
      mapMarkers.filter(
        (item): item is UserMarkerItem =>
          item.type === "user" && item.loc.user_id !== effectiveMyUserId,
      ),
    [effectiveMyUserId, mapMarkers],
  );

  const nearbyMarkerUserIds = useMemo(() => {
    const ids = new Set<string>();
    mapMarkers.forEach((item) => {
      if (item.type === "user") ids.add(item.loc.user_id);
      else item.members.forEach((member) => ids.add(member.userId));
    });
    ids.delete(effectiveMyUserId ?? "");
    return [...ids];
  }, [effectiveMyUserId, mapMarkers]);

  const getMarkerCardData = useCallback((userId: string) => {
    const profile = profilesById[userId];
    const signature = [
      profile?.id ?? userId,
      profile?.photo_url ?? "",
      profile?.display_name ?? "",
      profile?.username ?? "",
      profile?.is_active_premium ? "1" : "0",
      profile?.accent_color ?? "",
    ].join(":");
    const cached = markerCardCacheRef.current.get(userId);
    if (cached?.signature === signature && cached.expiresAt > Date.now()) {
      return cached.request;
    }

    const request = fetchUserMarkerCardData(userId, myUserId, { includeCars: false }).catch((error) => {
      if (markerCardCacheRef.current.get(userId)?.request === request) {
        markerCardCacheRef.current.delete(userId);
      }
      throw error;
    });
    markerCardCacheRef.current.set(userId, {
      signature,
      request,
      expiresAt: Date.now() + MARKER_CARD_CACHE_TTL_MS,
    });
    return request;
  }, [myUserId, profilesById]);

  useEffect(() => {
    if (!identityReady || !myUserId) return;
    let cancelled = false;
    const timeout = setTimeout(() => {
      let nextIndex = 0;
      const worker = async () => {
        while (!cancelled) {
          const userId = nearbyMarkerUserIds[nextIndex++];
          if (!userId) return;
          await getMarkerCardData(userId).catch(() => {
            // A failed prefetch remains invisible; tapping the marker retries it.
          });
        }
      };
      void Promise.all(
        Array.from(
          { length: Math.min(MARKER_PREFETCH_CONCURRENCY, nearbyMarkerUserIds.length) },
          () => worker(),
        ),
      );
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [getMarkerCardData, identityReady, myUserId, nearbyMarkerUserIds]);

  useEffect(() => {
    if (typeof Image.prefetch !== "function") return;
    nearbyMarkerUserIds.forEach((userId) => {
      const uri = profilesById[userId]?.photo_url;
      if (uri) void Image.prefetch(uri).catch(() => {});
    });
  }, [nearbyMarkerUserIds, profilesById]);

  const clusterMarkerItems = useMemo(
    () =>
      mapMarkers.filter(
        (item): item is ClusterMarkerItem => item.type === "cluster",
      ),
    [mapMarkers],
  );

  const currentUserLocation = useMemo(() => {
    if (!identityReady || !effectiveMyUserId) return null;

    const loc = myLocationForMarker?.user_id === effectiveMyUserId
      ? myLocationForMarker : locationsById[effectiveMyUserId];
    if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng))
      return null;

    return loc;
  }, [identityReady, effectiveMyUserId, locationsById, myLocationForMarker]);

  const selectedMeet = useMemo(() => {
    if (!selectedMeetId) return null;
    return meetMarkers.find((meet) => meet.id === selectedMeetId) ?? null;
  }, [selectedMeetId, meetMarkers]);
  const selectedMeetHasCoordinates = useMemo(() => {
    if (!selectedMeet) return false;
    return (
      Number.isFinite(selectedMeet.latitude) &&
      Number.isFinite(selectedMeet.longitude)
    );
  }, [selectedMeet]);
  const selectedMeetDate = useMemo(() => {
    if (!selectedMeet?.start_time) return null;
    const date = new Date(selectedMeet.start_time);
    if (!Number.isFinite(date.getTime())) return null;

    return {
      day: String(date.getDate()).padStart(2, "0"),
      month: date.toLocaleString(undefined, { month: "short" }),
      time: date.toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
      }),
    };
  }, [selectedMeet?.start_time]);
  const selectedMeetAttendanceStatus = selectedMeet
    ? (myMeetAttendanceByMeetId[selectedMeet.id] ?? null)
    : null;
  const selectedMeetAttendanceSummary = selectedMeet
    ? (meetAttendeeSummaryByMeetId[selectedMeet.id] ?? {
        going: 0,
        interested: 0,
      })
    : { going: 0, interested: 0 };
  const isSelectedMeetOwner = Boolean(
    selectedMeet && effectiveMyUserId && selectedMeet.created_by === effectiveMyUserId,
  );
  const visibleMeetAttendees = useMemo(
    () => meetAttendees.filter((attendee) => attendee.status === attendeeListTab),
    [attendeeListTab, meetAttendees],
  );
  const pendingMeetAttendeeCount = meetAttendees.filter(
    (attendee) => attendee.status === "pending",
  ).length;
  const filteredMeetMarkers = useMemo(() => {
    const normalized = meetSearchQuery.trim().toLowerCase();
    if (!normalized) return meetMarkers;
    return meetMarkers.filter((meet) => {
      const title = (meet.title ?? "").toLowerCase();
      const location = (meet.location_name ?? meet.address ?? "").toLowerCase();
      return title.includes(normalized) || location.includes(normalized);
    });
  }, [meetMarkers, meetSearchQuery]);

  useEffect(() => {
    setAttendeeListOpen(false);
    setMeetAttendees([]);
    setAttendeeListError(null);
  }, [selectedMeetId]);
  useEffect(() => {
    sheetHeightAnim.setValue(collapsedSheetHeight);
    sheetDragStartHeightRef.current = collapsedSheetHeight;
    sheetVisibleHeightRef.current = collapsedSheetHeight;
  }, [collapsedSheetHeight, sheetHeightAnim]);

  const animateSheetTo = useCallback(
    (nextHeight: number) => {
      const clampedHeight = Math.max(
        collapsedSheetHeight,
        Math.min(expandedSheetHeight, nextHeight),
      );
      sheetVisibleHeightRef.current = clampedHeight;
      Animated.spring(sheetHeightAnim, {
        toValue: clampedHeight,
        useNativeDriver: false,
        bounciness: 0,
        speed: 18,
      }).start(({ finished }) => {
        if (finished) {
          sheetHeightAnim.stopAnimation((value) => {
            sheetDragStartHeightRef.current = value;
            sheetVisibleHeightRef.current = value;
          });
        }
      });
    },
    [collapsedSheetHeight, expandedSheetHeight, sheetHeightAnim],
  );

  const meetsSheetPanResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, gestureState) =>
          Math.abs(gestureState.dy) > Math.abs(gestureState.dx) &&
          Math.abs(gestureState.dy) > 4,
        onPanResponderGrant: () => {
          sheetHeightAnim.stopAnimation((value) => {
            sheetDragStartHeightRef.current = value;
            sheetVisibleHeightRef.current = value;
          });
        },
        onPanResponderMove: (_evt, gestureState) => {
          const nextHeight = sheetDragStartHeightRef.current - gestureState.dy;
          const clampedHeight = Math.max(
            collapsedSheetHeight,
            Math.min(expandedSheetHeight, nextHeight),
          );
          sheetHeightAnim.setValue(clampedHeight);
          sheetVisibleHeightRef.current = clampedHeight;
        },
        onPanResponderRelease: (_evt, gestureState) => {
          const draggedHeight =
            sheetDragStartHeightRef.current - gestureState.dy;
          const velocityAdjustedHeight = draggedHeight - gestureState.vy * 120;
          const midpoint = (collapsedSheetHeight + expandedSheetHeight) / 2;
          animateSheetTo(
            velocityAdjustedHeight > midpoint
              ? expandedSheetHeight
              : collapsedSheetHeight,
          );
        },
        onPanResponderTerminate: () => {
          animateSheetTo(collapsedSheetHeight);
        },
      }),
    [
      animateSheetTo,
      collapsedSheetHeight,
      expandedSheetHeight,
      sheetHeightAnim,
    ],
  );

  const focusMyLocation = useCallback(() => {
    if (identityRef.current !== renderIdentity || !myUserId) return;
    const target = currentUserLocation
      ? {
          latitude: currentUserLocation.lat,
          longitude: currentUserLocation.lng,
        }
      : null;

    closeProfileCard();
    hasUserMovedMapRef.current = false;
    if (!target) {
      setLocationRetry((value) => value + 1);
      return;
    }
    followMyLocationOnMap(target, {
      duration: 700,
      latitudeDelta: FOLLOW_LOCATION_LATITUDE_DELTA,
      respectSheetOffset: true,
    });
  }, [
    currentUserLocation,
    myUserId,
    renderIdentity,
    followMyLocationOnMap,
  ]);

  const toggleMeetMarkers = useCallback(() => {
    setShowMeetPins((visible) => !visible);
  }, []);

  const loadMeetAttendees = useCallback(
    async (meetId: string) => {
      const identity = renderIdentity;
      if (identityRef.current !== identity) return;
      const current = () => identityRef.current === identity && selectedMeetIdRef.current === meetId;
      setAttendeeListLoading(true);
      setAttendeeListError(null);

      try {
        const attendanceRows: { user_id: string; status: string; updated_at: string | null }[] = [];
        for (let offset = 0; current(); offset += 500) {
          const { data, error: attendanceError } = await supabase
            .from("meet_attendees")
            .select("user_id, status, updated_at")
            .eq("meet_id", meetId)
            .order("updated_at", { ascending: false }).order("user_id", { ascending: true }).range(offset, offset + 499);
          if (attendanceError) throw attendanceError;
          attendanceRows.push(...(data ?? []));
          if ((data ?? []).length < 500) break;
        }
        if (!current()) return;

        const validAttendanceRows = (attendanceRows ?? []).filter(
          (row): row is {
            user_id: string;
            status: MeetAttendeeListStatus;
            updated_at: string | null;
          } =>
            Boolean(row.user_id) &&
            (row.status === "pending" ||
              row.status === "going" ||
              row.status === "interested"),
        );
        const attendeeUserIds = Array.from(
          new Set(validAttendanceRows.map((row) => row.user_id)),
        );

        if (attendeeUserIds.length === 0) {
          setMeetAttendees([]);
          return;
        }

        const [profileResult, presentationResult] =
          await Promise.all([
            supabase
              .rpc("get_readable_profiles", { p_user_ids: attendeeUserIds })
              .select(
                "id, username, display_name, photo_url, profile_visibility, location_visibility, bio, city, state, instagram_handle, tiktok_handle, twitter_handle, snapchat_handle, onboarded",
              ),
            supabase.rpc("get_profile_presentations", { p_user_ids: attendeeUserIds }),
          ]);

        if (!current()) return;
        if (profileResult.error) throw profileResult.error;

        const presentationByUserId = new Map<string, { is_active_premium: boolean; accent_color: string | null }>(
          (presentationResult.error ? [] : presentationResult.data ?? []).map((row: any) => [row.user_id, row]),
        );

        const profileByUserId = new Map<string, Profile>();
        (profileResult.data ?? []).forEach((profile: any) => {
          const presentation = presentationByUserId.get(profile.id);
          const premium = presentation?.is_active_premium === true;
          profileByUserId.set(profile.id, {
            ...(profile as Profile),
            accent_color: premium ? presentation?.accent_color ?? null : null,
            is_active_premium: premium,
            ...(!premium && profile.id !== effectiveMyUserId ? { instagram_handle: null, tiktok_handle: null, twitter_handle: null, snapchat_handle: null } : {}),
          });
        });

        const visibleAttendees = validAttendanceRows.reduce<
          MeetAttendeeListItem[]
        >((acc, row) => {
          const profile = profileByUserId.get(row.user_id) ?? null;
          const isSelf = row.user_id === effectiveMyUserId;
          const isFriend = friendIds.includes(row.user_id);
          const profileVisibility = (
            profile?.profile_visibility ?? "public"
          ).toLowerCase();
          const canShowProfile =
            isSelf ||
            isFriend ||
            profileVisibility === "public" ||
            profileVisibility === "everyone";

          if (!canShowProfile) return acc;

          acc.push({
            userId: row.user_id,
            status: row.status,
            updatedAt: row.updated_at,
            profile,
          });
          return acc;
        }, []);

        setMeetAttendees(visibleAttendees);
      } catch (e: any) {
        if (!current()) return;
        setMeetAttendees([]);
        setAttendeeListError(e?.message ?? "Could not load attendees.");
      } finally {
        if (current()) setAttendeeListLoading(false);
      }
    },
    [effectiveMyUserId, friendIds, renderIdentity],
  );

  const openMeetAttendeeList = useCallback(
    (status: MeetAttendeeListStatus) => {
      if (!selectedMeet) return;
      setAttendeeListTab(status);
      setAttendeeListOpen(true);
      void loadMeetAttendees(selectedMeet.id);
    },
    [loadMeetAttendees, selectedMeet],
  );

  const sharePrivateMeetInvite = useCallback(async () => {
    if (!selectedMeet || !isSelectedMeetOwner || selectedMeet.is_public) return;

    setInviteLinkLoading(true);
    try {
      const { data, error } = await createMeetInviteLink(selectedMeet.id);
      if (error || !data) {
        Alert.alert("Could not create invite link", error?.message ?? "Try again.");
        return;
      }

      await Share.share({
        title: `Invite to ${selectedMeet.title}`,
        message: `Join ${selectedMeet.title} on Cruizr: cruizr://map?inviteToken=${data}`,
      });
    } finally {
      setInviteLinkLoading(false);
    }
  }, [isSelectedMeetOwner, selectedMeet]);

  const inviteFriendToMeet = useCallback(
    async (friendId: string) => {
      if (!selectedMeet || !isSelectedMeetOwner) return;
      setInviteFriendId(friendId);
      const { error } = await createMeetInvitation(selectedMeet.id, friendId);
      setInviteFriendId(null);
      if (error) {
        Alert.alert("Could not send invitation", error.message);
        return;
      }
      Alert.alert("Invitation sent", "Your friend can now request access to the private meet.");
    },
    [isSelectedMeetOwner, selectedMeet],
  );

  useEffect(() => {
    const token = params.inviteToken;
    if (typeof token !== "string" || token.length === 0) return;

    void (async () => {
      const { data: meetId, error } = await redeemMeetInviteLink(token);
      if (error || !meetId) {
        Alert.alert("Invite unavailable", error?.message ?? "This invite has expired.");
        return;
      }
      await refreshMeets(effectiveMyUserId);
      router.replace({ pathname: "/map", params: { focusMeetId: meetId } });
    })();
  }, [effectiveMyUserId, params.inviteToken, refreshMeets, router]);

  const approveAttendee = useCallback(
    async (userId: string) => {
      if (!selectedMeet || !isSelectedMeetOwner) return;
      const { error } = await approveMeetAttendee(selectedMeet.id, userId);
      if (error) {
        Alert.alert("Could not approve attendee", error.message);
        return;
      }
      void loadMeetAttendees(selectedMeet.id);
    },
    [isSelectedMeetOwner, loadMeetAttendees, selectedMeet],
  );

  const removeAttendee = useCallback(
    (userId: string) => {
      if (!selectedMeet || !isSelectedMeetOwner) return;
      Alert.alert("Remove attendee?", "They will no longer have access to this meet.", [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () => {
            void (async () => {
              const { error } = await removeMeetAttendee(selectedMeet.id, userId);
              if (error) {
                Alert.alert("Could not remove attendee", error.message);
                return;
              }
              void loadMeetAttendees(selectedMeet.id);
            })();
          },
        },
      ]);
    },
    [isSelectedMeetOwner, loadMeetAttendees, selectedMeet],
  );
  const handleGetDirections = useCallback(async () => {
    if (!selectedMeetHasCoordinates || !selectedMeet) return;

    const destination = `${selectedMeet.latitude},${selectedMeet.longitude}`;
    const directionsUrl = `http://maps.apple.com/?daddr=${encodeURIComponent(destination)}`;

    if (selectedMeet.title) {
      const labeledDestination = `${selectedMeet.title}@${destination}`;
      const labeledDirectionsUrl = `http://maps.apple.com/?daddr=${encodeURIComponent(labeledDestination)}`;
      await ExpoLinking.openURL(labeledDirectionsUrl);
      return;
    }

    await ExpoLinking.openURL(directionsUrl);
  }, [selectedMeet, selectedMeetHasCoordinates]);

  const openEditSelectedMeet = useCallback(() => {
    if (!selectedMeet || !isSelectedMeetOwner) return;
    router.push({ pathname: "/edit-meet", params: { meetId: selectedMeet.id } });
  }, [isSelectedMeetOwner, router, selectedMeet]);

  const cancelSelectedMeet = useCallback(() => {
    if (!selectedMeet || !effectiveMyUserId || !isSelectedMeetOwner) return;

    Alert.alert(
      "Cancel meet?",
      "This keeps the meet visible but marks it as cancelled.",
      [
        { text: "Never mind", style: "cancel" },
        {
          text: "Cancel Meet",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setMeetOwnerActionLoading("cancel");
              const { error } = await supabase
                .from("meets")
                .update({ status: "cancelled" })
                .eq("id", selectedMeet.id)
                .eq("created_by", effectiveMyUserId);

              if (error) {
                Alert.alert("Could not cancel meet", error.message);
              } else {
                await refreshMeets(effectiveMyUserId);
              }

              setMeetOwnerActionLoading(null);
            })();
          },
        },
      ],
    );
  }, [effectiveMyUserId, isSelectedMeetOwner, refreshMeets, selectedMeet]);

  const deleteSelectedMeet = useCallback(() => {
    if (!selectedMeet || !effectiveMyUserId || !isSelectedMeetOwner) return;

    Alert.alert(
      "Delete meet?",
      "This removes the meet and its Going/Interested list. This cannot be undone.",
      [
        { text: "Never mind", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setMeetOwnerActionLoading("delete");
              const { error } = await supabase
                .from("meets")
                .delete()
                .eq("id", selectedMeet.id)
                .eq("created_by", effectiveMyUserId);

              if (error) {
                Alert.alert("Could not delete meet", error.message);
              } else {
                setSelectedMeetId(null);
                await refreshMeets(effectiveMyUserId);
              }

              setMeetOwnerActionLoading(null);
            })();
          },
        },
      ],
    );
  }, [effectiveMyUserId, isSelectedMeetOwner, refreshMeets, selectedMeet]);
  const updateSelectedMeetAttendance = useCallback(
    async (status: "going" | "interested") => {
      if (!selectedMeet || !effectiveMyUserId || meetAttendanceSavingStatus)
        return;

      try {
        setMeetAttendanceSavingStatus(status);
        const isUnselecting = selectedMeetAttendanceStatus === status;
        const { error } = await supabase.rpc("set_meet_attendance", {
          p_meet_id: selectedMeet.id,
          p_status: isUnselecting ? null : status,
        });

        if (error) {
          Alert.alert("Could not update meet", error.message);
          return;
        }

        await refreshMeets(effectiveMyUserId);
        if (attendeeListOpen) {
          void loadMeetAttendees(selectedMeet.id);
        }
      } finally {
        setMeetAttendanceSavingStatus(null);
      }
    },
    [
      attendeeListOpen,
      effectiveMyUserId,
      loadMeetAttendees,
      meetAttendanceSavingStatus,
      refreshMeets,
      selectedMeet,
      selectedMeetAttendanceStatus,
    ],
  );

  function renderSelectedMeetDetails() {
    if (!selectedMeet) return null;

    return (
      <View style={styles.meetDetailCard}>
        <View style={styles.meetDetailHeader}>
          <View style={styles.meetDetailTitleWrap}>
            <Text style={styles.meetDetailTitle}>
              {selectedMeet.title || "Meet"}
            </Text>
            <Text style={styles.meetDetailMeta}>
              {selectedMeetAttendanceSummary.going + selectedMeetAttendanceSummary.interested} Attendees •{" "}
              {selectedMeetAttendanceSummary.interested} Interested
            </Text>
          </View>
          <Pressable
            onPress={() => {
              setSelectedMeetId(null);
              void focusMyLocation();
            }}
            style={styles.meetDetailCloseButton}
            accessibilityRole="button"
            accessibilityLabel="Close meet details"
          >
            <MaterialCommunityIcons name="close" size={16} color="#d6d6d6" />
          </Pressable>
        </View>

        {selectedMeet.cover_image_url ? (
                         <Image
                           source={{ uri: selectedMeet.cover_image_url }}
                           style={styles.meetDetailCoverImage}
                           cachePolicy="memory-disk"
                           resizeMode="cover"
          />
        ) : null}

        <View style={styles.meetDetailRsvpRow}>
          {(["going", "interested"] as const).map((status) => {
            const selected = selectedMeetAttendanceStatus === status;
            const saving = meetAttendanceSavingStatus === status;
            const icon =
              status === "going"
                ? "check-circle-outline"
                : "help-circle-outline";
            const label = status === "going" ? "Going" : "Interested";

            return (
              <Pressable
                key={status}
                onPress={() => {
                  void updateSelectedMeetAttendance(status);
                }}
                disabled={Boolean(meetAttendanceSavingStatus)}
                style={[
                  styles.meetDetailRsvpButton,
                  selected && styles.meetDetailRsvpButtonSelected,
                  status === "going" &&
                    selected &&
                    styles.meetDetailRsvpButtonGoing,
                  saving && { opacity: 0.75 },
                ]}
              >
                {saving ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <>
                    <MaterialCommunityIcons
                      name={icon}
                      size={18}
                      color={selected ? "#111" : "#fff"}
                    />
                    <Text
                      style={[
                        styles.meetDetailRsvpButtonText,
                        selected && styles.meetDetailRsvpButtonTextSelected,
                      ]}
                    >
                      {label}
                    </Text>
                  </>
                )}
              </Pressable>
            );
          })}
        </View>

        <Pressable
          onPress={() => openMeetAttendeeList("going")}
          style={({ pressed }) => [
            styles.meetAttendeesSummaryButton,
            pressed && { opacity: 0.84 },
          ]}
          accessibilityRole="button"
          accessibilityLabel="View meet attendees"
        >
          <View style={styles.meetAttendeesSummaryIconWrap}>
            <MaterialCommunityIcons
              name="account-group-outline"
              size={18}
              color="#ef4444"
            />
          </View>
          <View style={styles.meetAttendeesSummaryTextWrap}>
            <Text style={styles.meetAttendeesSummaryTitle}>View attendees</Text>
            <Text style={styles.meetAttendeesSummarySubtitle}>
              {selectedMeetAttendanceSummary.going} Going / {" "}
              {selectedMeetAttendanceSummary.interested} Interested
            </Text>
          </View>
          <MaterialCommunityIcons name="chevron-right" size={22} color="#aaa" />
        </Pressable>
        <View style={styles.meetDetailInfoPanel}>
          <View style={styles.meetDetailDateColumn}>
            <Text style={styles.meetDetailDateDay}>
              {selectedMeetDate?.day ?? "--"}
            </Text>
            <Text style={styles.meetDetailDateMonth}>
              {selectedMeetDate?.month ?? "TBD"}
            </Text>
            <Text style={styles.meetDetailDateTime}>
              {selectedMeetDate?.time ?? "TBD"}
            </Text>
          </View>
          <View style={styles.meetDetailAddressColumn}>
            <Text style={styles.meetDetailAddressText}>
              {selectedMeet.address ||
                selectedMeet.location_name ||
                "Location TBD"}
            </Text>
            <Text style={styles.meetDetailStatusText}>
              {formatMeetStatus(selectedMeet.status)}
            </Text>
          </View>
        </View>

        {selectedMeet.description ? (
          <Text style={styles.meetDetailDescription} numberOfLines={3}>
            {selectedMeet.description}
          </Text>
        ) : null}

        {isSelectedMeetOwner ? (
          <View style={styles.meetOwnerPanel}>
            <Text style={styles.meetOwnerLabel}>Host controls</Text>
            <View style={styles.meetOwnerActionsRow}>
              <Pressable
                onPress={openEditSelectedMeet}
                style={styles.meetOwnerEditButton}
              >
                <MaterialCommunityIcons name="pencil" size={16} color="#111" />
                <Text style={styles.meetOwnerEditButtonText}>Edit</Text>
              </Pressable>
              <Pressable
                onPress={cancelSelectedMeet}
                disabled={Boolean(meetOwnerActionLoading)}
                style={styles.meetOwnerSecondaryButton}
              >
                {meetOwnerActionLoading === "cancel" ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <>
                    <MaterialCommunityIcons
                      name="calendar-remove"
                      size={16}
                      color="#fff"
                    />
                    <Text style={styles.meetOwnerSecondaryButtonText}>
                      Cancel
                    </Text>
                  </>
                )}
              </Pressable>
              <Pressable
                onPress={deleteSelectedMeet}
                disabled={Boolean(meetOwnerActionLoading)}
                style={styles.meetOwnerDangerButton}
              >
                {meetOwnerActionLoading === "delete" ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <>
                    <MaterialCommunityIcons
                      name="trash-can-outline"
                      size={16}
                      color="#fff"
                    />
                    <Text style={styles.meetOwnerDangerButtonText}>Delete</Text>
                  </>
                )}
              </Pressable>
            </View>
            {!selectedMeet.is_public ? (
              <>
                <Pressable
                  onPress={() => setInviteFriendsOpen(true)}
                  style={({ pressed }) => [
                    {
                      marginTop: 10,
                      minHeight: 40,
                      borderRadius: 9,
                      backgroundColor: "#333",
                      alignItems: "center",
                      justifyContent: "center",
                      flexDirection: "row",
                      gap: 7,
                    },
                    pressed && { opacity: 0.8 },
                  ]}
                >
                  <MaterialCommunityIcons name="account-plus-outline" size={17} color="#fff" />
                  <Text style={styles.meetOwnerSecondaryButtonText}>Invite friends</Text>
                </Pressable>
                <Pressable
                  onPress={() => void sharePrivateMeetInvite()}
                  disabled={inviteLinkLoading}
                  style={({ pressed }) => [
                    {
                      marginTop: 8,
                      minHeight: 40,
                      borderRadius: 9,
                      backgroundColor: "#333",
                      alignItems: "center",
                      justifyContent: "center",
                      flexDirection: "row",
                      gap: 7,
                      opacity: inviteLinkLoading ? 0.7 : 1,
                    },
                    pressed && { opacity: 0.8 },
                  ]}
                >
                  {inviteLinkLoading ? (
                    <ActivityIndicator color="#fff" size="small" />
                  ) : (
                    <>
                      <MaterialCommunityIcons name="link-variant" size={17} color="#fff" />
                      <Text style={styles.meetOwnerSecondaryButtonText}>Share invite link</Text>
                    </>
                  )}
                </Pressable>
              </>
            ) : null}
          </View>
        ) : null}

        <View style={styles.meetDetailActionRow}>
          <Pressable
            style={[
              styles.meetDetailDirectionsButton,
              !selectedMeetHasCoordinates && styles.meetDetailActionDisabled,
            ]}
            disabled={!selectedMeetHasCoordinates}
            onPress={handleGetDirections}
          >
            <MaterialCommunityIcons
              name="navigation-variant-outline"
              size={18}
              color="#111"
            />
            <Text style={styles.meetDetailDirectionsButtonText}>
              Directions
            </Text>
          </Pressable>
          <Pressable
            style={styles.meetDetailAddButton}
            onPress={() => {
              void updateSelectedMeetAttendance("interested");
            }}
            disabled={Boolean(meetAttendanceSavingStatus)}
          >
            <MaterialCommunityIcons
              name="calendar-plus"
              size={18}
              color="#fff"
            />
            <Text style={styles.meetDetailAddButtonText}>Add</Text>
          </Pressable>
        </View>
        <Pressable
          onPress={() =>
            openReportModal({
              type: "meet",
              id: selectedMeet.id,
              name: selectedMeet.title || "this meet",
            })
          }
          style={({ pressed }) => [
            {
              marginTop: 10,
              minHeight: 40,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: "rgba(255,255,255,0.16)",
              alignItems: "center",
              justifyContent: "center",
              flexDirection: "row",
              gap: 7,
            },
            pressed && { opacity: 0.8 },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Report meet"
        >
          <MaterialCommunityIcons name="flag-outline" size={17} color="#fff" />
          <Text style={styles.friendBtnText}>Report meet</Text>
        </Pressable>
      </View>
    );
  }

  const handleMarkerPress = useCallback(
    async (userId: string) => {
      if (!userId || userId === myUserId || identityRef.current !== renderIdentity) return;

      setSelectedMeetId(null);
      setSelectedUserId(userId);
      selectedUserIdRef.current = userId;
      setProfileError(null);

      setProfileLoading(true);
      setCarsLoading(true);
      setSelectedUserCars([]);
      setFriendRelationshipState("none");
      setSelectedProfile(profilesById[userId] ?? null);

      const results = await getMarkerCardData(userId).catch(() => {
        if (identityRef.current === renderIdentity && selectedUserIdRef.current === userId) {
          setProfileError("Could not load this profile. Please try again.");
          setProfileLoading(false);
          setCarsLoading(false);
        }
        return null;
      });
      if (!results || identityRef.current !== renderIdentity || selectedUserIdRef.current !== userId) return;
      const [
        { data: profileData, error: profileErrorRaw },
        ,
        { data: friendshipData, error: friendshipError },
        { data: outgoingRequestData, error: outgoingRequestError },
        { data: incomingRequestData, error: incomingRequestError },
      ] = results;

      if (profileErrorRaw) {
        setProfileError(profileErrorRaw.message);
      } else if (!profileData) {
        setSelectedProfile(null);
        setProfileError("No profile found for this user.");
      } else {
        const cached = profilesById[userId];
        const merged: Profile = {
          ...cached,
          ...profileData,
          accent_color: profileData.accent_color ?? cached?.accent_color ?? null,
          is_active_premium: profileData.is_active_premium ?? cached?.is_active_premium ?? false,
        };
        setSelectedProfile(merged);
        setProfileError(null);
      }

      const relationshipQueryError =
        friendshipError || outgoingRequestError || incomingRequestError;
      if (relationshipQueryError) {
        setProfileError((prev) => prev ?? relationshipQueryError.message);
      }

      if (friendshipData) {
        setFriendRelationshipState("friends");
      } else if (outgoingRequestData) {
        setFriendRelationshipState("request_sent");
      } else if (incomingRequestData) {
        setFriendRelationshipState("request_received");
      } else {
        setFriendRelationshipState("none");
      }

      setProfileLoading(false);

      const { data: carsData, error: carsError } = await fetchUserCars(userId).catch((error) => ({
        data: null,
        error,
      }));
      if (identityRef.current !== renderIdentity || selectedUserIdRef.current !== userId) return;
      setCarsLoading(false);
      if (carsError) setProfileError((prev) => prev ?? carsError.message);
      else setSelectedUserCars(carsData ?? []);
    },
    [getMarkerCardData, myUserId, profilesById, renderIdentity],
  );

  useEffect(() => {
    const focusUserId = params.focusUserId;
    if (!focusUserId) { consumedUserFocusRef.current = null; return; }
    if (!identityReady || typeof focusUserId !== "string" || consumedUserFocusRef.current === focusUserId) return;
    consumedUserFocusRef.current = focusUserId;
    router.setParams?.({ focusUserId: undefined });
    void handleMarkerPress(focusUserId);
  }, [identityReady, handleMarkerPress, params.focusUserId, router]);

  const closeProfileCard = () => {
    selectedUserIdRef.current = null;
    setSelectedUserId(null);
    setSelectedProfile(null);
    setProfileError(null);
    setProfileLoading(false);
    setCarsLoading(false);
    setSelectedUserCars([]);
    setFriendRelationshipState("none");
  };

  const promptCompleteProfile = useCallback(() => {
    Alert.alert(
      "Complete your profile",
      "Finish your profile to add friends and interact with meets.",
      [
        { text: "Not now", style: "cancel" },
        {
          text: "Go to Profile",
          onPress: () => router.push("/profile?onboarding=1"),
        },
      ],
    );
  }, [router]);

  const canUseProfileGatedActions = useCallback(async () => {
    if (!myUserId) return false;

    try {
      const profile = await ensureMinimalProfileExists(myUserId);
      const ready = hasMapProfileData(profile);
      setIsProfileReady(ready);

      if (!ready) {
        promptCompleteProfile();
      }

      return ready;
    } catch {
      promptCompleteProfile();
      return false;
    }
  }, [myUserId, promptCompleteProfile]);

  const sendFriendRequest = useCallback(async () => {
    if (!myUserId || !selectedUserId) return;
    if (myUserId === selectedUserId) return;
    if (friendRelationshipState !== "none") return;
    const canProceed = await canUseProfileGatedActions();
    if (!canProceed) return;

    try {
      setSendingRequest(true);
      const { error } = await insertFriendRequest(myUserId, selectedUserId);

      if (error) {
        setProfileError(error.message);
      } else {
        setProfileError(null);
        setFriendRelationshipState("request_sent");
      }
    } finally {
      setSendingRequest(false);
    }
  }, [
    myUserId,
    selectedUserId,
    canUseProfileGatedActions,
    friendRelationshipState,
  ]);

  const toggleBlockUser = useCallback(() => {
    if (!myUserId || !selectedUserId || selectedUserId === myUserId) return;

    const isBlocked = blockedUserIds.includes(selectedUserId);
    const name =
      selectedProfile?.display_name || selectedProfile?.username || "this user";

    Alert.alert(
      isBlocked ? `Unblock ${name}?` : `Block ${name}?`,
      isBlocked
        ? "They will be able to appear in discovery and interact with you again."
        : "They will no longer appear in discovery or interact with you. Any friendship will be removed.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: isBlocked ? "Unblock" : "Block",
          style: isBlocked ? "default" : "destructive",
          onPress: () => {
            void (async () => {
              setBlockActionLoading(true);
              const { error } = isBlocked
                ? await unblockUser(selectedUserId)
                : await blockUser(selectedUserId);

              if (error) {
                setProfileError(error.message);
              } else {
                setProfileError(null);
                await refresh(myUserId);
                if (!isBlocked) closeProfileCard();
              }
              setBlockActionLoading(false);
            })();
          },
        },
      ],
    );
  }, [blockedUserIds, myUserId, refresh, selectedProfile, selectedUserId]);

  const openReportModal = useCallback((target: ReportTarget) => {
    setReportTarget(target);
    setReportReason("harassment");
    setReportDetails("");
  }, []);

  const closeReportModal = useCallback(() => {
    if (reportSubmitting) return;
    setReportTarget(null);
  }, [reportSubmitting]);

  const submitReport = useCallback(async () => {
    if (!reportTarget || reportSubmitting) return;

    setReportSubmitting(true);
    try {
      const { error } = await submitContentReport({
        reportedUserId: reportTarget.type === "user" ? reportTarget.id : undefined,
        reportedMeetId: reportTarget.type === "meet" ? reportTarget.id : undefined,
        reason: reportReason,
        details: reportDetails,
      });

      if (error) {
        Alert.alert("Report failed", error.message);
        return;
      }

      setReportTarget(null);
      Alert.alert("Report submitted", "Thanks. Our moderation team will review it.");
    } finally {
      setReportSubmitting(false);
    }
  }, [reportDetails, reportReason, reportSubmitting, reportTarget]);

  const handleMeetMarkerPress = useCallback((meetId: string) => {
    if (identityRef.current !== renderIdentity) return;
    setSelectedUserId(null);
    setSelectedProfile(null);
    setProfileError(null);
    setProfileLoading(false);
    setSelectedUserCars([]);
    setFriendRelationshipState("none");
    setSelectedMeetId(meetId);
  }, [renderIdentity]);

  const handleClusterMarkerPress = useCallback((item: ClusterMarkerItem) => {
    if (identityRef.current !== renderIdentity) return;
    setSelectedUserId(null);
    setSelectedProfile(null);
    setProfileError(null);
    setProfileLoading(false);
    setSelectedUserCars([]);
    setFriendRelationshipState("none");
    setSelectedMeetId(null);
    setFocusedClusterKey(item.key);

    if (mapRef.current) {
      isProgrammaticCameraMoveRef.current = true;
      mapRef.current.fitToCoordinates(
        item.members.map((member) => ({
          latitude: member.latitude,
          longitude: member.longitude,
        })),
        {
          edgePadding: {
            top: 110,
            right: 110,
            bottom: 110,
            left: 110,
          },
          animated: true,
        },
      );
    }
  }, [renderIdentity]);

  if (checkingAuth || !identityReady) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" />
        <Text style={{ marginTop: 12 }}>Checking account…</Text>
      </View>
    );
  }

  if (!authed) {
    return (
      <View style={styles.center}>
        <Pressable
          testID="open-auth"
          accessibilityRole="button"
          accessibilityLabel="Sign in or create account"
          onPress={() => router.navigate("/auth?redirectTo=/map")}
          style={({ pressed }) => [
            styles.friendBtn,
            { paddingHorizontal: 18 },
            pressed && { opacity: 0.85 },
          ]}
        >
          <Text style={styles.friendBtnText}>Sign in or create account</Text>
        </Pressable>
      </View>
    );
  }

  const showLocationOverlay = hasPermission === true && locationPending &&
    !locationError && !currentUserLocation && (!gotFix || !myMarkerRendered);
  const hasMapContent = sourceLocations.length > 0 || meetMarkers.length > 0 || !!currentUserLocation;
  const showMapDataOverlay = mapDataLoading && !mapDataError;
  const mapNotice = mapDataError || meetRefreshError || locationError;

  const displayName =
    selectedProfile?.display_name?.trim() ||
    selectedProfile?.username?.trim() ||
    "Cruizr user";

  const initials = getMarkerInitials(getProfileMarkerName(selectedProfile ?? undefined));
  const locationLabel = [selectedProfile?.city, selectedProfile?.state]
    .filter(Boolean)
    .join(", ");
  const hasCars = selectedUserCars.length > 0;
  const primaryProfileCar =
    selectedUserCars.find((car) => car.is_primary) ??
    selectedUserCars[0] ??
    null;
  const publicProfileHeroUri =
    primaryProfileCar?.photo_url ?? selectedProfile?.photo_url ?? null;
  const socialEntries = [
    selectedProfile?.instagram_handle
      ? {
          key: "instagram",
          label: "Instagram",
          icon: "instagram",
          url: `https://instagram.com/${selectedProfile.instagram_handle.replace(/^@/, "")}`,
        }
      : null,
    selectedProfile?.tiktok_handle
      ? {
          key: "tiktok",
          label: "TikTok",
          icon: "music-note",
          url: `https://www.tiktok.com/@${selectedProfile.tiktok_handle.replace(/^@/, "")}`,
        }
      : null,
    selectedProfile?.twitter_handle
      ? {
          key: "twitter",
          label: "X",
          icon: "alpha-x",
          url: `https://x.com/${selectedProfile.twitter_handle.replace(/^@/, "")}`,
        }
      : null,
    selectedProfile?.snapchat_handle
      ? {
          key: "snapchat",
          label: "Snapchat",
          icon: "snapchat",
          url: `https://www.snapchat.com/add/${selectedProfile.snapchat_handle.replace(/^@/, "")}`,
        }
      : null,
  ].filter(
    (
      entry,
    ): entry is {
      key: string;
      label: string;
      icon: keyof typeof MaterialCommunityIcons.glyphMap;
      url: string;
    } => Boolean(entry) && selectedProfile?.is_active_premium === true,
  );

  return (
    <View style={{ flex: 1 }}>
      <MapView
        key={`map-${myUserId}-${sessionEpoch}`}
        ref={mapRef}
        style={StyleSheet.absoluteFill}
        provider={Platform.OS === "android" ? PROVIDER_GOOGLE : undefined}
        initialRegion={region}
        onMapReady={() => {
          if (identityRef.current !== renderIdentity) return;
          setMapReady(true);
          if (currentUserLocation && !hasRequestedMeetTarget && !hasUserMovedMapRef.current &&
              !selectedMeetIdRef.current && !selectedUserIdRef.current) {
            followMyLocationOnMap({ latitude: currentUserLocation.lat, longitude: currentUserLocation.lng });
          }
        }}
         onRegionChange={handleRegionChange}
         onRegionChangeComplete={handleRegionChangeComplete}
         onPanDrag={() => {
           if (identityRef.current !== renderIdentity || isProgrammaticCameraMoveRef.current) return;
           hasUserMovedMapRef.current = true;
         }}
       >
        <UserMarkerLayer
          userMarkerItems={userMarkerItems}
          profilesById={profilesById}
          effectiveMyUserId={effectiveMyUserId}
          clusterModeVersion={clusterModeVersion}
          onUserMarkerPress={handleMarkerPress}
        />

        {currentUserLocation && effectiveMyUserId ? (
          <UserMapMarker
            // MapKit can drop a sibling marker when the meet layer changes. Recreate
            // the own marker on each visibility transition so native state cannot go stale.
            key={`current-user-${effectiveMyUserId}-${sessionEpoch}-${meetMarkerRedrawVersion}-${mapReady ? "ready" : "pending"}`}
            identifier="current-user"
            coordinate={{
              latitude: currentUserLocation.lat,
              longitude: currentUserLocation.lng,
            }}
            centerOffset={{ x: 0, y: -32 }}
            zIndex={MY_USER_MARKER_Z_INDEX}
            avatar={getProfileMarkerAvatar(profilesById[effectiveMyUserId], effectiveMyUserId)}
            fresh={isFresh(currentUserLocation.updated_at, 2 * 60 * 1000)}
            onReady={() => {
              if (identityRef.current !== renderIdentity) return;
              setMyMarkerRendered(true);
            }}
            stopPropagation
          />
        ) : null}

        <MeetMarkerLayer
          showMeetPins={showMeetPins}
          meetMarkers={meetMarkers}
          selectedMeetId={selectedMeetId}
          meetMarkerRedrawVersion={meetMarkerRedrawVersion}
          meetMarkersTrackViewChanges={meetMarkersTrackViewChanges}
          onMeetMarkerPress={handleMeetMarkerPress}
        />

        <ClusterMarkerLayer
          clusterMarkerItems={clusterMarkerItems}
          profilesById={profilesById}
          currentUserLocation={currentUserLocation}
          clusterModeVersion={clusterModeVersion}
          onClusterMarkerPress={handleClusterMarkerPress}
        />
      </MapView>

      <Animated.View
        style={[
          styles.mapControlsContainer,
          { bottom: Animated.add(sheetHeightAnim, 16) },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Focus Me"
          onPress={focusMyLocation}
          style={({ pressed }) => [
            styles.mapControlButton,
            pressed && styles.mapControlButtonPressed,
          ]}
        >
          <MaterialCommunityIcons
            name="crosshairs-gps"
            size={30}
            color="#fff"
          />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            showMeetPins ? "Hide meet pins" : "Show meet pins"
          }
          accessibilityState={{ selected: showMeetPins }}
          onPress={toggleMeetMarkers}
          style={({ pressed }) => [
            styles.mapControlButton,
            showMeetPins
              ? styles.mapControlButtonActive
              : styles.mapControlButtonInactive,
            pressed && styles.mapControlButtonPressed,
          ]}
        >
          <MaterialCommunityIcons
            name="map-marker"
            size={34}
            color={showMeetPins ? "#ef4444" : "#8a8a8a"}
            style={showMeetPins ? undefined : styles.mapControlMeetIconInactive}
          />
        </Pressable>
      </Animated.View>

      {(showLocationOverlay || showMapDataOverlay || mapNotice ||
        (account?.userId === myUserId && accessScope === "sandbox")) && (
        <View
          style={{
            position: "absolute",
            top: 14,
            left: 14,
            right: 14,
            alignItems: "center",
          }}
        >
          <View
            style={{
              backgroundColor: "rgba(0,0,0,0.62)",
              borderRadius: 999,
              paddingHorizontal: 14,
              paddingVertical: 8,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
          >
            {(showLocationOverlay || showMapDataOverlay) && !mapNotice ? <ActivityIndicator size="small" color="#fff" /> : null}
            <Text style={{ color: "#fff", fontWeight: "600", flexShrink: 1 }}>
              {mapNotice || (showLocationOverlay
                 ? "Getting your location…"
                : showMapDataOverlay
                  ? hasMapContent ? "Updating map data..." : "Loading map data..."
                  : "Sandbox Premium is active. Meet visibility still follows account access.")}
            </Text>
            {locationError ? <Pressable accessibilityRole="button" onPress={() => setLocationRetry((value) => value + 1)}>
              <Text style={styles.mapNoticeAction}>{hasPermission === false ? "Try again" : "Retry GPS"}</Text>
            </Pressable> : null}
            {hasPermission === false ? <Pressable accessibilityRole="button" accessibilityLabel="Open location Settings" onPress={() => { void Linking.openSettings().catch(() => {}); }}>
              <Text style={styles.mapNoticeAction}>Settings</Text>
            </Pressable> : null}
          </View>
        </View>
      )}

      <Animated.View
        style={[styles.meetsSheetContainer, { height: sheetHeightAnim }]}
      >
        <View style={styles.meetsSheet} {...meetsSheetPanResponder.panHandlers}>
          <View style={styles.meetsSheetHandleWrap}>
            <View style={styles.meetsSheetHandle} />
          </View>
          {!selectedMeet ? (
            <View style={styles.meetsSearchBar}>
              <TextInput
                value={meetSearchQuery}
                onChangeText={setMeetSearchQuery}
                placeholder="Search upcoming meets"
                placeholderTextColor="#8a8a8a"
                style={styles.meetsSearchInput}
              />
              <View pointerEvents="none" style={styles.meetsSearchIconWrap}>
                <MaterialCommunityIcons
                  name="magnify"
                  style={styles.meetsSearchIcon}
                />
              </View>
            </View>
          ) : null}
          <ScrollView
            style={styles.meetsListScroll}
            contentContainerStyle={[
              styles.meetsListContent,
              selectedMeet && styles.meetsDetailSheetContent,
            ]}
            showsVerticalScrollIndicator={false}
          >
            {selectedMeet
              ? renderSelectedMeetDetails()
              : filteredMeetMarkers.map((meet) => {
                  const day = meet.start_time
                    ? new Date(meet.start_time)
                    : null;
                  const dateTop =
                    day && Number.isFinite(day.getTime())
                      ? String(day.getDate()).padStart(2, "0")
                      : "--";
                  const dateBottom =
                    day && Number.isFinite(day.getTime())
                      ? day
                          .toLocaleString(undefined, { month: "short" })
                          .toUpperCase()
                      : "TBD";
                  const meetTime = formatMeetRowTime(meet.start_time);
                  const rowStatus = getMeetRowStatusLabel(
                    meet.status,
                    meet.start_time,
                    meet.end_time,
                  );
                  const goingCount =
                    meetAttendeeSummaryByMeetId[meet.id]?.going ?? 0;
                  const interestedCount =
                    meetAttendeeSummaryByMeetId[meet.id]?.interested ?? 0;
                  return (
                    <Pressable
                      key={`sheet-meet-${meet.id}`}
                      onPress={() => {
                        setSelectedMeetId(meet.id);
                        if (mapRef.current) {
                          isProgrammaticCameraMoveRef.current = true;
                          mapRef.current.animateCamera({
                            center: {
                              latitude: meet.latitude,
                              longitude: meet.longitude,
                            },
                            zoom: 14,
                          });
                        }
                      }}
                      style={({ pressed }) => [
                        styles.meetRowCard,
                        pressed && { opacity: 0.88 },
                      ]}
                    >
                      <View style={styles.meetLeftColumn}>
                        <View style={styles.meetDateBlock}>
                          <Text style={styles.meetDateDay}>{dateTop}</Text>
                          <Text style={styles.meetDateMonth}>{dateBottom}</Text>
                        </View>
                        <Text numberOfLines={1} style={styles.meetDateTime}>
                          {meetTime}
                        </Text>
                      </View>
                      <View style={styles.meetRightColumn}>
                        <Text numberOfLines={2} style={styles.meetRowTitle}>
                          {meet.title || "Meet"}
                        </Text>
                        <Text numberOfLines={1} style={styles.meetRowMeta}>
                          {meet.location_name || meet.address || "Location TBD"}
                        </Text>
                        <View style={styles.meetActionsRow}>
                          <Text style={styles.meetActionText}>
                            ✓ {goingCount}
                          </Text>
                          <Text style={styles.meetActionDot}>◦</Text>
                          <Text style={styles.meetActionText}>
                            ◔ {interestedCount}
                          </Text>
                        </View>
                        <Text
                          numberOfLines={1}
                          style={styles.meetRowStatusText}
                        >
                          {rowStatus}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
          </ScrollView>
        </View>
      </Animated.View>

      <Modal
        animationType="fade"
        transparent
        visible={attendeeListOpen}
        onRequestClose={() => setAttendeeListOpen(false)}
      >
        <View style={styles.meetAttendeesModalBackdrop}>
          <View style={styles.meetAttendeesModalCard}>
            <View style={styles.meetAttendeesModalHeader}>
              <View style={styles.meetAttendeesModalTitleWrap}>
                <Text style={styles.meetAttendeesModalTitle}>Attendees</Text>
                <Text numberOfLines={1} style={styles.meetAttendeesModalSubtitle}>
                  {selectedMeet?.title || "Meet"}
                </Text>
              </View>
              <Pressable
                onPress={() => setAttendeeListOpen(false)}
                style={styles.meetAttendeesModalCloseButton}
                accessibilityRole="button"
                accessibilityLabel="Close attendees"
              >
                <MaterialCommunityIcons name="close" size={18} color="#fff" />
              </Pressable>
            </View>

            <View style={styles.meetAttendeesTabsRow}>
              {(["pending", "going", "interested"] as const).map((tab) => {
                const selected = attendeeListTab === tab;
                const count =
                  tab === "pending"
                    ? pendingMeetAttendeeCount
                    : selectedMeetAttendanceSummary[tab];
                return (
                  <Pressable
                    key={tab}
                    onPress={() => setAttendeeListTab(tab)}
                    style={[
                      styles.meetAttendeesTabButton,
                      selected && styles.meetAttendeesTabButtonActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.meetAttendeesTabText,
                        selected && styles.meetAttendeesTabTextActive,
                      ]}
                    >
                      {tab === "pending"
                        ? "Pending"
                        : tab === "going"
                          ? "Going"
                          : "Interested"} ({count})
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {attendeeListLoading ? (
              <View style={styles.meetAttendeesStateBlock}>
                <ActivityIndicator color="#fff" />
              </View>
            ) : attendeeListError ? (
              <Text style={styles.errorText}>{attendeeListError}</Text>
            ) : visibleMeetAttendees.length === 0 ? (
              <View style={styles.meetAttendeesStateBlock}>
                <Text style={styles.meetAttendeesEmptyText}>
                  No {attendeeListTab === "pending"
                    ? "pending"
                    : attendeeListTab === "going"
                      ? "going"
                      : "interested"} attendees yet.
                </Text>
              </View>
            ) : (
              <ScrollView
                style={styles.meetAttendeesListScroll}
                contentContainerStyle={styles.meetAttendeesListContent}
                showsVerticalScrollIndicator={false}
              >
                {visibleMeetAttendees.map((attendee) => {
                  const profile = attendee.profile;
                  const name = getProfileMarkerName(profile ?? undefined);
                  const avatar = getProfileMarkerAvatar(
                    profile ?? undefined,
                    attendee.userId,
                  );
                  const subtitle = profile?.username
                    ? `@${profile.username}`
                    : attendee.userId === myUserId
                      ? "You"
                      : "Cruizr member";

                  return (
                    <Pressable
                      key={`${attendee.status}-${attendee.userId}`}
                      onPress={() => {
                        setAttendeeListOpen(false);
                        if (attendee.userId === myUserId) {
                          setSelectedMeetId(null);
                          router.push("/profile");
                          return;
                        }
                        void handleMarkerPress(attendee.userId);
                      }}
                      style={({ pressed }) => [
                        styles.meetAttendeeRow,
                        pressed && { opacity: 0.84 },
                      ]}
                    >
                      {avatar.uri ? (
                        <Image
                          source={{ uri: avatar.uri }}
                          style={[
                            styles.meetAttendeeAvatar,
                            { borderColor: avatar.borderColor ?? colors.primary },
                          ]}
                          cachePolicy="memory-disk"
                        />
                      ) : (
                        <View
                          style={[
                            styles.meetAttendeeAvatar,
                            styles.meetAttendeeAvatarFallback,
                            { borderColor: avatar.borderColor ?? colors.primary },
                          ]}
                        >
                          <Text style={styles.meetAttendeeAvatarInitials}>
                            {avatar.initials}
                          </Text>
                        </View>
                      )}
                      <View style={styles.meetAttendeeTextWrap}>
                        <Text numberOfLines={1} style={styles.meetAttendeeName}>
                          {name}
                        </Text>
                        <Text numberOfLines={1} style={styles.meetAttendeeSubtitle}>
                          {subtitle}
                        </Text>
                      </View>
                      {isSelectedMeetOwner && attendee.status === "pending" ? (
                        <Pressable
                          onPress={(event) => {
                            event.stopPropagation();
                            void approveAttendee(attendee.userId);
                          }}
                          style={styles.meetAttendeeApproveButton}
                        >
                          <Text style={styles.meetAttendeeApproveText}>Approve</Text>
                        </Pressable>
                      ) : isSelectedMeetOwner ? (
                        <Pressable
                          onPress={(event) => {
                            event.stopPropagation();
                            removeAttendee(attendee.userId);
                          }}
                          style={styles.meetAttendeeRemoveButton}
                        >
                          <Text style={styles.meetAttendeeRemoveText}>Remove</Text>
                        </Pressable>
                      ) : null}
                      <MaterialCommunityIcons
                        name="chevron-right"
                        size={21}
                        color="#777"
                      />
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>
      <Modal
        animationType="fade"
        transparent
        visible={inviteFriendsOpen}
        onRequestClose={() => setInviteFriendsOpen(false)}
      >
        <View style={styles.meetAttendeesModalBackdrop}>
          <View style={styles.meetAttendeesModalCard}>
            <View style={styles.meetAttendeesModalHeader}>
              <Text style={styles.meetAttendeesModalTitle}>Invite friends</Text>
              <Pressable
                onPress={() => setInviteFriendsOpen(false)}
                style={styles.meetAttendeesModalCloseButton}
              >
                <MaterialCommunityIcons name="close" size={18} color="#fff" />
              </Pressable>
            </View>
            {friendIds.length === 0 ? (
              <Text style={styles.meetAttendeesEmptyText}>
                Add friends first, or share an invite link.
              </Text>
            ) : (
              <ScrollView>
                {friendIds.map((friendId) => {
                  const profile = profilesById[friendId];
                  const name = getProfileMarkerName(profile);
                  return (
                    <Pressable
                      key={friendId}
                      onPress={() => void inviteFriendToMeet(friendId)}
                      disabled={inviteFriendId === friendId}
                      style={styles.meetAttendeeRow}
                    >
                      <View style={styles.meetAttendeeTextWrap}>
                        <Text style={styles.meetAttendeeName}>{name}</Text>
                        <Text style={styles.meetAttendeeSubtitle}>
                          {profile?.username ? `@${profile.username}` : "Friend"}
                        </Text>
                      </View>
                      {inviteFriendId === friendId ? (
                        <ActivityIndicator color="#fff" size="small" />
                      ) : (
                        <MaterialCommunityIcons
                          name="send-outline"
                          size={19}
                          color={colors.primary}
                        />
                      )}
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>
      <Modal
        animationType="fade"
        transparent
        visible={Boolean(reportTarget)}
        onRequestClose={closeReportModal}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          keyboardVerticalOffset={Platform.OS === "ios" ? 12 : 0}
          style={{ flex: 1 }}
        >
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              flexGrow: 1,
              justifyContent: "center",
              padding: 20,
            }}
          >
          <View
            style={{
              backgroundColor: "#151515",
              borderRadius: 16,
              padding: 18,
              borderWidth: 1,
              borderColor: "rgba(255,255,255,0.12)",
            }}
          >
            <Text style={{ color: "#fff", fontSize: 19, fontWeight: "800" }}>
              Report {reportTarget?.type === "meet" ? "meet" : "user"}
            </Text>
            <Text style={{ color: "#aaa", marginTop: 6 }} numberOfLines={2}>
              {reportTarget?.name}
            </Text>
            <Text style={{ color: "#ddd", marginTop: 18, fontWeight: "700" }}>
              What is the issue?
            </Text>
            <View style={{ marginTop: 8, gap: 7 }}>
              {REPORT_REASONS.map((reason) => {
                const selected = reportReason === reason.value;
                return (
                  <Pressable
                    key={reason.value}
                    onPress={() => setReportReason(reason.value)}
                    style={{
                      borderRadius: 9,
                      borderWidth: 1,
                      borderColor: selected ? "#ef4444" : "#3b3b3b",
                      backgroundColor: selected
                        ? "rgba(239,68,68,0.16)"
                        : "#202020",
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                    }}
                  >
                    <Text style={{ color: "#fff" }}>{reason.label}</Text>
                  </Pressable>
                );
              })}
            </View>
            <TextInput
              value={reportDetails}
              onChangeText={setReportDetails}
              placeholder="Additional details (optional)"
              placeholderTextColor="#777"
              multiline
              maxLength={1000}
              style={{
                minHeight: 78,
                marginTop: 12,
                borderRadius: 9,
                borderWidth: 1,
                borderColor: "#3b3b3b",
                backgroundColor: "#202020",
                color: "#fff",
                padding: 11,
                textAlignVertical: "top",
              }}
            />
            <View style={{ flexDirection: "row", gap: 10, marginTop: 14 }}>
              <Pressable
                onPress={closeReportModal}
                disabled={reportSubmitting}
                style={{
                  flex: 1,
                  minHeight: 44,
                  borderRadius: 9,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: "#333",
                }}
              >
                <Text style={{ color: "#fff", fontWeight: "700" }}>Cancel</Text>
              </Pressable>
              <Pressable
                onPress={() => void submitReport()}
                disabled={reportSubmitting}
                style={{
                  flex: 1,
                  minHeight: 44,
                  borderRadius: 9,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: "#ef4444",
                  opacity: reportSubmitting ? 0.7 : 1,
                }}
              >
                {reportSubmitting ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={{ color: "#fff", fontWeight: "800" }}>
                    Submit report
                  </Text>
                )}
              </Pressable>
            </View>
          </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>
      {selectedUserId && !selectedMeetId && (
        <View style={styles.publicProfileOverlay}>
          <View
            style={[
              styles.publicProfileFullCard,
              selectedProfile?.is_active_premium &&
              selectedProfile?.accent_color
                ? { borderColor: selectedProfile.accent_color }
                : null,
            ]}
          >
            <ScrollView
              style={styles.publicProfileFullScroll}
              contentContainerStyle={styles.publicProfileFullContent}
              showsVerticalScrollIndicator={false}
            >
              <View style={styles.publicProfileHero}>
                {publicProfileHeroUri ? (
                  <Image
                    source={{ uri: publicProfileHeroUri }}
                    style={styles.publicProfileHeroImage}
                    cachePolicy="memory-disk"
                  />
                ) : null}
                <View style={styles.publicProfileHeroScrim} />
                <Pressable
                  onPress={closeProfileCard}
                  style={styles.publicProfileCloseButton}
                >
                  <MaterialCommunityIcons name="close" size={22} color="#fff" />
                </Pressable>
              </View>

              <View style={styles.publicProfileHeaderBlock}>
                {selectedProfile?.photo_url ? (
                  <Image
                    source={{ uri: selectedProfile.photo_url }}
                    style={[
                      styles.publicProfileAvatar,
                      selectedProfile?.is_active_premium &&
                      selectedProfile?.accent_color
                        ? { borderColor: selectedProfile.accent_color }
                        : null,
                    ]}
                    cachePolicy="memory-disk"
                  />
                ) : (
                  <View
                    style={[
                      styles.publicProfileAvatar,
                      styles.publicProfileAvatarFallback,
                      selectedProfile?.is_active_premium &&
                      selectedProfile?.accent_color
                        ? { borderColor: selectedProfile.accent_color }
                        : null,
                    ]}
                  >
                    <Text style={styles.publicProfileAvatarInitials}>
                      {initials}
                    </Text>
                  </View>
                )}

                <View style={styles.publicProfileIdentityRow}>
                  <View style={styles.publicProfileNameWrap}>
                    <View style={styles.profileNameRow}>
                      <Text style={styles.publicProfileName}>
                        {displayName}
                      </Text>
                      {selectedProfile?.is_active_premium ? (
                        <View style={styles.premiumBadge}>
                          <Text style={styles.premiumBadgeText}>PREMIUM</Text>
                        </View>
                      ) : null}
                    </View>
                    {selectedProfile?.username ? (
                      <Text style={styles.publicProfileUsername}>
                        @{selectedProfile.username}
                      </Text>
                    ) : null}
                    {locationLabel ? (
                      <Text style={styles.publicProfileMeta}>
                        {locationLabel}
                      </Text>
                    ) : null}
                    {locationsById[selectedUserId]?.updated_at ? (
                      <Text style={styles.publicProfileMeta}>
                        Last seen{" "}
                        {formatLastSeen(
                          locationsById[selectedUserId]?.updated_at,
                        )}
                      </Text>
                    ) : null}
                  </View>
                  {selectedUserId !== myUserId ? (
                    <View style={{ position: "relative" }}>
                      <Pressable
                        onPress={() => setProfileActionsOpen((open) => !open)}
                        style={({ pressed }) => [
                          {
                            width: 38,
                            height: 38,
                            borderRadius: 19,
                            alignItems: "center",
                            justifyContent: "center",
                            backgroundColor: "rgba(255,255,255,0.1)",
                          },
                          pressed && { opacity: 0.75 },
                        ]}
                        accessibilityRole="button"
                        accessibilityLabel="Profile actions"
                        accessibilityState={{ expanded: profileActionsOpen }}
                      >
                        <MaterialCommunityIcons
                          name="dots-vertical"
                          size={22}
                          color="#fff"
                        />
                      </Pressable>
                      {profileActionsOpen ? (
                        <View
                          style={{
                            position: "absolute",
                            top: 44,
                            right: 0,
                            width: 150,
                            zIndex: 100,
                            elevation: 10,
                            padding: 5,
                            borderRadius: 10,
                            backgroundColor: "#202020",
                            borderWidth: 1,
                            borderColor: "rgba(255,255,255,0.14)",
                          }}
                        >
                          <Pressable
                            onPress={() => {
                              setProfileActionsOpen(false);
                              toggleBlockUser();
                            }}
                            disabled={blockActionLoading || profileLoading}
                            style={({ pressed }) => [
                              {
                                minHeight: 40,
                                paddingHorizontal: 10,
                                borderRadius: 7,
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 8,
                              },
                              pressed && { backgroundColor: "#333" },
                            ]}
                          >
                            <MaterialCommunityIcons
                              name={
                                blockedUserIds.includes(selectedUserId)
                                  ? "account-check"
                                  : "account-cancel"
                              }
                              size={18}
                              color="#fff"
                            />
                            <Text style={styles.friendBtnText}>
                              {blockedUserIds.includes(selectedUserId)
                                ? "Unblock"
                                : "Block"}
                            </Text>
                          </Pressable>
                          <Pressable
                            onPress={() => {
                              setProfileActionsOpen(false);
                              openReportModal({
                                type: "user",
                                id: selectedUserId,
                                name: displayName,
                              });
                            }}
                            disabled={blockActionLoading || profileLoading}
                            style={({ pressed }) => [
                              {
                                minHeight: 40,
                                paddingHorizontal: 10,
                                borderRadius: 7,
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 8,
                              },
                              pressed && { backgroundColor: "#333" },
                            ]}
                          >
                            <MaterialCommunityIcons
                              name="flag-outline"
                              size={18}
                              color="#fff"
                            />
                            <Text style={styles.friendBtnText}>Report</Text>
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>

                {socialEntries.length > 0 ? (
                  <View style={styles.publicProfileSocialRow}>
                    {socialEntries.map((social) => (
                      <Pressable
                        key={social.key}
                        onPress={() => ExpoLinking.openURL(social.url)}
                        style={({ pressed }) => [
                          styles.publicProfileSocialButton,
                          pressed && { opacity: 0.82 },
                        ]}
                        accessibilityLabel={social.label}
                      >
                        <MaterialCommunityIcons
                          name={social.icon}
                          size={19}
                          color="#fff"
                        />
                      </Pressable>
                    ))}
                  </View>
                ) : null}

                {selectedProfile?.bio ? (
                  <Text style={styles.publicProfileBio}>
                    {selectedProfile.bio}
                  </Text>
                ) : (
                  <Text style={styles.publicProfileMutedText}>
                    No bio added.
                  </Text>
                )}

                {profileLoading ? (
                  <View style={styles.publicProfileLoadingRow}>
                    <ActivityIndicator color="#fff" />
                  </View>
                ) : null}
                {profileError ? (
                  <Text style={styles.errorText}>{profileError}</Text>
                ) : null}

                {selectedUserId !== myUserId ? (
                  <View style={styles.publicProfileActionRow}>
                    {friendRelationshipState !== "friends" ? (
                      <Pressable
                        onPress={
                          friendRelationshipState === "none"
                            ? sendFriendRequest
                            : undefined
                        }
                        disabled={
                          sendingRequest ||
                          !!profileError ||
                          profileLoading ||
                          friendRelationshipState !== "none"
                        }
                        style={({ pressed }) => [
                          styles.publicProfileFriendButton,
                          friendRelationshipState !== "none" &&
                            styles.friendBtnDisabled,
                          (pressed || sendingRequest) && { opacity: 0.8 },
                        ]}
                      >
                        {sendingRequest ? (
                          <ActivityIndicator color="#fff" />
                        ) : (
                          <>
                            <MaterialCommunityIcons
                              name={
                                friendRelationshipState === "request_sent"
                                  ? "clock-check-outline"
                                  : friendRelationshipState ===
                                      "request_received"
                                    ? "account-clock-outline"
                                    : "account-plus"
                              }
                              size={18}
                              color="#fff"
                            />
                            <Text style={styles.friendBtnText}>
                              {friendRelationshipState === "request_sent"
                                ? "Request Sent"
                                : friendRelationshipState === "request_received"
                                  ? "Respond"
                                  : "Send Friend Request"}
                            </Text>
                          </>
                        )}
                      </Pressable>
                    ) : (
                      <View style={styles.publicProfileFriendBadge}>
                        <MaterialCommunityIcons
                          name="account-check"
                          size={18}
                          color="#fff"
                        />
                        <Text style={styles.friendBadgeText}>Friends</Text>
                      </View>
                    )}
                  </View>
                ) : null}
              </View>

              <View style={styles.publicProfileTabsRow}>
                <View style={styles.publicProfileTabActive}>
                  <MaterialCommunityIcons
                    name="car-sports"
                    size={19}
                    color="#ef4444"
                  />
                  <Text style={styles.publicProfileTabActiveText}>Cars</Text>
                </View>
                <View style={styles.publicProfileTab}>
                  <MaterialCommunityIcons
                    name="calendar-blank-outline"
                    size={19}
                    color="#bcbcbc"
                  />
                  <Text style={styles.publicProfileTabText}>Meets</Text>
                </View>
              </View>

              <View style={styles.publicProfileCarsList}>
                {carsLoading ? (
                  <View style={styles.publicProfileLoadingRow}>
                    <ActivityIndicator color="#fff" />
                  </View>
                ) : !hasCars ? (
                  <Text style={styles.publicProfileMutedText}>
                    No cars listed.
                  </Text>
                ) : (
                  selectedUserCars.map((car) => {
                    const title = [car.year, car.make, car.model]
                      .filter(Boolean)
                      .join(" ");
                    const subtitle = [car.color, car.trim]
                      .filter(Boolean)
                      .join(" � ");
                    return (
                      <View key={car.id} style={styles.publicProfileCarCard}>
                        {car.photo_url ? (
                          <Image
                            source={{ uri: car.photo_url }}
                            style={styles.publicProfileCarImage}
                            cachePolicy="memory-disk"
                          />
                        ) : (
                          <View
                            style={[
                              styles.publicProfileCarImage,
                              styles.carPhotoFallback,
                            ]}
                          >
                            <Text style={styles.carPhotoFallbackText}>
                              No Photo
                            </Text>
                          </View>
                        )}
                        <View style={styles.publicProfileCarBody}>
                          <View style={styles.carNameRow}>
                            <Text style={styles.publicProfileCarTitle}>
                              {title || "Unknown car"}
                            </Text>
                            {car.is_primary ? (
                              <Text style={styles.primaryTag}>Primary</Text>
                            ) : null}
                          </View>
                          {subtitle ? (
                            <Text style={styles.publicProfileCarMeta}>
                              {subtitle}
                            </Text>
                          ) : null}
                          {car.description ? (
                            <Text style={styles.publicProfileCarDescription}>
                              {car.description}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                    );
                  })
                )}
              </View>
            </ScrollView>
          </View>
        </View>
      )}
    </View>
  );
}
