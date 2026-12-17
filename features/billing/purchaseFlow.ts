import type { BillingEnvironment } from "./membershipAccess.ts";

export type VerifiedBilling = {
  isPremium: boolean;
  environment: BillingEnvironment;
  productId: "monthly" | "yearly" | "lifetime" | null;
  expiresAt: string | null;
  accessScope: "production" | "sandbox" | "none";
};

export function parseVerifiedBilling(value: unknown): VerifiedBilling {
  if (!value || typeof value !== "object") throw new Error("Billing confirmation was invalid.");
  const billing = value as VerifiedBilling;
  if (typeof billing.isPremium !== "boolean" || !['PRODUCTION', 'SANDBOX'].includes(billing.environment) ||
    !['production', 'sandbox', 'none'].includes(billing.accessScope) ||
    (billing.accessScope === 'production' && billing.environment !== 'PRODUCTION') ||
    (billing.accessScope === 'sandbox' && billing.environment !== 'SANDBOX') ||
    billing.isPremium !== (billing.accessScope !== 'none') ||
    !(billing.expiresAt === null || typeof billing.expiresAt === "string") ||
    (billing.isPremium && (!['monthly', 'yearly', 'lifetime'].includes(billing.productId ?? '') ||
      (billing.productId === 'lifetime' && billing.accessScope === 'production' ? billing.expiresAt !== null :
        billing.expiresAt === null || !(Date.parse(billing.expiresAt) > Date.now())))) ||
    (!billing.isPremium && (billing.productId !== null || billing.expiresAt !== null))) {
    throw new Error("Billing confirmation or access scope was invalid.");
  }
  return billing;
}

export async function refreshBillingAccount<T extends { userId: string }>(options: {
  userId: string;
  refresh: () => Promise<T | null>;
  authenticatedUserId: () => Promise<string | null>;
}): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await options.authenticatedUserId() !== options.userId) {
      throw new Error("Your account changed. Please try again.");
    }
    const refreshed = await options.refresh();
    if (await options.authenticatedUserId() !== options.userId ||
      (refreshed !== null && refreshed.userId !== options.userId)) {
      throw new Error("Your account changed. Please try again.");
    }
    if (refreshed) return refreshed;
    // A same-account refresh may have superseded this request's publish ticket.
  }
  throw new Error("Account refresh was superseded. Please try Restore purchases shortly.");
}

// A successful store operation is not a verified server entitlement. Always
// refresh database-backed UI, including when verification is pending or fails.
export async function completeBillingAction<T>(options: {
  store: () => Promise<T>;
  reconcile: () => Promise<VerifiedBilling>;
  refresh: () => Promise<void>;
  sdkHasPremium: (info: T) => boolean;
  wait?: (milliseconds: number) => Promise<void>;
}) {
  let info: T;
  try {
    info = await options.store();
  } catch (error) {
    const failure = error as { name?: string; userCancelled?: boolean } | null;
    if (failure?.name === "BillingAccountChangedError" || failure?.userCancelled === true) throw error;
    // The store may have completed a transaction before a network/native error.
    // Recover authoritative state, but do not turn an SDK failure into success.
    try { await options.reconcile(); } finally { await options.refresh(); }
    throw error;
  }
  const attempts = options.sdkHasPremium(info) ? 4 : 1;
  let snapshot: VerifiedBilling | null = null;
  let failure: unknown;
  try {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        snapshot = await options.reconcile();
        failure = undefined;
        if (snapshot.isPremium) break;
      } catch (error) {
        failure = error;
      }
      if (attempt + 1 < attempts) {
        await (options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(1000 * (attempt + 1));
      }
    }
  } finally {
    await options.refresh();
  }
  if (failure) throw failure;
  if (!snapshot) throw new Error("Billing confirmation is pending. Please try Restore purchases shortly.");
  return { snapshot, hadStoreEntitlement: options.sdkHasPremium(info) };
}
