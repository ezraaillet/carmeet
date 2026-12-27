import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Linking, Platform, Pressable, Text, TextInput, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useIsFocused } from "@react-navigation/native";

import { supabase } from "@/database/supabase";
import { createRecoveryController, recoveryLinkFromParams, RECOVERY_REDIRECT, resetReturnPath, type RecoveryState } from "@/features/auth/recovery";
import { createRecoveryAuth } from "@/features/auth/recoveryClient";

export default function ResetPasswordScreen() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [state, setState] = useState<RecoveryState>({ status: "request" });
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const params = useLocalSearchParams();
  const destination = resetReturnPath(params.returnTo);
  let routeLink: string | null;
  try { routeLink = recoveryLinkFromParams(params); }
  catch { routeLink = RECOVERY_REDIRECT; }
  const focused = useIsFocused();
  const controller = useRef<ReturnType<typeof createRecoveryController> | null>(null);
  const initialRead = useRef(false);
  const lifecycle = useRef(0);
  const requestBusy = useRef(false);
  const deliveries = useRef(0);
  const handledRouteLink = useRef<string | null>(null);
  const requestTicket = useRef(0);
  const recovery = state.status === "ready" || state.status === "updating";

  useEffect(() => {
    if (!focused) return;
    const epoch = ++lifecycle.current;
    setState({ status: "request" });
    setError(null);
    setMessage(null);
    setPassword("");
    setConfirm("");
    setSubmitting(false);
    requestBusy.current = false;
    const active = createRecoveryController({ accountAuth: supabase.auth, createAuth: createRecoveryAuth,
      onChange(next) {
        if (lifecycle.current !== epoch) return;
        requestTicket.current++;
        requestBusy.current = false;
        setSubmitting(false);
        setState(next);
        setError(null);
        setMessage(null);
        if (next.status !== "ready" && next.status !== "updating") { setPassword(""); setConfirm(""); }
      },
    });
    controller.current = active;
    const delivery = deliveries.current;
    const subscription = Linking.addEventListener("url", ({ url }) => {
      deliveries.current++;
      void active.open(url);
    });
    if (!initialRead.current) {
      initialRead.current = true;
      void Linking.getInitialURL().then((url) => {
        if (url && deliveries.current === delivery && lifecycle.current === epoch &&
          /^cruizr:\/\/(?:\/)?reset-password(?:[/?#]|$)/.test(url)) void active.open(url);
      }).catch(() => {
        if (lifecycle.current === epoch) setError("Could not read the recovery link. Reopen it from your email.");
      });
    }
    return () => {
      lifecycle.current = epoch + 1;
      active.dispose();
      controller.current = null;
      subscription.remove();
    };
  }, [focused]);

  // Warm navigation can mount this screen after the native URL event has fired.
  useEffect(() => {
    if (focused && routeLink && handledRouteLink.current !== routeLink) {
      handledRouteLink.current = routeLink;
      deliveries.current++;
      void controller.current?.open(routeLink);
    }
  }, [focused, routeLink]);

  async function requestReset() {
    if (requestBusy.current || !email.trim()) {
      if (!email.trim()) setError("Enter your email address.");
      return;
    }
    const epoch = lifecycle.current;
    const ticket = ++requestTicket.current;
    requestBusy.current = true;
    setSubmitting(true);
    setError(null);
    setMessage(null);
    try {
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo: RECOVERY_REDIRECT });
      if (lifecycle.current !== epoch || requestTicket.current !== ticket) return;
      if (resetError) setError("Could not send a reset email. Please try again.");
      else setMessage("If an account exists for that email, check its inbox for a password reset link.");
    } catch {
      if (lifecycle.current === epoch && requestTicket.current === ticket) setError("Could not send a reset email. Please try again.");
    } finally {
      if (lifecycle.current === epoch && requestTicket.current === ticket) { requestBusy.current = false; setSubmitting(false); }
    }
  }

  async function updatePassword() {
    if (password.length < 8 || password !== confirm) {
      setError("Use at least 8 characters and make both passwords match.");
      return;
    }
    setError(null);
    await controller.current?.update(password);
  }

  if (state.status === "verifying") return <View style={styles.center}><ActivityIndicator color="#ef4444" /><Text style={styles.subtitle}>Verifying recovery link...</Text></View>;

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={styles.card}>
        <Text style={styles.title}>{recovery ? "Set a new password" : "Reset password"}</Text>
        <Text style={styles.subtitle}>
          {recovery ? "Choose a new password for the account verified by your email recovery link." : "We will email you a secure reset link. Being signed in does not verify email recovery."}
        </Text>
        {!recovery && state.status !== "complete" ? (
          <TextInput value={email} onChangeText={setEmail} placeholder="Email" placeholderTextColor="#777" autoCapitalize="none" keyboardType="email-address" style={styles.input} />
        ) : recovery ? (
          <>
            <TextInput value={password} onChangeText={setPassword} placeholder="New password" placeholderTextColor="#777" secureTextEntry style={styles.input} />
            <TextInput value={confirm} onChangeText={setConfirm} placeholder="Confirm password" placeholderTextColor="#777" secureTextEntry style={styles.input} />
          </>
        ) : null}
        {error || state.error ? <Text style={styles.error}>{error ?? state.error}</Text> : null}
        {message ? <Text style={styles.message}>{message}</Text> : null}
        {state.status === "complete" ? <Text style={styles.message}>Password updated. Sign in with your new password when needed.</Text> : (
          <Pressable onPress={() => void (recovery ? updatePassword() : requestReset())} disabled={submitting || state.status === "updating"} style={styles.button}>
            {submitting || state.status === "updating" ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>{recovery ? "Update password" : "Send reset link"}</Text>}
          </Pressable>
        )}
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
