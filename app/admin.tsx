import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { useIsFocused } from "@react-navigation/native";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";

import { supabase } from "@/database/supabase";
import { useMapData } from "@/components/MapDataProvider";

type Report = {
  id: string;
  reporter_id: string;
  reported_user_id: string | null;
  reported_meet_id: string | null;
  reason: string;
  details: string | null;
  status: string;
  created_at: string;
};

type Appeal = {
  id: string;
  user_id: string;
  reason: string;
  details: string;
  created_at: string;
};

const actions = [
  { value: "dismiss", label: "Dismiss" },
  { value: "warn", label: "Warn" },
  { value: "suspend", label: "Suspend 7d" },
  { value: "ban", label: "Ban" },
  { value: "reinstate", label: "Reinstate" },
  { value: "remove_meet", label: "Remove meet" },
] as const;

export default function AdminScreen() {
  const { myUserId, sessionEpoch, authHydrated } = useMapData();
  const focused = useIsFocused();
  const owner = JSON.stringify([myUserId, sessionEpoch, authHydrated, focused]);
  const identity = useRef(owner);
  identity.current = owner;
  const isCurrent = useCallback(() => identity.current === owner, [owner]);
  if (!focused || !authHydrated) return <View style={styles.center}><ActivityIndicator color="#ef4444" /></View>;
  // Keyed state prevents even the first render of a new session showing old data.
  return <AdminQueue key={owner} signedIn={Boolean(myUserId)} isCurrent={isCurrent} />;
}

