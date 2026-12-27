import { pathToFileURL } from 'node:url';
import { validateHostedDocumentUrl, validateSupportConfiguration } from '../features/support/supportLinks.ts';

// Inspect legacy public-key metadata only, not signatures or credential validity.
function legacyRole(value) {
  if (typeof value !== 'string' || value.length > 16384 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) return null;
  try { return JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8')).role; }
  catch { return null; }
}

function publicHttps(value) {
  if (!validateHostedDocumentUrl(value)) return false;
  const host = new URL(value).hostname.toLowerCase().replace(/\.$/, '');
  return host.includes('.') && !/^[\d.]+$/.test(host) && !host.includes(':')
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && !/(^|\.)(localhost|local|internal|test|invalid|example|example\.com|example\.net|example\.org)$/.test(host);
}

export function validateReleaseEnvironment(env, { submission = false } = {}) {
  const { errors } = validateSupportConfiguration(env);
  if (!publicHttps(env.EXPO_PUBLIC_SUPABASE_URL)) {
    errors.push('EXPO_PUBLIC_SUPABASE_URL must be a public HTTPS project URL.');
  }
  const key = env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
  if (typeof key !== 'string' || (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key) && legacyRole(key) !== 'anon')) {
    errors.push('EXPO_PUBLIC_SUPABASE_ANON_KEY must be a Supabase publishable key or legacy anon key, never a service-role key.');
  }
  if (!/^appl_[A-Za-z0-9]+$/.test(env.EXPO_PUBLIC_REVENUECAT_IOS_API_KEY ?? '')) {
    errors.push('EXPO_PUBLIC_REVENUECAT_IOS_API_KEY must be the Apple public SDK key (appl_ prefix).');
  }
  const publicCredentials = Object.entries(env).filter(([name]) => name.startsWith('EXPO_PUBLIC_'));
  if (publicCredentials.some(([name, value]) => value && (
    /SERVICE_ROLE|SECRET|PRIVATE_KEY/i.test(name) || /^(sb_secret_|sk_)/.test(value) || legacyRole(value) === 'service_role'
  ))) errors.push('Public environment must not contain server credential names or values. Remove them and rotate exposed credentials.');
  if (submission && !publicHttps(env.EXPO_PUBLIC_PRIVACY_URL)) {
    errors.push('Submission requires EXPO_PUBLIC_PRIVACY_URL to be a real public HTTPS privacy policy URL, not a local or example address.');
  }
  return { valid: errors.length === 0, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const mode = args[0];
  if (args.length > 1 || (mode && !['--eas-build', '--submission'].includes(mode))) {
    console.error('Usage: release-preflight.mjs [--eas-build | --submission]');
    process.exitCode = 1;
  } else if (mode === '--eas-build' && process.env.EAS_BUILD_PROFILE !== 'production'
    && process.env.EAS_BUILD_ENVIRONMENT !== 'production') {
    console.log('Release preflight skipped: not an EAS production build.');
  } else {
    const result = validateReleaseEnvironment(process.env, { submission: mode === '--submission' });
    if (!result.valid) {
      console.error('Release preflight failed (process environment only; no dotenv or EAS environment was loaded):');
      for (const error of result.errors) console.error(`- ${error}`);
      process.exitCode = 1;
    } else {
      console.log(`Release ${mode === '--submission' ? 'submission' : 'build'} configuration preflight passed. Values were not printed; live services, policies and device acceptance remain unverified.`);
    }
  }
}
