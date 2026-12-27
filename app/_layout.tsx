import { MapDataProvider, useMapData } from "@/components/MapDataProvider";
import { UserAccountProvider, useUserAccount } from "@/components/UserAccountProvider";
import { Animated, AppState, Easing, Pressable, Text, View, useWindowDimensions } from "react-native";
import * as Notifications from "expo-notifications";
import { Tabs, router } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";

import { Ionicons, MaterialCommunityIcons } from "@expo/vector-icons";
import NotificationsOverlay from "../components/NotificationsOverlay";
import { colors } from "../styles/themes";
import styles from "../styles/homestyles";
import { supabase } from "../database/supabase";
import { ensureProfileAndMembershipExists } from "@/utils/profileReadiness";
import { syncLocationTrackingAccount } from "@/features/location/locationTracking";
import {
  registerForPushNotifications,
  syncPushNotificationAccount,
} from "@/features/notifications/pushNotifications";

const ROUTED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FriendRequestProfile = {
  id: string;
  username: string | null;
  display_name: string | null;
  photo_url: string | null;
};

export type FriendRequest = {
  id: string;
  from_user_id: string;
  to_user_id: string;
  status: string;
  created_at: string;
  requester_profile?: FriendRequestProfile | null;
};

export type MeetInvitationNotification = {
  id: string;
  title: string;
  body: string;
  created_at: string;
  meet_id: string;
};

