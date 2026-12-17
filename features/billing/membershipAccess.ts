export type BillingEnvironment = "PRODUCTION" | "SANDBOX";

export type PremiumMembership = {
  plan: string;
  status: string;
  provider?: string | null;
  billing_provider?: string | null;
  billing_environment?: string | null;
  billing_entitlement_id?: string | null;
  provider_product_id?: string | null;
  current_period_end?: string | null;
};

export function hasPremiumMembership(
  membership: PremiumMembership | null | undefined,
  now = Date.now(),
) {
  if (membership?.plan !== "premium" || membership.status !== "active") return false;
  if (membership.current_period_end != null && !(Date.parse(membership.current_period_end) > now)) return false;
  if ((membership.provider ?? membership.billing_provider) !== "revenuecat") return true;
  return membership.billing_environment === "PRODUCTION" &&
    membership.billing_entitlement_id === "premium" &&
    (membership.current_period_end != null || membership.provider_product_id === "lifetime");
}

export type SandboxAccess = {
  isPremium: boolean;
  environment: BillingEnvironment;
  accessScope: "production" | "sandbox" | "none";
  productId: "monthly" | "yearly" | "lifetime" | null;
  expiresAt: string | null;
};

// This unlocks test UI only. Production SQL gates never accept this lease.
export function hasSandboxAccess(access: SandboxAccess | null | undefined, now = Date.now()) {
  return access?.isPremium === true && access.accessScope === "sandbox" &&
    access.environment === "SANDBOX" && ['monthly', 'yearly', 'lifetime'].includes(access.productId ?? '') &&
    access.expiresAt !== null && Date.parse(access.expiresAt) > now;
}
