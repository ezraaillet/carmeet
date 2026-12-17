import Purchases, {
  type CustomerInfo,
  type PurchasesOffering,
  type PurchasesPackage,
} from "react-native-purchases";
import { Platform } from "react-native";

import { PREMIUM_ENTITLEMENT_ID } from "./premiumFeatures";
import { supabase } from "@/database/supabase";
import { createBillingClient, platformBillingKey } from "./billingClient";
import { createReconciliationFlight } from "./reconciliationFlight";
import { parseVerifiedBilling } from "./purchaseFlow";

const iosApiKey = process.env.EXPO_PUBLIC_REVENUECAT_IOS_API_KEY;
const androidApiKey = process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_API_KEY;

const apiKey = platformBillingKey(Platform.OS, iosApiKey, androidApiKey);
const client = createBillingClient(Purchases, apiKey, async () => {
  const { data, error } = await supabase.auth.getSession();
  return error ? null : data.session?.user.id ?? null;
});

export function isBillingConfigured() {
  return Boolean(apiKey);
}

export async function configureBilling(userId: string | null) {
  if (Platform.OS === "web" || !apiKey) return;
  await client.setUser(userId);
}

async function withUser<T>(userId: string, operation: () => Promise<T>) {
  if (!isBillingConfigured()) throw new Error("Purchases are not configured for this platform.");
  await client.setUser(userId);
  return client.run(userId, operation);
}

export async function getPremiumOffering(userId: string): Promise<PurchasesOffering | null> {
  return withUser(userId, async () => {
    const offerings = await Purchases.getOfferings();
    return offerings.all.default ?? null;
  });
}

export async function purchasePremiumPackage(
  userId: string,
  purchasePackage: PurchasesPackage,
): Promise<CustomerInfo> {
  return withUser(userId, async () => {
    const { customerInfo } = await Purchases.purchasePackage(purchasePackage);
    return customerInfo;
  });
}

export async function restorePremiumPurchases(userId: string): Promise<CustomerInfo> {
  return withUser(userId, () => Purchases.restorePurchases());
}

export function hasPremiumEntitlement(customerInfo: CustomerInfo) {
  return Boolean(customerInfo.entitlements.active[PREMIUM_ENTITLEMENT_ID]);
}

const reconcile = createReconciliationFlight({
  getSession: () => supabase.auth.getSession(),
  invoke: (accessToken) => supabase.functions.invoke("reconcile-billing", {
    body: {},
    headers: { Authorization: `Bearer ${accessToken}` },
  }),
});

export async function reconcilePremium(userId: string) {
  return parseVerifiedBilling(await reconcile(userId));
}
