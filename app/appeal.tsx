import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, Pressable, Text, TextInput, View } from "react-native";

import { supabase } from "@/database/supabase";

export default function AppealScreen() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [details, setDetails] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    void (async () => {
      const { data, error } = await supabase
        .from("account_moderation")
        .select("status")
        .maybeSingle<{ status: string }>();
      if (error) Alert.alert("Could not load moderation status", error.message);
      setStatus(data?.status ?? null);
      setLoading(false);
    })();
  }, []);

  async function submit() {
    if (!reason.trim() || !details.trim()) {
      Alert.alert("More information needed", "Add a reason and explain your appeal.");
      return;
    }
    setSubmitting(true);
    const { error } = await supabase.rpc("submit_moderation_appeal", {
      p_reason: reason,
      p_details: details,
    });
    setSubmitting(false);
    if (error) {
      Alert.alert("Could not submit appeal", error.message);
      return;
    }
    Alert.alert("Appeal submitted", "A moderator will review your appeal.", [
      { text: "OK", onPress: () => router.back() },
    ]);
  }

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color="#ef4444" />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <Text style={styles.title}>Appeal moderation action</Text>
      <Text style={styles.status}>
        Current status: {status ?? "No active moderation action"}
      </Text>
      <Text style={styles.help}>
        Explain what happened and why you believe the action should be changed.
      </Text>
      <TextInput
        value={reason}
        onChangeText={setReason}
        placeholder="Appeal subject"
        placeholderTextColor="#777"
        maxLength={120}
        style={styles.input}
      />
      <TextInput
        value={details}
        onChangeText={setDetails}
        placeholder="Tell the moderation team what happened"
        placeholderTextColor="#777"
        multiline
        maxLength={2000}
        style={[styles.input, styles.details]}
      />
      <Pressable
        onPress={() => void submit()}
        disabled={submitting || !status || status === "active"}
        style={[styles.submit, (submitting || !status || status === "active") && styles.disabled]}
      >
        {submitting ? <ActivityIndicator color="#fff" /> : <Text style={styles.submitText}>Submit appeal</Text>}
      </Pressable>
      <Pressable onPress={() => router.back()} style={styles.cancel}>
        <Text style={styles.cancelText}>Go back</Text>
      </Pressable>
    </View>
  );
}

const styles = {
  screen: { flex: 1, backgroundColor: "#050505", padding: 20, paddingTop: 70 },
  center: { flex: 1, backgroundColor: "#050505", alignItems: "center" as const, justifyContent: "center" as const },
  title: { color: "#fff", fontSize: 23, fontWeight: "800" as const },
  status: { color: "#ef4444", marginTop: 14, fontWeight: "800" as const, textTransform: "capitalize" as const },
  help: { color: "#aaa", lineHeight: 20, marginTop: 10, marginBottom: 18 },
  input: { backgroundColor: "#202020", borderWidth: 1, borderColor: "#3b3b3b", borderRadius: 9, color: "#fff", padding: 12, marginBottom: 12 },
  details: { minHeight: 150, textAlignVertical: "top" as const },
  submit: { minHeight: 46, borderRadius: 9, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: "#ef4444", marginTop: 4 },
  disabled: { opacity: 0.55 },
  submitText: { color: "#fff", fontWeight: "800" as const },
  cancel: { alignItems: "center" as const, padding: 16 },
  cancelText: { color: "#aaa", fontWeight: "700" as const },
};
