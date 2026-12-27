import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness, loadTs, native, text } from '../map/harness.mjs';

const clock = { setTimeout, clearTimeout };
const support = await loadTs('features/support/supportLinks.ts', {}, clock);
const documents = await loadTs('features/support/legalDocuments.ts', {}, clock);

test('support validation accepts only HTTPS or safe valid mailto; optional hosted documents require HTTPS', () => {
  for (const value of ['https://support.example.test/help', 'mailto:help@example.test', 'mailto:help@example.test?subject=App%20support']) {
    assert.ok(support.validateSupportUrl(value), value);
  }
  for (const value of [undefined, '', 'http://support.example.test', 'javascript:alert(1)', 'file:///support', '//example.test',
    'https://user:pass@example.test', 'https://example.test/a b', 'mailto:', 'mailto:not-an-email', 'mailto:help@example.test%0d%0aBcc:evil@example.test',
    'mailto:first..last@example.test', 'mailto:.first@example.test', 'mailto:first.@example.test', 'mailto:help@example..test', 'mailto:help@sub-.example.test',
    'mailto:help@example.test?bcc=other@example.test', 'mailto:help@example.test?subject=Injected%0AHeader']) {
    assert.equal(support.validateSupportUrl(value), null, String(value));
  }
  const missing = support.validateSupportConfiguration({});
  assert.equal(missing.valid, false); assert.equal(missing.supportUrl, null); assert.equal(missing.errors.length, 1);
  const valid = support.validateSupportConfiguration({ EXPO_PUBLIC_SUPPORT_URL: 'mailto:help@example.test',
    EXPO_PUBLIC_PRIVACY_URL: 'https://example.test/privacy', EXPO_PUBLIC_TERMS_URL: 'https://example.test/terms' });
  assert.equal(valid.valid, true); assert.deepEqual(valid.errors, []);
  const invalid = support.validateSupportConfiguration({ EXPO_PUBLIC_SUPPORT_URL: 'https://example.test/support',
    EXPO_PUBLIC_PRIVACY_URL: 'mailto:privacy@example.test', EXPO_PUBLIC_TERMS_URL: 'http://example.test/terms' });
  assert.equal(invalid.valid, false); assert.equal(invalid.errors.length, 2); assert.equal(invalid.privacyUrl, null); assert.equal(invalid.termsUrl, null);
});

async function fixture(options = {}) {
  const host = harness(), urls = [], routes = [];
  const { default: Screen } = await loadTs('app/legal.tsx', {
    react: host.react, 'react/jsx-runtime': host.runtime,
    'react-native': { ...native, Linking: { openURL: async url => { urls.push(url); if (options.fail) throw new Error('No handler'); } } },
    'expo-router': { useLocalSearchParams: () => options.params ?? {}, useRouter: () => ({ replace: route => routes.push(route) }) },
    '@/features/support/legalDocuments': documents,
    '@/features/support/supportLinks': { getSupportLinks: () => support.validateSupportConfiguration(options.env ?? {}) },
  }, host.clock);
  host.setRoot(Screen);
  return { host, urls, routes,
    press(label) {
      const matches = host.nodes(node => node.type === 'Pressable' && text(node).startsWith(label));
      assert.equal(matches.length, 1, label); matches[0].props.onPress(); host.render();
    },
  };
}

test('privacy screen supplies actual processing, withdrawal and retention limits without fabricated support', async () => {
  const f = await fixture();
  const content = text(f.host.tree);
  for (const pattern of [/Privacy Policy/, /Supabase/, /Expo/, /RevenueCat and Apple/, /latitude and longitude/,
    /last-known/, /background tracking/, /home-area coordinate and radius/, /withdraw location consent/,
    /Export my data and Delete account/, /moderation/i, /Billing, transaction and entitlement records/,
    /backups/, /not a guarantee of immediate byte-level cleanup/, /does not cancel an Apple subscription/,
    /Support contact is not configured/]) assert.match(content, pattern);
  assert.doesNotMatch(content, /policy summary|Contact support|@cruizr|within \d+ (hours|days)/);
  assert.equal(f.host.nodes(node => node.type === 'Pressable').length, 0);
  f.host.unmount();
});

test('terms screen includes UGC safety/reporting, independent subscription cancellation, lifetime and restore controls', async () => {
  const f = await fixture({ params: { document: 'terms', returnTo: '/edit-profile' },
    env: { EXPO_PUBLIC_SUPPORT_URL: 'https://example.test/support', EXPO_PUBLIC_TERMS_URL: 'https://example.test/terms' } });
  const content = text(f.host.tree);
  for (const pattern of [/Terms of Service/, /illegal racing/, /report controls/, /blocking controls/, /appeal/,
    /Auto-renewing subscriptions/, /does not cancel an Apple subscription/, /lifetime one-time purchase/,
    /Restore purchases/, /not a representation that custom terms have been approved/]) assert.match(content, pattern);
  f.press('Contact support'); f.press('Open hosted terms'); f.press('Apple Standard EULA'); f.press('Manage Apple subscriptions');
  await f.host.drain();
  assert.deepEqual(f.urls, ['https://example.test/support', 'https://example.test/terms',
    'https://www.apple.com/legal/internet-services/itunes/dev/stdeula/', 'https://apps.apple.com/account/subscriptions']);
  f.host.nodes(node => node.type === 'Text' && text(node) === 'Go back')[0].props.onPress();
  assert.deepEqual(f.routes, ['/edit-profile']); f.host.unmount();
});

test('legal opens configured mailto/privacy links, handles URL failures, rejects duplicate route params and unsafe environment', async () => {
  const f = await fixture({ params: { document: ['terms'], returnTo: ['/edit-profile'] }, fail: true,
    env: { EXPO_PUBLIC_SUPPORT_URL: 'mailto:help@example.test', EXPO_PUBLIC_PRIVACY_URL: 'https://example.test/privacy' } });
  assert.match(text(f.host.tree), /Privacy Policy/);
  f.press('Contact support'); await f.host.drain();
  assert.match(text(f.host.tree), /Could not open the link/);
  f.press('Open hosted privacy policy'); await f.host.drain();
  assert.deepEqual(f.urls, ['mailto:help@example.test', 'https://example.test/privacy']);
  f.host.nodes(node => node.type === 'Text' && text(node) === 'Go back')[0].props.onPress();
  assert.deepEqual(f.routes, ['/map']); f.host.unmount();
  const g = await fixture({ env: { EXPO_PUBLIC_SUPPORT_URL: 'javascript:alert(1)', EXPO_PUBLIC_PRIVACY_URL: 'http://example.test/privacy' } });
  assert.match(text(g.host.tree), /Support contact is not configured/);
  assert.equal(g.host.nodes(node => node.type === 'Pressable').length, 0); g.host.unmount();
});
