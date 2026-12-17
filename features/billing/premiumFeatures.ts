export const PREMIUM_ENTITLEMENT_ID = "premium";
export const PREMIUM_PRODUCTS = {
  monthly: { title: "Monthly", detail: "Auto-renews monthly" },
  yearly: { title: "Yearly", detail: "Auto-renews yearly" },
  lifetime: { title: "Lifetime", detail: "One-time purchase" },
} as const;

export function premiumProductId(identifier: string): keyof typeof PREMIUM_PRODUCTS | null {
  return Object.hasOwn(PREMIUM_PRODUCTS, identifier)
    ? identifier as keyof typeof PREMIUM_PRODUCTS : null;
}

export const PREMIUM_FEATURES = [
  {
    key: "meet_creation",
    title: "Create public and private meets",
    description: "Host events and invite drivers to your own map pins.",
  },
  {
    key: "meet_attendance",
    title: "Meet attendance tools",
    description: "Track Going and Interested drivers on your meets.",
  },
  {
    key: "profile_socials",
    title: "Profile social links",
    description: "Show supported social handles on your profile.",
  },
  {
    key: "profile_customization",
    title: "Premium profile customization",
    description: "Use a custom accent color and premium profile styling.",
  },
] as const;
