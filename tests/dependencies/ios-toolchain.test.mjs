import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyIosToolchain } from '../../scripts/verify-ios-toolchain.mjs';

const runner = (xcode, sdk) => (command, args) => {
  if (command === 'xcodebuild') {
    assert.deepEqual(args, ['-version']);
    return xcode;
  }
  assert.equal(command, 'xcrun');
  assert.deepEqual(args, ['--sdk', 'iphoneos', '--show-sdk-version']);
  return sdk;
};

test('iOS toolchain gate verifies Xcode and the selected iPhoneOS SDK independently', () => {
  assert.deepEqual(verifyIosToolchain(runner('Xcode 26.0\nBuild version 17A324\n', '26.0\n')),
    { xcodeVersion: '26.0', sdkVersion: '26.0' });
  assert.deepEqual(verifyIosToolchain(runner('Xcode 26.2\nBuild version 17C52\n', '26.2\n')),
    { xcodeVersion: '26.2', sdkVersion: '26.2' });
  for (const [xcode, sdk] of [
    ['Xcode 16.4\n', '18.5'], ['Xcode 26.0\n', '18.5'],
    ['Xcode 16.4\n', '26.0'], ['invalid', '26.0'], ['Xcode 26.0\n', 'invalid'],
  ]) assert.throws(() => verifyIosToolchain(runner(xcode, sdk)), /Xcode 26/);
});
