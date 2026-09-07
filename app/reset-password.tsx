import { useEffect, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";

import { supabase } from "@/database/supabase";

export default function ResetPasswordScreen() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { returnTo } = useLocalSearchParams<{ returnTo?: string }>();
  const destination = returnTo === "/auth" ? "/auth" : "/map";

  useEffect(() => {
    let mounted = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (mounted) {
        setRecovery(Boolean(data.session));
        setLoading(false);
      }
    });
    const { data: subscription } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY" && mounted) setRecovery(true);
    });
    return () => {
      mounted = false;
      subscription.subscription.unsubscribe();
    };
  }, []);

  async function requestReset() {
    setSubmitting(true);
    setError(null);
    setMessage(null);
    const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: "cruizr://reset-password",
    });
    setSubmitting(false);
    if (resetError) setError(resetError.message);
    else setMessage("Check your email for a password reset link.");
  }

  async function updatePassword() {
    if (password.length < 8 || password !== confirm) {
      setError("Use at least 8 characters and make both passwords match.");
      return;
    }
    setSubmitting(true);
    setError(null);
    const { error: updateError } = await supabase.auth.updateUser({ password });
    setSubmitting(false);
    if (updateError) setError(updateError.message);
    else {
      setMessage("Password updated. You can return to the app.");
      setPassword("");
      setConfirm("");
    }
  }

  if (loading) return <View style={styles.center}><ActivityIndicator color="#ef4444" /></View>;

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={styles.card}>
        <Text style={styles.title}>{recovery ? "Set a new password" : "Reset password"}</Text>
        <Text style={styles.subtitle}>
          {recovery ? "Choose a new password for your Cruizr account." : "We will email you a secure reset link."}
        </Text>
        {!recovery ? (
          <TextInput value={email} onChangeText={setEmail} placeholder="Email" placeholderTextColor="#777" autoCapitalize="none" keyboardType="email-address" style={styles.input} />
        ) : (
          <>
            <TextInput value={password} onChangeText={setPassword} placeholder="New password" placeholderTextColor="#777" secureTextEntry style={styles.input} />
            <TextInput value={confirm} onChangeText={setConfirm} placeholder="Confirm password" placeholderTextColor="#777" secureTextEntry style={styles.input} />
          </>
        )}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {message ? <Text style={styles.message}>{message}</Text> : null}
        <Pressable onPress={() => void (recovery ? updatePassword() : requestReset())} disabled={submitting} style={styles.button}>
          {submitting ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>{recovery ? "Update password" : "Send reset link"}</Text>}
        </Pressable>
      <Pressable onPress={() => router.replace(destination)} style={styles.back}><Text style={styles.backText}>Go back</Text></Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = {
  screen: { flex: 1, backgroundColor: "#050505", justifyContent: "center" as const, padding: 20 },
  center: { flex: 1, backgroundColor: "#050505", alignItems: "center" as const, justifyContent: "center" as const },
  card: { backgroundColor: "#171717", borderRadius: 16, padding: 18, borderWidth: 1, borderColor: "#2a2a2a" },
  title: { color: "#fff", fontSize: 23, fontWeight: "800" as const },
  subtitle: { color: "#aaa", lineHeight: 20, marginTop: 8, marginBottom: 18 },
  input: { color: "#fff", backgroundColor: "#242424", borderRadius: 9, borderWidth: 1, borderColor: "#3b3b3b", padding: 12, marginBottom: 11 },
  error: { color: "#ff8b8b", marginBottom: 10 },
  message: { color: "#9be7a6", marginBottom: 10 },
  button: { minHeight: 46, borderRadius: 9, backgroundColor: "#ef4444", alignItems: "center" as const, justifyContent: "center" as const },
  buttonText: { color: "#fff", fontWeight: "800" as const },
  back: { alignItems: "center" as const, padding: 14 },
  backText: { color: "#aaa", fontWeight: "700" as const },
};
