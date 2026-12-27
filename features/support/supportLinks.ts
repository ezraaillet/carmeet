export type SupportEnvironment = {
  EXPO_PUBLIC_SUPPORT_URL?: string;
  EXPO_PUBLIC_PRIVACY_URL?: string;
  EXPO_PUBLIC_TERMS_URL?: string;
};

export function validateHostedDocumentUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value || /\s|[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function validateSupportUrl(value: unknown): string | null {
  const https = validateHostedDocumentUrl(value);
  if (https) return https;
  if (typeof value !== "string" || !/^mailto:/i.test(value) || /\s/.test(value)) return null;
  try {
    const decoded = decodeURIComponent(value);
    if (/[\r\n\u0000-\u001f\u007f]/.test(decoded)) return null;
    const url = new URL(value);
    const address = decodeURIComponent(url.pathname);
    if (url.hash || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(address)) return null;
    const [local, domain] = address.split("@");
    if (address.length > 254 || local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..") ||
      !domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
    for (const key of url.searchParams.keys()) if (key !== "subject" && key !== "body") return null;
    return url.href;
  } catch { return null; }
}

// Pure validation for build preflight. Only support is required; hosted documents
// are optional because substantive documents are also available inside the app.
export function validateSupportConfiguration(env: SupportEnvironment) {
  const supportUrl = validateSupportUrl(env.EXPO_PUBLIC_SUPPORT_URL);
  const privacyUrl = validateHostedDocumentUrl(env.EXPO_PUBLIC_PRIVACY_URL);
  const termsUrl = validateHostedDocumentUrl(env.EXPO_PUBLIC_TERMS_URL);
  const errors: string[] = [];
  if (!supportUrl) errors.push("EXPO_PUBLIC_SUPPORT_URL must be a configured HTTPS URL or valid mailto address.");
  if (env.EXPO_PUBLIC_PRIVACY_URL && !privacyUrl) errors.push("EXPO_PUBLIC_PRIVACY_URL must be an HTTPS URL.");
  if (env.EXPO_PUBLIC_TERMS_URL && !termsUrl) errors.push("EXPO_PUBLIC_TERMS_URL must be an HTTPS URL.");
  return { supportUrl, privacyUrl, termsUrl, errors, valid: errors.length === 0 };
}

export function getSupportLinks() {
  // Literal accesses are required for Expo's public environment substitution.
  return validateSupportConfiguration({
    EXPO_PUBLIC_SUPPORT_URL: process.env.EXPO_PUBLIC_SUPPORT_URL,
    EXPO_PUBLIC_PRIVACY_URL: process.env.EXPO_PUBLIC_PRIVACY_URL,
    EXPO_PUBLIC_TERMS_URL: process.env.EXPO_PUBLIC_TERMS_URL,
  });
}