function AdminQueue({ signedIn, isCurrent }: { signedIn: boolean; isCurrent: () => boolean }) {
  const router = useRouter();
  const [authorized, setAuthorized] = useState<boolean | null>(null);
  const [reports, setReports] = useState<Report[]>([]);
  const [appeals, setAppeals] = useState<Appeal[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionId, setActionId] = useState<string | null>(null);
  const request = useRef<{ ticket: number; controller: AbortController; allowed: boolean; busy: boolean }>({
    ticket: 0, controller: new AbortController(), allowed: false, busy: false,
  });
  const mounted = useRef(true);
  const current = useCallback((ticket: number) => mounted.current && isCurrent() && ticket === request.current.ticket, [isCurrent]);

  const loadReports = useCallback(async () => {
    if (!mounted.current || !isCurrent()) return;
    request.current.controller.abort();
    const ticket = request.current.ticket + 1;
    const controller = new AbortController();
    request.current = { ticket, controller, allowed: false, busy: false };
    setAuthorized(null);
    setReports([]);
    setAppeals([]);
    setActionId(null);
    setLoading(true);
    if (!signedIn) {
      setAuthorized(false);
      setLoading(false);
      return;
    }
    try {
      const { data: isModerator, error: accessError } = await supabase.rpc("is_moderator").abortSignal(controller.signal);
      if (!current(ticket)) return;
      if (accessError || isModerator !== true) {
        setAuthorized(false);
        return;
      }
      const { data, error } = await supabase.from("content_reports")
        .select("id, reporter_id, reported_user_id, reported_meet_id, reason, details, status, created_at")
        .eq("status", "pending").order("created_at", { ascending: true }).abortSignal(controller.signal);
      if (!current(ticket)) return;
      if (error) throw error;
      const { data: appealRows, error: appealError } = await supabase.from("moderation_appeals")
        .select("id, user_id, reason, details, created_at").eq("status", "pending")
        .order("created_at", { ascending: true }).abortSignal(controller.signal);
      if (!current(ticket)) return;
      if (appealError) throw appealError;
      setReports((data ?? []) as Report[]);
      setAppeals((appealRows ?? []) as Appeal[]);
      request.current.allowed = true;
      setAuthorized(true);
    } catch {
      if (current(ticket)) {
        setAuthorized(false);
        Alert.alert("Could not load moderation queue", "Access could not be verified or the queue could not be loaded. Reopen this screen to retry.");
      }
    } finally {
      if (current(ticket)) setLoading(false);
    }
  }, [current, isCurrent, signedIn]);

  useEffect(() => {
    mounted.current = true;
    void loadReports();
    return () => { mounted.current = false; request.current.allowed = false; request.current.controller.abort(); };
  }, [loadReports]);

  async function moderate(report: Report, action: (typeof actions)[number]["value"]) {
    const { ticket, controller } = request.current;
    if (!current(ticket) || !request.current.allowed || request.current.busy) return;
    request.current.busy = true;
    setActionId(report.id);
    try {
      const { error } = await supabase.rpc("moderate_report", {
        p_report_id: report.id, p_action: action, p_notes: `Admin action: ${action}`,
      }).abortSignal(controller.signal);
      if (!current(ticket)) return;
      if (error) throw error;
      setReports((items) => items.filter((item) => item.id !== report.id));
    } catch {
      if (current(ticket)) { Alert.alert("Moderation failed", "The server did not confirm this action. Refresh to verify access and queue status."); void loadReports(); }
    } finally {
      if (current(ticket)) { request.current.busy = false; setActionId(null); }
    }
  }

  async function reviewAppeal(appeal: Appeal, status: "approved" | "denied") {
    const { ticket, controller } = request.current;
    if (!current(ticket) || !request.current.allowed || request.current.busy) return;
    request.current.busy = true;
    setActionId(appeal.id);
    try {
      const { error } = await supabase.rpc("review_moderation_appeal", {
        p_appeal_id: appeal.id, p_status: status,
        p_decision_notes: status === "approved" ? "Appeal approved." : "Appeal denied after review.",
      }).abortSignal(controller.signal);
      if (!current(ticket)) return;
      if (error) throw error;
      setAppeals((items) => items.filter((item) => item.id !== appeal.id));
    } catch {
      if (current(ticket)) { Alert.alert("Appeal review failed", "The server did not confirm this decision. Refresh to verify access and queue status."); void loadReports(); }
    } finally {
      if (current(ticket)) { request.current.busy = false; setActionId(null); }
    }
  }

  if (loading || authorized === null) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color="#ef4444" />
        <Text style={styles.muted}>Loading moderation queue...</Text>
      </View>
    );
  }

  if (!authorized) {
    return (
      <View style={styles.center}>
        <Text style={styles.title}>Access denied</Text>
        <Text style={styles.muted}>Moderator access is required.</Text>
        <Pressable onPress={() => router.back()} style={styles.primaryButton}>
          <Text style={styles.primaryButtonText}>Go back</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>Moderation queue</Text>
          <Text style={styles.muted}>{reports.length} pending reports</Text>
        </View>
        <Pressable onPress={() => void loadReports()} style={styles.refreshButton}>
          <Text style={styles.refreshText}>Refresh</Text>
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.sectionTitle}>Appeals ({appeals.length})</Text>
        {appeals.map((appeal) => (
          <View key={appeal.id} style={styles.card}>
            <Text style={styles.cardTitle}>Account appeal</Text>
            <Text style={styles.cardMeta}>User: {appeal.user_id}</Text>
            <Text style={styles.cardMeta}>Subject: {appeal.reason}</Text>
            <Text style={styles.details}>{appeal.details}</Text>
            <View style={styles.actions}>
              <Pressable
                onPress={() => void reviewAppeal(appeal, "approved")}
                disabled={actionId !== null}
                style={styles.actionButton}
              >
                <Text style={styles.actionText}>Approve</Text>
              </Pressable>
              <Pressable
                onPress={() => void reviewAppeal(appeal, "denied")}
                disabled={actionId !== null}
                style={styles.dangerButton}
              >
                <Text style={styles.actionText}>Deny</Text>
              </Pressable>
            </View>
          </View>
        ))}
        {reports.length === 0 ? (
          <Text style={styles.empty}>No pending reports.</Text>
        ) : (
          reports.map((report) => (
            <View key={report.id} style={styles.card}>
              <Text style={styles.cardTitle}>
                {report.reported_user_id ? "User report" : "Meet report"}
              </Text>
              <Text style={styles.cardMeta}>Reason: {report.reason}</Text>
              <Text style={styles.cardMeta} numberOfLines={1}>
                Target: {report.reported_user_id ?? report.reported_meet_id}
              </Text>
              <Text style={styles.cardMeta} numberOfLines={1}>
                Reporter: {report.reporter_id}
              </Text>
              {report.details ? (
                <Text style={styles.details}>{report.details}</Text>
              ) : null}
              <View style={styles.actions}>
                {actions
                  .filter(
                    (action) =>
                      (action.value === "remove_meet"
                        ? Boolean(report.reported_meet_id)
                        : action.value === "dismiss" ||
                            Boolean(report.reported_user_id)),
                  )
                  .map((action) => (
                    <Pressable
                      key={action.value}
                      onPress={() => void moderate(report, action.value)}
                      disabled={actionId !== null}
                      style={[
                        styles.actionButton,
                        action.value === "ban" || action.value === "remove_meet"
                          ? styles.dangerButton
                          : null,
                      ]}
                    >
                      {actionId === report.id ? (
                        <ActivityIndicator color="#fff" size="small" />
                      ) : (
                        <Text style={styles.actionText}>{action.label}</Text>
                      )}
                    </Pressable>
                  ))}
              </View>
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
}

const styles = {
  screen: { flex: 1, backgroundColor: "#050505" },
  center: {
    flex: 1,
    backgroundColor: "#050505",
    alignItems: "center" as const,
    justifyContent: "center" as const,
    padding: 24,
    gap: 10,
  },
  header: {
    paddingTop: 58,
    paddingHorizontal: 18,
    paddingBottom: 14,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "space-between" as const,
    borderBottomWidth: 1,
    borderBottomColor: "#222",
  },
  content: { padding: 16, gap: 12 },
  title: { color: "#fff", fontSize: 22, fontWeight: "800" as const },
  sectionTitle: { color: "#fff", fontSize: 17, fontWeight: "800" as const, marginTop: 4 },
  muted: { color: "#999", marginTop: 5 },
  empty: { color: "#999", textAlign: "center" as const, marginTop: 40 },
  card: {
    backgroundColor: "#171717",
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: "#2b2b2b",
  },
  cardTitle: { color: "#fff", fontSize: 16, fontWeight: "800" as const },
  cardMeta: { color: "#aaa", marginTop: 5, fontSize: 12 },
  details: { color: "#ddd", marginTop: 10, lineHeight: 19 },
  actions: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 7, marginTop: 14 },
  actionButton: {
    backgroundColor: "#333",
    borderRadius: 8,
    minHeight: 36,
    paddingHorizontal: 10,
    alignItems: "center" as const,
    justifyContent: "center" as const,
  },
  dangerButton: { backgroundColor: "#8f2525" },
  actionText: { color: "#fff", fontSize: 12, fontWeight: "700" as const },
  refreshButton: { backgroundColor: "#333", borderRadius: 8, padding: 10 },
  refreshText: { color: "#fff", fontWeight: "700" as const },
  primaryButton: { backgroundColor: "#ef4444", borderRadius: 8, padding: 12, marginTop: 10 },
  primaryButtonText: { color: "#fff", fontWeight: "700" as const },
};
