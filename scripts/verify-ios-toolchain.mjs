import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function verifyIosToolchain(run = execFileSync) {
  const xcode = run('xcodebuild', ['-version'], { encoding: 'utf8' });
  const xcodeVersion = /^Xcode (\d+(?:\.\d+)*)\s*$/m.exec(xcode)?.[1];
  const sdkVersion = run('xcrun', ['--sdk', 'iphoneos', '--show-sdk-version'], { encoding: 'utf8' }).trim();
  if (!xcodeVersion || Number(xcodeVersion.split('.')[0]) < 26 ||
    !/^\d+(?:\.\d+)*$/.test(sdkVersion) || Number(sdkVersion.split('.')[0]) < 26) {
    throw new Error('Production iOS builds require Xcode 26+ and the iOS 26+ SDK.');
  }
  return { xcodeVersion, sdkVersion };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.env.EAS_BUILD_PLATFORM === 'ios') {
  const result = verifyIosToolchain();
  console.log(`Verified iOS toolchain: Xcode ${result.xcodeVersion}, iOS SDK ${result.sdkVersion}`);
}
