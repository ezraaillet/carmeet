import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

process.env.PATH = [
  `${process.env.HOME}/.maestro/bin`,
  "/Applications/OrbStack.app/Contents/MacOS/xbin",
  "/usr/local/bin",
  process.env.PATH,
].filter(Boolean).join(":");

function check(label, command, args = ["--version"]) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  const ok = result.status === 0;
  console.log(`${ok ? "PASS" : "MISSING"} ${label}${ok ? `: ${(result.stdout || result.stderr).trim().split("\n")[0]}` : ""}`);
  return ok;
}

function simulator() {
  const result = spawnSync("xcrun", ["simctl", "list", "devices", "available", "--json"], { encoding: "utf8" });
  if (result.status !== 0) return false;
  try {
    const devices = Object.values(JSON.parse(result.stdout).devices).flat();
    return devices.some((device) => device.isAvailable && /^iPhone/.test(device.name));
  } catch { return false; }
}

const xcodeApp = existsSync("/Applications/Xcode.app");
console.log(`${xcodeApp ? "PASS" : "MISSING"} Full Xcode: /Applications/Xcode.app`);
const checks = [
  xcodeApp && check("Xcode command line", "xcodebuild", ["-version"]),
  xcodeApp && simulator(),
  check("Docker-compatible engine", "docker", ["info"]),
  check("Maestro", "maestro", ["--version"]),
  check("Node", "node", ["--version"]),
];

if (checks.every(Boolean)) {
  console.log("E2E prerequisites are ready.");
} else {
  if (xcodeApp && !checks[1]) console.error("No available iPhone simulator runtime was found.");
  console.error("\nInstall/select full Xcode with an iOS simulator runtime, start Docker Desktop or OrbStack, and install Maestro before running npm run e2e:ios.");
  process.exitCode = 1;
}
