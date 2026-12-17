import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState } from "react-native";

import AsyncStorage from "@react-native-async-storage/async-storage";
import { ensureProfileAndMembershipExists, type UserMembershipFields } from "@/utils/profileReadiness";
import { supabase } from "@/database/supabase";
import { configureBilling, reconcilePremium } from "@/features/billing/billingService";
import { hasPremiumMembership, hasSandboxAccess, type SandboxAccess } from "@/features/billing/membershipAccess";
import { parseVerifiedBilling } from "@/features/billing/purchaseFlow";
import { createAccountSession } from "@/features/billing/accountSession";

type MembershipPlan = "free" | "premium";
type MembershipStatus =
  | "active"
  | "inactive"
  | "cancelled"
  | "past_due"
  | "trialing";

type CachedUserAccount = {
  userId: string;
  email: string | null;
  membershipPlan: MembershipPlan;
  membershipStatus: MembershipStatus;
  isPremium: boolean;
  membership: UserMembershipFields | null;
  sandboxAccess: SandboxAccess | null;
  updatedAt: string;
};

type UserAccountContextValue = {
  account: CachedUserAccount | null;
  hydrated: boolean;
  refreshing: boolean;
  isPremium: boolean;
  accessScope: "production" | "sandbox" | "none";
  refreshAccount: (
    uidOverride?: string | null,
    emailOverride?: string | null,
  ) => Promise<CachedUserAccount | null>;
};

const ACCOUNT_CACHE_KEY = "carmeet:user-account:v1";

const UserAccountContext = createContext<UserAccountContextValue | null>(null);

