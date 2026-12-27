import { mkdir, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";

const productionProject = "ysrfvhvkkbodjpuacbdk";
const fixturesPath = new URL("../../.e2e/fixtures.json", import.meta.url);

function configuration() {
  const url = process.env.E2E_SUPABASE_URL ?? process.env.EXPO_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.E2E_SUPABASE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) throw new Error("E2E_SUPABASE_URL and E2E_SUPABASE_SERVICE_ROLE_KEY are required.");
  const parsed = new URL(url);
  const local = ["127.0.0.1", "localhost", "host.docker.internal"].includes(parsed.hostname);
  const projectRef = parsed.hostname.endsWith(".supabase.co") ? parsed.hostname.split(".")[0] : null;
  if (projectRef === productionProject) throw new Error("Refusing to reset the known production Supabase project.");
  if (!local && (process.env.E2E_APPROVED_URL !== parsed.href.replace(/\/$/, "") || !projectRef || process.env.E2E_PROJECT_REF !== projectRef ||
    process.env.E2E_ALLOW_REMOTE_RESET !== `RESET-${projectRef}`)) {
    throw new Error("Remote reset refused. Use an isolated project and set E2E_PROJECT_REF plus E2E_ALLOW_REMOTE_RESET=RESET-<project-ref>.");
  }
  return { url, serviceKey, local, projectRef };
}

async function checked(label, promise) {
  const result = await promise;
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  return result.data;
}

async function removePreviousUsers(client) {
  const ids = [];
  for (let page = 1; ; page++) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage: 100 });
    if (error) throw error;
    const matches = data.users.filter((user) => user.app_metadata?.cruizr_e2e === true);
    ids.push(...matches.map((user) => user.id));
    if (data.users.length < 100) break;
  }
  if (!ids.length) return;
  // Safety/audit tables intentionally retain deleted-user evidence in production;
  // deterministic E2E fixtures remove only rows tied to marked E2E identities.
  for (const [table, filter] of [
    ["moderation_actions", `admin_id.in.(${ids.join(",")}),target_user_id.in.(${ids.join(",")})`],
    ["moderation_appeals", `user_id.in.(${ids.join(",")}),reviewer_id.in.(${ids.join(",")})`],
    ["content_reports", `reporter_id.in.(${ids.join(",")}),reported_user_id.in.(${ids.join(",")})`],
  ]) {
    const { error } = await client.from(table).delete().or(filter);
    if (error) throw new Error(`Clean ${table}: ${error.message}`);
  }
  for (const id of ids) {
    const { error } = await client.auth.admin.deleteUser(id);
    if (error) throw new Error(`Delete E2E user: ${error.message}`);
  }
}

async function createUser(client, role, password) {
  const email = `e2e+${role}@cruizr.invalid`;
  const data = await checked(`Create ${role}`, client.auth.admin.createUser({
    email, password, email_confirm: true, app_metadata: { cruizr_e2e: true, role },
  }));
  return { id: data.user.id, email, password };
}

export async function seedE2E() {
  const config = configuration();
  const client = createClient(config.url, config.serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  await removePreviousUsers(client);
  const password = `E2E-${randomBytes(12).toString("base64url")}a1!`;
  const users = {};
  for (const role of ["free", "host", "guest", "moderator", "blocked", "delete"]) {
    users[role] = await createUser(client, role, password);
  }
  await checked("Seed profiles", client.from("profiles").insert(Object.entries(users).map(([role, user]) => ({
    id: user.id, username: `e2e_${role}`, display_name: `E2E ${role[0].toUpperCase()}${role.slice(1)}`,
    location_visibility: role === "host" ? "everyone" : "none", onboarded: true,
    bio: `Deterministic ${role} fixture`, profile_visibility: "public",
  }))));
  await checked("Seed memberships", client.from("user_memberships").upsert(Object.entries(users).map(([role, user]) => ({
    user_id: user.id, plan: role === "host" ? "premium" : "free", status: "active",
    provider: role === "host" ? "manual" : null,
  })), { onConflict: "user_id" }));
  await checked("Seed moderator", client.from("moderation_admins").insert({ user_id: users.moderator.id }));
  await checked("Seed locations", client.from("locations").upsert([
    { user_id: users.host.id, lat: 37.3349, lng: -122.0090, updated_at: new Date().toISOString() },
    { user_id: users.free.id, lat: 37.3352, lng: -122.0094, updated_at: new Date().toISOString() },
  ]));
  const start = new Date(Date.now() + 86_400_000).toISOString();
  const end = new Date(Date.now() + 90_000_000).toISOString();
  const publicMeet = await checked("Seed public meet", client.from("meets").insert({
    title: "E2E Public Cruise", description: "Public fixture", location_name: "E2E Garage",
    address: "1 Infinite Loop", latitude: 37.3318, longitude: -122.0312,
    start_time: start, end_time: end, created_by: users.host.id, is_public: true,
  }).select("id").single());
  const privateMeet = await checked("Seed private meet", client.from("meets").insert({
    title: "E2E Private Cruise", description: "Private fixture", location_name: "E2E Private Garage",
    address: "Private fixture address", latitude: 37.3320, longitude: -122.0300,
    start_time: start, end_time: end, created_by: users.host.id, is_public: false,
  }).select("id").single());
  await checked("Seed friend request", client.from("friend_requests").insert({
    from_user_id: users.host.id, to_user_id: users.free.id, status: "pending",
  }));
  await checked("Seed private invitation", client.from("meet_invitations").insert({
    meet_id: privateMeet.id, invitee_id: users.guest.id, invited_by: users.host.id, status: "pending",
  }));
  await checked("Seed block", client.from("user_blocks").insert({
    blocker_id: users.blocked.id, blocked_id: users.host.id,
  }));
  await checked("Seed report", client.from("content_reports").insert({
    reporter_id: users.free.id, reported_meet_id: publicMeet.id, reason: "other",
    details: "Deterministic moderation queue fixture", status: "pending",
  }));
  const fixtures = {
    backend: config.local ? "local" : config.projectRef,
    users, publicMeetId: publicMeet.id, privateMeetId: privateMeet.id,
  };
  await mkdir(new URL("../../.e2e/", import.meta.url), { recursive: true });
  await writeFile(fixturesPath, `${JSON.stringify(fixtures, null, 2)}\n`, { mode: 0o600 });
  console.log(`Seeded isolated ${fixtures.backend} E2E backend with ${Object.keys(users).length} marked accounts.`);
  return fixtures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedE2E().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
