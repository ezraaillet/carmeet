import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { seedE2E } from "./seed.mjs";

const userGemHome = `${process.env.HOME}/.gem/homebrew`;
const userGemBin = `${userGemHome}/bin`;
const portableRubyBin = "/usr/local/Homebrew/Library/Homebrew/vendor/portable-ruby/current/bin";
const useUserCocoaPods = existsSync(`${userGemBin}/pod`) && existsSync(`${portableRubyBin}/ruby`);
if (useUserCocoaPods) {
  process.env.GEM_HOME = userGemHome;
  process.env.GEM_PATH = userGemHome;
}
process.env.PATH = [
  `${process.env.HOME}/.maestro/bin`,
  "/Applications/OrbStack.app/Contents/MacOS/xbin",
  ...(useUserCocoaPods ? [portableRubyBin, userGemBin] : []),
  "/usr/local/bin",
  process.env.PATH,
].filter(Boolean).join(":");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) throw new Error(`${command} failed with status ${result.status ?? "unknown"}`);
}

function capture(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
  return result.stdout.trim();
}

async function prepareLocalBackend() {
  const workdir = ".e2e/backend";
  await rm(workdir, { recursive: true, force: true });
  await mkdir(`${workdir}/supabase`, { recursive: true });
  await cp("supabase/migrations", `${workdir}/supabase/migrations`, { recursive: true });
  await cp("supabase/functions", `${workdir}/supabase/functions`, { recursive: true });
  await cp("supabase/seed.sql", `${workdir}/supabase/seed.sql`);
  let config = await readFile("supabase/config.toml", "utf8");
  config = config.replace(/^project_id\s*=.*$/m, 'project_id = "carmeet-e2e"')
    .replace(/\b543(\d{2})\b/g, (_match, suffix) => `553${suffix}`);
  await writeFile(`${workdir}/supabase/config.toml`, config, { mode: 0o600 });
  run("npx", ["supabase", "start", "--workdir", workdir]);
  run("npx", ["supabase", "db", "reset", "--workdir", workdir]);
  const status = JSON.parse(capture("npx", ["supabase", "status", "--workdir", workdir, "-o", "json"]));
  const value = (...names) => names.map((name) => status[name]).find(Boolean);
  const url = value("API_URL", "api_url");
  const anon = value("ANON_KEY", "anon_key", "PUBLISHABLE_KEY", "publishable_key");
  const service = value("SERVICE_ROLE_KEY", "service_role_key", "SECRET_KEY", "secret_key");
  if (!url || !anon || !service) throw new Error("Supabase status did not return local API, anon, and service-role values.");
  return { url, anon, service };
}

function selectDevice() {
  const devices = Object.values(JSON.parse(capture("xcrun", ["simctl", "list", "devices", "available", "--json"])).devices)
    .flat().filter((device) => device.isAvailable && /^iPhone/.test(device.name));
  const requested = process.env.E2E_IOS_DEVICE;
  const selected = requested ? devices.find((device) => device.udid === requested || device.name === requested)
    : devices.find((device) => device.state === "Booted") ?? devices[0];
  if (!selected) throw new Error(requested ? `Requested iPhone simulator is unavailable: ${requested}` : "No available iPhone simulator found");
  return selected.udid;
}

async function main() {
  await mkdir(".e2e/artifacts", { recursive: true });
  const startedAt = new Date().toISOString();
  let outcome = "failed";
  let device = null;
  let flow = process.env.E2E_FLOW ?? ".maestro/flows";
  try {
    run("node", ["scripts/e2e/doctor.mjs"]);
  const remote = process.env.E2E_SUPABASE_URL;
  const backend = remote ? {
    url: remote,
    anon: process.env.E2E_SUPABASE_ANON_KEY,
    service: process.env.E2E_SUPABASE_SERVICE_ROLE_KEY,
  } : await prepareLocalBackend();
  if (!backend.anon || !backend.service) throw new Error("E2E backend keys are incomplete.");
  const env = { ...process.env, E2E_SUPABASE_URL: backend.url,
    E2E_SUPABASE_SERVICE_ROLE_KEY: backend.service,
    EXPO_PUBLIC_SUPABASE_URL: backend.url, EXPO_PUBLIC_SUPABASE_ANON_KEY: backend.anon };
  Object.assign(process.env, env);
  device = selectDevice();
  if (process.env.E2E_SKIP_BUILD !== "1") {
    run("npx", ["expo", "run:ios", "--configuration", "Release", "--device", device], { env });
  }
  // Seed immediately before UI execution so active-location fixtures are fresh.
  const fixtures = await seedE2E();
  const testEnv = { ...env, E2E_PRIVATE_MEET_ID: fixtures.privateMeetId };
  const maestroVariables = { E2E_PRIVATE_MEET_ID: fixtures.privateMeetId };
  for (const [role, user] of Object.entries(fixtures.users)) {
    const emailKey = `E2E_${role.toUpperCase()}_EMAIL`;
    const passwordKey = `E2E_${role.toUpperCase()}_PASSWORD`;
    testEnv[emailKey] = maestroVariables[emailKey] = user.email;
    testEnv[passwordKey] = maestroVariables[passwordKey] = user.password;
  }
  const maestroEnv = Object.entries(maestroVariables)
    .flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  run("maestro", ["test", ...maestroEnv, flow, "--format", "junit", "--output", ".e2e/artifacts/maestro.xml"], { env: testEnv });
  outcome = "passed";
  } finally {
    await writeFile(".e2e/artifacts/last-run.json", `${JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), outcome, device, flow }, null, 2)}\n`);
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