function normalizeCachedAccount(
  value: string | null,
): CachedUserAccount | null {
  if (!value) return null;

  try {
    const parsed = JSON.parse(value) as Partial<CachedUserAccount>;
    if (!parsed.userId) return null;

    const membershipPlan =
      parsed.membershipPlan === "premium" ? "premium" : "free";
    const membershipStatus = (parsed.membershipStatus ??
      "inactive") as MembershipStatus;

    return {
      userId: parsed.userId,
      email: parsed.email ?? null,
      membershipPlan,
      membershipStatus,
      membership: parsed.membership ?? null,
      sandboxAccess: parsed.sandboxAccess ?? null,
      isPremium: hasPremiumMembership(parsed.membership) || hasSandboxAccess(parsed.sandboxAccess),
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

export function UserAccountProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [account, setAccount] = useState<CachedUserAccount | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [clock, setClock] = useState(Date.now());
  const session = useRef(createAccountSession());
  const [sessionUserId, setSessionUserId] = useState<string | null>();
  const accountRef = useRef(account);

  const persistAccount = useCallback(async (next: CachedUserAccount | null) => {
    accountRef.current = next;
    setAccount(next);

    if (!next) {
      await AsyncStorage.removeItem(ACCOUNT_CACHE_KEY);
      return;
    }

    await AsyncStorage.setItem(ACCOUNT_CACHE_KEY, JSON.stringify(next));
  }, []);

  const refreshAccount = useCallback(
    async (uidOverride?: string | null, emailOverride?: string | null) => {
      const { data: auth } = await supabase.auth.getSession();
      const uid = uidOverride ?? auth.session?.user.id;
      if (!uid || auth.session?.user.id !== uid) return null;
      const ticket = session.current.beginRefresh(uid);
      if (!ticket) return null;
      setRefreshing(true);
      try {
        const email = emailOverride ?? auth.session?.user.email ?? null;

        const ensured = await ensureProfileAndMembershipExists(uid, email);
        const { data: access, error: accessError } = await supabase.rpc("get_my_billing_access");
        if (accessError) throw accessError;
        let sandboxAccess: SandboxAccess | null = null;
        if (access?.accessScope === "sandbox") {
          sandboxAccess = parseVerifiedBilling(access);
        }
        const { data: current } = await supabase.auth.getSession();
        if (!session.current.canPublish(ticket) || current.session?.user.id !== uid) return null;
        const membership = ensured.membership;
        const membershipPlan = membership?.plan ?? "free";
        const membershipStatus = membership?.status ?? "inactive";
        const next: CachedUserAccount = {
          userId: uid,
          email,
          membershipPlan,
          membershipStatus,
          membership,
          sandboxAccess,
          isPremium: hasPremiumMembership(membership) || hasSandboxAccess(sandboxAccess),
          updatedAt: new Date().toISOString(),
        };

        await persistAccount(next);
        return next;
      } finally {
        if (session.current.canPublish(ticket)) setRefreshing(false);
      }
    },
    [persistAccount],
  );

  useEffect(() => {
    let stopped = false;
    let running = false;
    if (!sessionUserId) {
      void configureBilling(null).catch(() => {});
      return;
    }
    const userId = sessionUserId;
    async function synchronize() {
      if (stopped || running) return;
      running = true;
      try {
        await configureBilling(userId);
        if (stopped) return;
        await reconcilePremium(userId);
      } catch {
        // Offline/provider failures never turn SDK state into a server grant.
      } finally {
        if (!stopped) await refreshAccount(userId).catch(() => {});
        running = false;
      }
    }
    void synchronize();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void synchronize();
    }, 120000);
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        setClock(Date.now());
        void synchronize();
      }
    });
    return () => { stopped = true; clearInterval(timer); listener.remove(); };
  }, [sessionUserId, refreshAccount]);

  useEffect(() => {
    const expires = Date.parse(hasPremiumMembership(account?.membership)
      ? account?.membership?.current_period_end ?? "" : account?.sandboxAccess?.expiresAt ?? "");
    if (!Number.isFinite(expires) || expires <= Date.now()) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.min(expires - Date.now() + 1, 2147483647));
    return () => clearTimeout(timer);
  }, [account, clock]);

  useEffect(() => {
    let cancelled = false;

    function acceptSession(user: { id: string; email?: string | null } | null) {
      const changed = session.current.setUser(user?.id ?? null);
      setSessionUserId(user?.id ?? null);
      setHydrated(true);
      if (changed) {
        setRefreshing(false);
        void persistAccount(user ? {
          userId: user.id, email: user.email ?? null,
          membershipPlan: "free", membershipStatus: "inactive", membership: null, sandboxAccess: null,
          isPremium: false, updatedAt: new Date(0).toISOString(),
        } : null).catch(() => {});
      }
      void configureBilling(user?.id ?? null).catch(() => {});
    }

    (async () => {
      const hydrationEpoch = session.current.epoch;
      const [cachedValue, authResult] = await Promise.all([
        AsyncStorage.getItem(ACCOUNT_CACHE_KEY),
        supabase.auth.getUser(),
      ]);

      if (cancelled) return;

      const user = authResult.data.user;
      const cached = normalizeCachedAccount(cachedValue);
      if (session.current.userId === undefined) acceptSession(user);
      // Hydration is only a fallback before this identity's first live refresh.
      if (user?.id && session.current.userId === user.id && cached?.userId === user.id &&
        session.current.epoch <= hydrationEpoch + 1 &&
        accountRef.current?.updatedAt === new Date(0).toISOString()) {
        accountRef.current = cached;
        setAccount(cached);
      }
      if (user?.id && session.current.userId === user.id) {
        void refreshAccount(user.id, user.email ?? null).catch(() => {});
      }
    })().catch(() => { if (!cancelled && session.current.userId === undefined) acceptSession(null); });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      const user = session?.user ?? null;
      acceptSession(user);
      // Do not await Supabase calls inside its auth-state callback.
      if (user) setTimeout(() => {
        if (!cancelled) void refreshAccount(user.id, user.email ?? null).catch(() => {});
      }, 0);
    });

    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
    };
  }, [persistAccount, refreshAccount]);

  const value = useMemo(() => {
    const now = Math.max(clock, Date.now());
    const production = hasPremiumMembership(account?.membership, now);
    const sandbox = !production && hasSandboxAccess(account?.sandboxAccess, now);
    return {
      account,
      hydrated,
      refreshing,
      isPremium: production || sandbox,
      accessScope: production ? "production" as const : sandbox ? "sandbox" as const : "none" as const,
      refreshAccount,
    };
    },
    [account, clock, hydrated, refreshing, refreshAccount],
  );

  return (
    <UserAccountContext.Provider value={value}>
      {children}
    </UserAccountContext.Provider>
  );
}

export function useUserAccount() {
  const context = useContext(UserAccountContext);
  if (!context)
    throw new Error("useUserAccount must be used within UserAccountProvider");
  return context;
}