function StartupSplash() {
  const { width } = useWindowDimensions();
  const carProgress = useRef(new Animated.Value(0)).current;
  const titleOpacity = useRef(new Animated.Value(0)).current;
  const titleTranslateY = useRef(new Animated.Value(8)).current;

  useEffect(() => {
    const animation = Animated.loop(
      Animated.sequence([
        Animated.parallel([
          Animated.timing(carProgress, {
            toValue: 1,
            duration: 1350,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }),
          Animated.sequence([
            Animated.delay(620),
            Animated.parallel([
              Animated.timing(titleOpacity, {
                toValue: 1,
                duration: 360,
                easing: Easing.out(Easing.quad),
                useNativeDriver: true,
              }),
              Animated.timing(titleTranslateY, {
                toValue: 0,
                duration: 360,
                easing: Easing.out(Easing.quad),
                useNativeDriver: true,
              }),
            ]),
          ]),
        ]),
        Animated.delay(620),
        Animated.parallel([
          Animated.timing(titleOpacity, {
            toValue: 0,
            duration: 180,
            easing: Easing.in(Easing.quad),
            useNativeDriver: true,
          }),
          Animated.timing(titleTranslateY, {
            toValue: 8,
            duration: 180,
            easing: Easing.in(Easing.quad),
            useNativeDriver: true,
          }),
        ]),
        Animated.timing(carProgress, {
          toValue: 0,
          duration: 0,
          useNativeDriver: true,
        }),
      ]),
    );

    animation.start();

    return () => {
      animation.stop();
    };
  }, [carProgress, titleOpacity, titleTranslateY]);

  const carTranslateX = carProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [-width * 0.58, width * 0.58],
  });

  return (
    <View style={styles.startupOverlay}>
      <View style={styles.startupAnimationStage}>
        <View style={styles.startupRoadLine} />
        <Animated.View
          style={[
            styles.startupCar,
            { transform: [{ translateX: carTranslateX }] },
          ]}
        >
          <MaterialCommunityIcons
            name="car-sports"
            size={70}
            color={colors.primary}
          />
        </Animated.View>
      </View>
      <Animated.Text
        style={[
          styles.startupWordmark,
          {
            opacity: titleOpacity,
            transform: [{ translateY: titleTranslateY }],
          },
        ]}
      >
        Cruizr
      </Animated.Text>
    </View>
  );
}
function RootLayoutInner() {
  const { refresh, authHydrated: authChecked, sessionEpoch,
    myUserId: userId, myEmail: authedEmail } = useMapData();
  const { hydrated: accountHydrated } = useUserAccount();


  const [readyEpoch, setReadyEpoch] = useState<number | null>(null);
  const identityEpochRef = useRef<number | null>(sessionEpoch);
  identityEpochRef.current = sessionEpoch;
  const syncedIdentity = useRef<{ userId: string | null; epoch: number } | null>(null);
  // Fence existing async work immediately, but preserve persisted consent until auth hydrates.
  if (authChecked && (syncedIdentity.current?.userId !== userId || syncedIdentity.current?.epoch !== sessionEpoch)) {
    syncPushNotificationAccount(userId, String(sessionEpoch));
    syncLocationTrackingAccount(userId, sessionEpoch);
    syncedIdentity.current = { userId, epoch: sessionEpoch };
  }
  const emailRef = useRef(authedEmail);
  emailRef.current = authedEmail;
  const [moderator, setModerator] = useState({ epoch: sessionEpoch, allowed: false });
  const handledResponses = useRef(new Set<string>());

  useEffect(() => {
    identityEpochRef.current = sessionEpoch;
    return () => { identityEpochRef.current = null; };
  }, [sessionEpoch]);

  const [pendingRequests, setPendingRequests] = useState<FriendRequest[]>([]);
  const [meetInvitations, setMeetInvitations] = useState<MeetInvitationNotification[]>([]);
  const [pendingCount, setPendingCount] = useState<number>(0);

  const [notifOpen, setNotifOpen] = useState(false);
  const [notifLoading, setNotifLoading] = useState(false);
  const [notifError, setNotifError] = useState<string | null>(null);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [inboxEpoch, setInboxEpoch] = useState(sessionEpoch);

  useEffect(() => {
    setPendingRequests([]);
    setMeetInvitations([]);
    setPendingCount(0);
    setNotifOpen(false);
    setNotifLoading(false);
    setNotifError(null);
    setActionLoadingId(null);
    setInboxEpoch(sessionEpoch);
  }, [sessionEpoch]);

  const ensureProfileAndMembership = useCallback(async (uid: string, email?: string | null) => {
    try {
      await ensureProfileAndMembershipExists(uid, email);
    } catch (error: any) {
      console.warn("ensure profile/membership exists error:", error?.message ?? error);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    if (!authChecked || !userId) {
      setModerator({ epoch: sessionEpoch, allowed: false });
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      try {
        const { data, error } = await supabase.rpc("is_moderator");
        if (!cancelled && identityEpochRef.current === sessionEpoch) {
          setModerator({ epoch: sessionEpoch, allowed: !error && data === true });
        }
      } catch {
        if (!cancelled && identityEpochRef.current === sessionEpoch) {
          setModerator({ epoch: sessionEpoch, allowed: false });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authChecked, userId, sessionEpoch]);

  // Fetch pending requests list + count
  const fetchPendingRequests = useCallback(async () => {
    const epoch = sessionEpoch;
    if (identityEpochRef.current !== epoch) return;
    if (!userId) {
      setPendingRequests([]);
      setMeetInvitations([]);
      setPendingCount(0);
      return;
    }

    setNotifLoading(true);
    setNotifError(null);

    try {
      const [{ data, error }, { data: invitationRows, error: invitationError }] =
        await Promise.all([
          supabase
            .from("friend_requests")
            .select("*")
            .eq("to_user_id", userId)
            .eq("status", "pending")
            .order("created_at", { ascending: false }),
          supabase
            .from("notification_events")
            .select("id, title, body, created_at, data")
            .eq("recipient_user_id", userId)
            .eq("notification_type", "meet_invitation")
            .is("read_at", null)
            .order("created_at", { ascending: false }),
        ]);

      if (identityEpochRef.current !== epoch) return;
      const invitationNotifications = invitationError
        ? []
        : (invitationRows ?? [])
            .map((row: any) => ({
              id: row.id,
              title: row.title,
              body: row.body,
              created_at: row.created_at,
              meet_id: row.data?.meet_id,
            }))
            .filter((row) => Boolean(row.meet_id)) as MeetInvitationNotification[];
      setMeetInvitations(invitationNotifications);

      if (error) {
        setNotifError(error.message);
        setPendingRequests([]);
        setPendingCount(invitationNotifications.length);
      } else {
        const list = (data ?? []) as FriendRequest[];
        const requesterIds = Array.from(
          new Set(list.map((request) => request.from_user_id).filter(Boolean)),
        );
        let profilesByRequesterId: Record<string, FriendRequestProfile> = {};

        if (requesterIds.length > 0) {
          const { data: profileRows, error: profileError } = await supabase
            .from("profiles")
            .select("id, username, display_name, photo_url")
            .in("id", requesterIds);

          if (identityEpochRef.current !== epoch) return;
          if (profileError) {
            setNotifError(profileError.message);
          } else {
            profilesByRequesterId = ((profileRows ?? []) as FriendRequestProfile[]).reduce<
              Record<string, FriendRequestProfile>
            >((acc, profile) => {
              acc[profile.id] = profile;
              return acc;
            }, {});
          }
        }

        const enrichedList = list.map((request) => ({
          ...request,
          requester_profile: profilesByRequesterId[request.from_user_id] ?? null,
        }));

        setPendingRequests(enrichedList);
        setPendingCount(enrichedList.length + invitationNotifications.length);
      }
    } catch (error: any) {
      if (identityEpochRef.current === epoch) {
        setNotifError(error?.message ?? "Unable to load notifications.");
      }
    } finally {
      if (identityEpochRef.current === epoch) setNotifLoading(false);
    }
  }, [userId, sessionEpoch]);

  async function respondToMeetInvitation(
    meetId: string,
    status: "accepted" | "declined",
  ) {
    const epoch = sessionEpoch;
    if (!userId || identityEpochRef.current !== epoch) return;
    try {
      const { error } = await supabase.rpc("respond_meet_invitation", {
        p_meet_id: meetId,
        p_status: status,
      });
      if (identityEpochRef.current !== epoch) return;
      if (error) {
        setNotifError(error.message);
        return;
      }
      setMeetInvitations((current) => current.filter((item) => item.meet_id !== meetId));
      setPendingCount((count) => Math.max(0, count - 1));
      if (status === "accepted") {
        setNotifOpen(false);
        router.navigate({ pathname: "/map", params: { focusMeetId: meetId } });
      }
    } catch (error: any) {
      if (identityEpochRef.current === epoch) setNotifError(error?.message ?? "Unable to respond to invitation.");
    }
  }

  useEffect(() => {
    if (!authChecked || !userId) return;
    let cancelled = false;
    let inFlight = false;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previousState = AppState.currentState;
    const current = () => !cancelled && identityEpochRef.current === sessionEpoch;
    const delays = [1000, 3000, 10000];

    async function register() {
      if (!current() || inFlight) return;
      inFlight = true;
      try {
        await registerForPushNotifications(userId!);
      } catch (error: any) {
        if (current()) {
          console.warn("Push notification registration failed:", error?.message ?? error);
          if (retry < delays.length) timer = setTimeout(() => { void register(); }, delays[retry++]);
        }
      } finally {
        inFlight = false;
      }
    }

    void register();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && previousState !== "active" && current()) {
        clearTimeout(timer);
        retry = 0;
        void register();
      }
      previousState = state;
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      subscription.remove();
    };
  }, [authChecked, userId, sessionEpoch]);

  useEffect(() => {
    if (!authChecked) return;
    let cancelled = false;
    function handleResponse(response: Notifications.NotificationResponse) {
      if (cancelled || identityEpochRef.current !== sessionEpoch) return;
      const { identifier, content } = response.notification.request;
      if (handledResponses.current.has(identifier)) return;
      handledResponses.current.add(identifier);
      try {
        const data = content.data;
        // Legacy payloads without an explicit recipient intentionally fail closed.
        if (!userId || !data || data.recipient_user_id !== userId) return;

        if (data.appeal === true) {
          router.push("/appeal");
        } else if (data.meet_id !== undefined) {
          if (typeof data.meet_id !== "string" || !ROUTED_UUID.test(data.meet_id)) return;
          router.navigate({
            pathname: "/map",
            params: { focusMeetId: data.meet_id },
          });
        } else if (data.user_id !== undefined) {
          if (typeof data.user_id !== "string" || !ROUTED_UUID.test(data.user_id)) return;
          router.navigate({
            pathname: "/map",
            params: { focusUserId: data.user_id },
          });
        } else {
          setNotifOpen(true);
          void fetchPendingRequests();
        }
      } finally {
        void Notifications.clearLastNotificationResponseAsync().catch((error) => {
          console.warn("Unable to clear notification response:", error);
        });
      }
    }
    const responseSubscription = Notifications.addNotificationResponseReceivedListener(handleResponse);
    void Notifications.getLastNotificationResponseAsync().then((response) => {
      if (response) handleResponse(response);
    }).catch((error) => {
      console.warn("Unable to read notification response:", error);
    });

    return () => {
      cancelled = true;
      responseSubscription.remove();
    };
  }, [authChecked, userId, fetchPendingRequests, sessionEpoch]);

  // Only an identity transition restarts startup. GPS/marker layout belongs to MapScreen.
  useEffect(() => {
    let cancelled = false;
    if (!authChecked || !accountHydrated) return;
    const epoch = sessionEpoch;
    const finish = () => {
      if (!cancelled && identityEpochRef.current === epoch) setReadyEpoch(epoch);
    };
    // Offline or stalled requests must not hide every tab indefinitely.
    const timeout = setTimeout(finish, 8000);

    async function bootstrapInitialAppData() {
      try {
        if (!userId) {
          await refresh(null);
          return;
        }
        await ensureProfileAndMembership(userId, emailRef.current);
        if (cancelled || identityEpochRef.current !== epoch) return;
        await Promise.all([fetchPendingRequests(), refresh(userId)]);
      } catch (error: unknown) {
        if (!cancelled && identityEpochRef.current === epoch) {
          console.warn("App startup refresh failed:", error);
        }
      } finally {
        finish();
        clearTimeout(timeout);
      }
    }

    void bootstrapInitialAppData();

    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [accountHydrated, authChecked, sessionEpoch, userId, fetchPendingRequests, refresh, ensureProfileAndMembership]);

  // Realtime updates for friend requests
  useEffect(() => {
    if (!userId) return;

    const channel = supabase
      .channel("friend-requests-inbox")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "friend_requests" },
        (payload) => {
          const row = payload.new as FriendRequest;
          if (row.to_user_id !== userId) return;
          void fetchPendingRequests();
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [userId, fetchPendingRequests]);

  useEffect(() => {
    if (!userId) return;

    const channel = supabase
      .channel("notification-events-inbox")
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "notification_events",
          filter: `recipient_user_id=eq.${userId}`,
        },
        () => {
          void fetchPendingRequests();
        },
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [userId, fetchPendingRequests]);


  function openNotifications() {
    if (!userId || identityEpochRef.current !== sessionEpoch) return;
    setNotifOpen(true);
    void fetchPendingRequests();
  }

  function keepSignedOutUserOnMap() {
    router.replace("/map");
  }

  function closeNotifications() {
    setNotifOpen(false);
    setNotifError(null);
  }

  function openRequesterProfile(requesterId: string) {
    if (!userId || identityEpochRef.current !== sessionEpoch) return;
    setNotifOpen(false);
    setNotifError(null);
    router.navigate({
      pathname: "/map",
      params: { focusUserId: requesterId },
    });
  }

  async function handleRespond(
    requestId: string,
    newStatus: "accepted" | "rejected"
  ) {
    const epoch = sessionEpoch;
    if (!userId || identityEpochRef.current !== epoch) return;
    setActionLoadingId(requestId);
    setNotifError(null);

    try {
      const rpcName =
        newStatus === "accepted"
          ? "accept_friend_request"
          : "reject_friend_request";

      const { error } = await supabase.rpc(rpcName, {
        p_request_id: requestId,
      });
      if (identityEpochRef.current !== epoch) return;

      if (error) {
        setNotifError(error.message);
        return;
      }

      setPendingRequests((prev) => prev.filter((r) => r.id !== requestId));
      setPendingCount((prev) => Math.max(0, prev - 1));

      // Refresh map caches so accepted friend appears immediately
      // @ts-ignore
      await refresh(userId);
    } catch (error: any) {
      if (identityEpochRef.current === epoch) setNotifError(error?.message ?? "Unable to respond to request.");
    } finally {
      if (identityEpochRef.current === epoch) setActionLoadingId(null);
    }
  }

  // Hide the previous inbox on the transition render, before reset effects run.
  const inboxCurrent = inboxEpoch === sessionEpoch;
  const visiblePendingCount = inboxCurrent ? pendingCount : 0;

  return (
    <View style={{ flex: 1, backgroundColor: colors.black }}>
      {/* Header stays on top */}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Cruizr</Text>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          {authChecked && moderator.epoch === sessionEpoch && moderator.allowed && (
            <Pressable
              onPress={() => router.push("/admin")}
              style={styles.notifButton}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Open moderation queue"
            >
              <MaterialCommunityIcons
                name="shield-check-outline"
                size={24}
                color={colors.primary}
              />
            </Pressable>
          )}
          {authedEmail && (
            <Pressable
              testID="open-notifications"
              accessibilityRole="button"
              accessibilityLabel="Open notifications"
              onPress={openNotifications}
              style={styles.notifButton}
              hitSlop={8}
            >
              <Ionicons
                name="notifications-outline"
                size={24}
                color={colors.primary}
              />
              {visiblePendingCount > 0 && (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>
                    {visiblePendingCount > 9 ? "9+" : visiblePendingCount}
                  </Text>
                </View>
              )}
            </Pressable>
          )}
        </View>
      </View>

      <View style={{ flex: 1, backgroundColor: colors.black }}>
        <Tabs
          initialRouteName="map"
          screenOptions={({ route }) => ({
            headerShown: false,
            tabBarActiveTintColor: colors.primary,
            tabBarInactiveTintColor: colors.offwhite,
            tabBarStyle: {
              backgroundColor: colors.black,
              borderTopColor: colors.gunmetal,
              borderTopWidth: 1,
            },
            sceneStyle: {
              backgroundColor: colors.black,
            },
            tabBarIcon: ({ color, size }) => {
              const name =
                route.name === "map"
                  ? "map"
                  : route.name === "create"
                  ? "add-circle"
                  : "person";
              return <Ionicons name={name as any} size={size} color={color} />;
            },
          })}
        >
          <Tabs.Screen name="map" options={{ title: "Map", tabBarLabel: "Map" }} />
          <Tabs.Screen
            name="create"
            options={{
              title: "Create",
              tabBarLabel: "Create",
              tabBarItemStyle: !userId ? { opacity: 0.45 } : undefined,
            }}
            listeners={{
              tabPress: (event) => {
                if (userId) return;
                event.preventDefault();
                keepSignedOutUserOnMap();
              },
            }}
          />
          <Tabs.Screen name="index" options={{ href: null }} />
          <Tabs.Screen name="auth" options={{ href: null, title: "Sign In" }} />
          <Tabs.Screen name="admin" options={{ href: null, title: "Moderation" }} />
          <Tabs.Screen name="appeal" options={{ href: null, title: "Appeal" }} />
          <Tabs.Screen name="reset-password" options={{ href: null, title: "Reset Password" }} />
          <Tabs.Screen name="legal" options={{ href: null, title: "Legal" }} />

          <Tabs.Screen
            name="profile"
            options={{
              title: "Profile",
              tabBarLabel: "Profile",
              tabBarItemStyle: !userId ? { opacity: 0.45 } : undefined,
            }}
            listeners={{
              tabPress: (event) => {
                if (userId) return;
                event.preventDefault();
                keepSignedOutUserOnMap();
              },
            }}
          />
          <Tabs.Screen
            name="edit-profile"
            options={{ href: null, title: "Edit Profile" }}
          />
          <Tabs.Screen
            name="edit-meet"
            options={{ href: null, title: "Edit Meet" }}
          />
        </Tabs>

      <NotificationsOverlay
          open={inboxCurrent && notifOpen}
          onClose={closeNotifications}
        pendingRequests={inboxCurrent ? pendingRequests : []}
        meetInvitations={inboxCurrent ? meetInvitations : []}
          loading={inboxCurrent && notifLoading}
          error={inboxCurrent ? notifError : null}
          actionLoadingId={inboxCurrent ? actionLoadingId : null}
          onRespond={handleRespond}
        onOpenProfile={openRequesterProfile}
        onRespondToMeet={respondToMeetInvitation}
        />
      </View>

      {readyEpoch !== sessionEpoch ? (
        <StartupSplash />
      ) : null}
    </View>
  );
}

export default function RootLayout() {
  return (
    <UserAccountProvider>
      <MapDataProvider>
        <RootLayoutInner />
      </MapDataProvider>
    </UserAccountProvider>
  );
}
