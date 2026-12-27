import { useEffect, useRef, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { useIsFocused } from "@react-navigation/native";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
} from "react-native";
import { router, useLocalSearchParams } from "expo-router";

import { useMapData } from "@/components/MapDataProvider";
import { supabase } from "@/database/supabase";
import styles from "@/styles/homestyles";
import { ensureProfileAndMembershipExists, hasMapProfileData } from "@/utils/profileReadiness";

type AuthMode = "sign-in" | "sign-up";

const ALLOWED_RETURN_PATHS = new Set(["/map", "/profile", "/create"]);

function getReturnPath(value: string | string[] | undefined) {
  const raw = typeof value === "string" ? value : undefined;
  return raw && ALLOWED_RETURN_PATHS.has(raw) ? raw : "/map";
}

export default function AuthScreen() {
  const params = useLocalSearchParams<{ redirectTo?: string | string[] }>();
  const { refresh } = useMapData();
  const [mode, setMode] = useState<AuthMode>("sign-in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const operation = useRef(0);
  const busy = useRef(false);
  const expectedToken = useRef<string | null>(null);
  const focused = useIsFocused();
  const active = useRef(focused);
  active.current = focused;

  const returnPath = getReturnPath(params.redirectTo);
  const isSignUp = mode === "sign-up";

  useEffect(() => {
    if (!focused) {
      operation.current++;
      expectedToken.current = null;
      busy.current = false;
      setLoading(false);
    }
  }, [focused]);

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event !== "INITIAL_SESSION" && expectedToken.current && session?.access_token !== expectedToken.current) {
        operation.current++;
        expectedToken.current = null;
        busy.current = false;
        setLoading(false);
        setError("Your session changed. Sign in again to continue.");
      }
    });
    return () => { operation.current = -1; data.subscription.unsubscribe(); };
  }, []);

  async function finishAuth(session: Session, ticket: number) {
    expectedToken.current = session.access_token;
    async function current() {
      const result = await supabase.auth.getSession();
      return active.current && ticket === operation.current && !result.error &&
        result.data.session?.access_token === session.access_token && result.data.session.user.id === session.user.id;
    }
    if (!await current()) return;
    const { profile } = await ensureProfileAndMembershipExists(session.user.id);
    if (!await current()) return;
    await refresh(session.user.id);
    if (!await current()) return;
    if (!hasMapProfileData(profile)) {
      router.replace("/profile?onboarding=1");
    } else router.replace(returnPath as any);
  }

  async function submitAuth() {
    if (!active.current || busy.current) return;
    const normalizedEmail = email.trim();
    setError(null);
    setMessage(null);

    if (!normalizedEmail || !password) {
      setError("Enter your email and password to continue.");
      return;
    }

    if (isSignUp && password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }

    busy.current = true;
    const ticket = ++operation.current;
    setLoading(true);

    try {
      if (isSignUp) {
        const { data, error: signUpError } = await supabase.auth.signUp({
          email: normalizedEmail,
          password,
        });
        if (ticket !== operation.current) return;

        if (signUpError) {
          setError(signUpError.message);
          return;
        }

        if (data.session) {
          await finishAuth(data.session, ticket);
          return;
        }

        setMessage("Check your email to confirm your account, then sign in.");
        setPassword("");
        setConfirmPassword("");
        setMode("sign-in");
        return;
      }

      const { data, error: signInError } = await supabase.auth.signInWithPassword({
        email: normalizedEmail,
        password,
      });
      if (ticket !== operation.current) return;

      if (signInError) {
        setError(signInError.message);
        return;
      }

      if (data.session) await finishAuth(data.session, ticket);
      else setError("No sign-in session was established. Please try again.");
    } catch (authError: any) {
      if (ticket === operation.current) setError(authError?.message ?? "Authentication failed. Please try again.");
    } finally {
      if (ticket === operation.current) { busy.current = false; expectedToken.current = null; setLoading(false); }
    }
  }

  function switchMode(nextMode: AuthMode) {
    if (busy.current) return;
    setMode(nextMode);
    setError(null);
    setMessage(null);
  }

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={styles.authScreen}
    >
      <View style={styles.authCard}>
        <Text style={styles.authTitle}>{isSignUp ? "Create account" : "Sign in"}</Text>
        <Text style={styles.authSubtitle}>
          {isSignUp
            ? "Create your Cruizr account to use the map, create meets, and build your profile."
            : "Sign in to get back to the map, your profile, and your meets."}
        </Text>

        <View style={styles.authModeRow}>
          <Pressable
            disabled={loading}
            onPress={() => switchMode("sign-in")}
            style={[styles.authModeButton, !isSignUp && styles.authModeButtonActive]}
          >
            <Text style={[styles.authModeText, !isSignUp && styles.authModeTextActive]}>
              Sign in
            </Text>
          </Pressable>
          <Pressable
            disabled={loading}
            onPress={() => switchMode("sign-up")}
            style={[styles.authModeButton, isSignUp && styles.authModeButtonActive]}
          >
            <Text style={[styles.authModeText, isSignUp && styles.authModeTextActive]}>
              Create account
            </Text>
          </Pressable>
        </View>

        <TextInput
          testID="auth-email"
          accessibilityLabel="Email"
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoComplete="email"
          keyboardType="email-address"
          placeholder="Email"
          placeholderTextColor="#888"
          style={styles.authInput}
        />
        <TextInput
          testID="auth-password"
          accessibilityLabel="Password"
          value={password}
          onChangeText={setPassword}
          autoCapitalize="none"
          autoComplete={isSignUp ? "new-password" : "password"}
          placeholder="Password"
          placeholderTextColor="#888"
          secureTextEntry
          style={styles.authInput}
        />
        {isSignUp ? (
          <TextInput
            testID="auth-confirm-password"
            accessibilityLabel="Confirm password"
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            autoCapitalize="none"
            autoComplete="new-password"
            placeholder="Confirm password"
            placeholderTextColor="#888"
            secureTextEntry
            style={styles.authInput}
          />
        ) : null}

        {error ? <Text style={styles.authError}>{error}</Text> : null}
        {message ? <Text style={styles.authMessage}>{message}</Text> : null}

        <Pressable
          testID="auth-submit"
          accessibilityLabel={isSignUp ? "Create account" : "Sign in"}
          onPress={submitAuth}
          disabled={loading}
          style={({ pressed }) => [
            styles.authSubmitButton,
            (pressed || loading) && { opacity: 0.8 },
          ]}
        >
          {loading ? (
            <ActivityIndicator />
          ) : (
            <Text style={styles.authSubmitText}>{isSignUp ? "Create account" : "Sign in"}</Text>
          )}
        </Pressable>
        {!isSignUp ? (
          <Pressable
            testID="auth-forgot-password"
            accessibilityLabel="Forgot password"
            onPress={() => router.push({ pathname: "/reset-password", params: { returnTo: "/auth" } })}
            style={{ alignItems: "center", padding: 12 }}
          >
            <Text style={styles.authMessage}>Forgot password?</Text>
          </Pressable>
        ) : null}
      </View>
    </KeyboardAvoidingView>
  );
}
