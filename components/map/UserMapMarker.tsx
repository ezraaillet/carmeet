import React, { useEffect, useRef, useState } from "react";
import { Platform, Text, View } from "react-native";
import { Image } from "expo-image";
import { Marker, type MapMarkerProps as MarkerProps } from "react-native-maps";
import styles from "@/styles/mapstyles";

export type MarkerAvatarData = {
  userId: string;
  uri: string | null;
  initials: string;
  borderColor: string;
  isPremium: boolean;
};

export function getMarkerInitials(name: string) {
  return name.trim().split(/\s+/).map((part) => part[0]).join("")
    .slice(0, 2).toUpperCase() || "?";
}

function MarkerAvatar({
  avatar,
  cluster,
  onSettled,
}: {
  avatar: MarkerAvatarData;
  cluster?: boolean;
  onSettled: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  useEffect(() => {
    if (!avatar.uri || failed || loaded) {
      onSettledRef.current();
      return;
    }
    // Native image requests can fail without delivering a completion event.
    const timeout = setTimeout(() => setFailed(true), 4500);
    return () => clearTimeout(timeout);
  }, [avatar.uri, failed, loaded]);

  return avatar.uri && !failed ? (
    <Image
      source={{ uri: avatar.uri }}
      style={cluster ? styles.clusterAvatarImage : styles.userPinAvatarImage}
      cachePolicy="memory-disk"
      onLoad={() => setLoaded(true)}
      onError={() => setFailed(true)}
    />
  ) : (
    <View style={cluster ? styles.clusterAvatarFallback : styles.userPinAvatarFallback}>
      <Text style={cluster ? styles.clusterAvatarInitials : styles.userPinAvatarInitials}>
        {avatar.initials || "?"}
      </Text>
    </View>
  );
}

function ReadyMarker({
  avatars,
  count,
  offsetAboveCurrentUser,
  fresh = true,
  onReady,
  ...props
}: MarkerProps & {
  avatars: MarkerAvatarData[];
  count?: number;
  offsetAboveCurrentUser?: boolean;
  fresh?: boolean;
  onReady?: () => void;
}) {
  const markerRef = useRef<React.ElementRef<typeof Marker> | null>(null);
  const [laidOut, setLaidOut] = useState(false);
  const [settled, setSettled] = useState<string[]>([]);
  const [tracking, setTracking] = useState(true);
  const ready = laidOut && avatars.every((avatar) => settled.includes(avatar.userId));
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  useEffect(() => {
    const timeout = setTimeout(() => setTracking(false), 6000);
    return () => clearTimeout(timeout);
  }, []);

  useEffect(() => {
    if (!ready) return;
    // Let layout and the decoded image/fallback reach the native view first.
    const timeout = setTimeout(() => {
      if (Platform.OS === "android") markerRef.current?.redraw();
      setTracking(false);
      onReadyRef.current?.();
    }, 100);
    return () => clearTimeout(timeout);
  }, [ready]);

  const cluster = count !== undefined;
  return (
    <Marker {...props} ref={markerRef} tracksViewChanges={tracking} stopPropagation>
      <View
        collapsable={false}
        onLayout={() => setLaidOut(true)}
        style={cluster
          ? [styles.clusterPinMarker, offsetAboveCurrentUser && styles.clusterPinMarkerOffsetAboveUser]
          : [styles.userPinMarker, { opacity: fresh ? 1 : 0.45 }]}
      >
        {cluster ? (
          <View style={[
            styles.clusterAvatarFan,
            offsetAboveCurrentUser && styles.clusterAvatarFanOffsetAboveUser,
          ]}>
            {avatars.map((avatar, index) => (
              <View
                key={avatar.userId}
                style={[
                  styles.clusterAvatarRing,
                  index === 0 ? styles.clusterAvatarLeft
                    : index === 1 ? styles.clusterAvatarCenter : styles.clusterAvatarRight,
                  { borderColor: avatar.borderColor },
                ]}
              >
                <MarkerAvatar
                  avatar={avatar}
                  cluster
                  onSettled={() => setSettled((prev) =>
                    prev.includes(avatar.userId) ? prev : [...prev, avatar.userId])}
                />
              </View>
            ))}
            {count > 3 ? (
              <View style={styles.clusterAvatarCountBadge}>
                <Text style={styles.clusterAvatarCountText}>{count}</Text>
              </View>
            ) : null}
          </View>
        ) : (
          <>
            <View style={styles.userPinAvatarWrap}>
              <View style={[styles.userPinAvatarRing, { borderColor: avatars[0].borderColor }]}> 
                <MarkerAvatar
                  avatar={avatars[0]}
                  onSettled={() => setSettled((prev) => prev.length ? prev : [avatars[0].userId])}
                />
              </View>
              {avatars[0].isPremium ? (
                <View style={styles.userPinPremiumBadge} accessibilityLabel="Premium">
                  <Text style={styles.userPinPremiumBadgeText}>✓</Text>
                </View>
              ) : null}
            </View>
            <View style={[styles.userPinTail, { borderTopColor: avatars[0].borderColor }]} />
          </>
        )}
      </View>
    </Marker>
  );
}

// Only visual changes remount the native content. Coordinates/GPS timestamps do not.
export function UserMapMarker({ avatar, fresh = true, ...props }: MarkerProps & {
  avatar: MarkerAvatarData;
  fresh?: boolean;
  onReady?: () => void;
}) {
  return <ReadyMarker key={JSON.stringify([avatar, fresh])} {...props} avatars={[avatar]} fresh={fresh} />;
}

export function ClusterMapMarker({
  avatars,
  count,
  offsetAboveCurrentUser,
  ...props
}: MarkerProps & {
  avatars: MarkerAvatarData[];
  count: number;
  offsetAboveCurrentUser: boolean;
}) {
  return (
    <ReadyMarker
      key={JSON.stringify([avatars, count, offsetAboveCurrentUser])}
      {...props}
      avatars={avatars}
      count={count}
      offsetAboveCurrentUser={offsetAboveCurrentUser}
    />
  );
}
