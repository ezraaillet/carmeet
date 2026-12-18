import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness, markerModule, text } from './harness.mjs';

const avatar = { userId: '7-uuid', uri: null, initials: '?', borderColor: 'red', isPremium: false };
const coordinate = { latitude: 30, longitude: -92 };
const marker = f => f.nodes(node => node.type === 'Marker')[0];
const image = f => f.nodes(node => node.type === 'Image')[0];
const layout = f => f.nodes(node => typeof node.props?.onLayout === 'function')[0].props.onLayout();

for (const platform of ['ios', 'android']) {
  test(`${platform}: fallback layout, deferred profile, image completion and stable GPS identity`, async () => {
    const f = harness();
    const { UserMapMarker, getMarkerInitials } = await markerModule(f, platform);
    assert.equal(getMarkerInitials('  '), '?');
    f.setRoot(UserMapMarker, { avatar, coordinate });
    assert.equal(text(f.tree), '?');
    assert.equal(marker(f).props.tracksViewChanges, true);
    layout(f); f.render(); f.advance(100);
    assert.equal(marker(f).props.tracksViewChanges, false);
    assert.equal(marker(f).props.ref.current.redraws, platform === 'android' ? 1 : 0);

    const loadedAvatar = { ...avatar, uri: 'https://example.test/avatar', initials: 'AB' };
    let ready = 0;
    f.setRoot(UserMapMarker, { avatar: loadedAvatar, coordinate, onReady: () => ready++ });
    const nativeMarker = marker(f).props.ref.current;
    layout(f); f.render(); f.advance(1000);
    assert.equal(marker(f).props.tracksViewChanges, true, 'Layout alone is not image readiness');
    assert.equal(ready, 0);
    image(f).props.onLoad(); f.render(); f.advance(100);
    assert.equal(marker(f).props.tracksViewChanges, false);
    assert.equal(ready, 1);
    f.setRoot(UserMapMarker, { avatar: { ...loadedAvatar }, coordinate: { latitude: 31, longitude: -93 } });
    assert.equal(marker(f).props.ref.current, nativeMarker, 'A GPS-only update does not remount');
    assert.equal(marker(f).props.tracksViewChanges, false);

    f.setRoot(UserMapMarker, { avatar: { ...loadedAvatar, borderColor: 'blue' }, coordinate });
    assert.notEqual(marker(f).props.ref.current, nativeMarker);
    assert.equal(marker(f).props.tracksViewChanges, true, 'Visual changes reset tracking');
    f.unmount();
  });
}

test('image errors, URI replacement and silent image timeouts render fallback and stop tracking', async () => {
  const f = harness();
  const { UserMapMarker } = await markerModule(f);
  f.setRoot(UserMapMarker, { avatar: { ...avatar, uri: 'broken' }, coordinate });
  layout(f); image(f).props.onError(); f.render(); f.advance(100);
  assert.equal(image(f), undefined);
  assert.equal(text(f.tree), '?');
  assert.equal(marker(f).props.tracksViewChanges, false);

  f.setRoot(UserMapMarker, { avatar: { ...avatar, uri: 'replacement' }, coordinate });
  layout(f); f.render();
  assert.equal(image(f).props.source.uri, 'replacement');
  assert.equal(image(f).props.cachePolicy, 'memory-disk');
  f.advance(3000);
  f.setRoot(UserMapMarker, { avatar: { ...avatar, uri: 'replacement' }, coordinate: { latitude: 32, longitude: -92 } });
  f.advance(1600);
  assert.equal(image(f), undefined, 'GPS rerenders do not extend image deadline');
  assert.equal(text(f.tree), '?');
  assert.equal(marker(f).props.tracksViewChanges, false);
  f.unmount();
});

test('individual Premium markers show a check badge without changing cluster previews', async () => {
  const f = harness();
  const { UserMapMarker, ClusterMapMarker } = await markerModule(f);
  f.setRoot(UserMapMarker, { avatar: { ...avatar, isPremium: true }, coordinate });
  assert.match(text(f.tree), /✓/);
  assert.equal(f.nodes(node => node.props?.accessibilityLabel === 'Premium').length, 1);
  f.setRoot(ClusterMapMarker, { coordinate, count: 4, offsetAboveCurrentUser: false,
    avatars: [{ ...avatar, isPremium: true }, { ...avatar, userId: 'other' }] });
  assert.equal(f.nodes(node => node.props?.accessibilityLabel === 'Premium').length, 0);
  f.unmount();
});

test('tracking has a hard deadline even if native layout never arrives', async () => {
  const f = harness();
  const { UserMapMarker } = await markerModule(f);
  f.setRoot(UserMapMarker, { avatar, coordinate });
  f.advance(6000);
  assert.equal(marker(f).props.tracksViewChanges, false);
  f.unmount();
});

test('cluster count remains legitimate while each preview independently settles', async () => {
  const f = harness();
  const { ClusterMapMarker } = await markerModule(f, 'android');
  f.setRoot(ClusterMapMarker, { coordinate, count: 4, offsetAboveCurrentUser: false,
    avatars: [avatar, { ...avatar, userId: 'other', uri: 'photo', initials: 'AB' }] });
  layout(f); f.render(); f.advance(100);
  assert.match(text(f.tree), /4/);
  assert.equal(marker(f).props.tracksViewChanges, true);
  image(f).props.onError(); f.render(); f.advance(100);
  assert.equal(marker(f).props.tracksViewChanges, false);
  assert.match(text(f.tree), /\?AB4/);
  f.unmount();
});
