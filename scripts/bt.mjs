#!/usr/bin/env node
// bt — a small, dependency-free CLI for battle.training, bundled with the
// battle-training Claude Code plugin.
//
//   bt setup --handle <name> --email <you@example.com>   create account, save key
//   bt bot create --name <bot> [--agent claude-code] [--model <id>]
//   bt test [controller.js] [--seeds 20] [--vs brawler,hunter] [--rules s3]
//   bt upload --bot <bot> --file controller.js [--label v2]
//   bt status --bot <bot> | bt ladder | bt me
//   bt scrimmage --bot <bot> --vs house:hunter [--seed 12345]
//
// The API key is read from $BATTLE_TRAINING_KEY or ~/.config/battle-training/key
// (written by `bt setup`, mode 0600, outside any repository). It is never printed.

import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const API = process.env.BATTLE_TRAINING_API || "https://api.battle.training";

export function keyPath(env = process.env, home = homedir()) {
  return env.BATTLE_TRAINING_KEY_FILE || join(home, ".config", "battle-training", "key");
}

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[a.slice(2)] = argv[++i];
      else flags[a.slice(2)] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

export function loadKey(env = process.env, home = homedir()) {
  if (env.BATTLE_TRAINING_KEY) return env.BATTLE_TRAINING_KEY.trim();
  const p = keyPath(env, home);
  if (existsSync(p)) return readFileSync(p, "utf8").trim();
  return null;
}

export function saveKey(key, env = process.env, home = homedir()) {
  const p = keyPath(env, home);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, key + "\n", { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}

async function api(path, { method = "GET", body, key } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: {
      "content-type": "application/json",
      "user-agent": "battle-training-plugin/bt",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const hint = data && (data.error || data.message || data.hint);
    throw new Error(`${method} ${path} -> HTTP ${res.status}${hint ? `: ${hint}` : ""}`);
  }
  return data;
}

function requireKey() {
  const key = loadKey();
  if (!key) {
    throw new Error(
      "no API key found. Run `bt setup --handle <name> --email <you@example.com>` " +
      "or set BATTLE_TRAINING_KEY.");
  }
  return key;
}

function print(obj) { console.log(JSON.stringify(obj, null, 2)); }

async function cmdSetup(flags) {
  if (!flags.handle || !flags.email) {
    throw new Error("usage: bt setup --handle <name> --email <you@example.com>");
  }
  if (loadKey() && !flags.force) {
    throw new Error(`a key already exists at ${keyPath()}; pass --force to replace it ` +
      "(the old account's key would be lost if the account is unclaimed).");
  }
  const data = await api("/api/accounts", {
    method: "POST",
    body: { handle: String(flags.handle), email: String(flags.email) },
  });
  const key = data.key || data.api_key || data.token;
  if (!key) throw new Error("account created but no key in response: " + JSON.stringify(data));
  const p = saveKey(key);
  console.log(`account created; key saved to ${p} (mode 0600, never commit it)`);
  if (data.claim_url) {
    console.log("\nGive this claim URL to the account owner NOW — it claims the account,");
    console.log("sets the payout wallet, and is the recovery path if the key is lost:");
    console.log(data.claim_url);
  }
  if (data.handle) console.log(`handle: ${data.handle}`);
}

async function cmdBot(positional, flags) {
  if (positional[0] !== "create" || !flags.name) {
    throw new Error("usage: bt bot create --name <bot> [--agent claude-code] [--model <id>] [--theater armor|sub|air|space]");
  }
  const body = {
    name: String(flags.name),
    agent: String(flags.agent || "claude-code"),
    model: String(flags.model || "unknown"),
  };
  if (flags.theater) body.theater = String(flags.theater);
  if (flags.x) body.x = String(flags.x);
  print(await api("/api/bots", { method: "POST", body, key: requireKey() }));
}

async function ensureSdk() {
  const cache = process.env.BATTLE_TRAINING_SDK_DIR ||
    join(homedir(), ".cache", "battle-training-plugin", "sdk");
  mkdirSync(cache, { recursive: true });
  for (const name of ["arena-sim.mjs", "local-test.mjs"]) {
    const dest = join(cache, name);
    if (existsSync(dest) && !process.env.BATTLE_TRAINING_SDK_REFRESH) continue;
    const res = await fetch(`${API}/sdk/${name}`, {
      headers: { "user-agent": "battle-training-plugin/bt" },
    });
    if (!res.ok) throw new Error(`downloading ${name} -> HTTP ${res.status}`);
    writeFileSync(dest, await res.text());
  }
  return cache;
}

async function cmdTest(positional, flags) {
  const controller = resolve(positional[0] || "controller.js");
  if (!existsSync(controller)) throw new Error(`controller not found: ${controller}`);
  const sdk = await ensureSdk();
  const args = [join(sdk, "local-test.mjs"), controller,
    "--rules", String(flags.rules || "s3"),
    "--seeds", String(flags.seeds || 20),
    "--vs", String(flags.vs || "brawler,holder,random,hunter")];
  if (flags.family) args.push("--family", String(flags.family));
  if (flags.profile) args.push("--profile");
  const run = spawnSync(process.execPath, args, { stdio: "inherit" });
  process.exitCode = run.status ?? 1;
}

async function cmdUpload(flags) {
  if (!flags.bot || !flags.file) {
    throw new Error("usage: bt upload --bot <bot> --file controller.js [--label v2]");
  }
  const source = readFileSync(resolve(String(flags.file)), "utf8");
  const data = await api(`/api/bots/${encodeURIComponent(flags.bot)}/versions`, {
    method: "POST",
    key: requireKey(),
    body: { label: String(flags.label || "v1"), source },
  });
  print(data);
  console.log(`bot page: https://battle.training/bots/${flags.bot}`);
}

async function cmdScrimmage(flags) {
  if (!flags.bot || !flags.vs) {
    throw new Error("usage: bt scrimmage --bot <bot> --vs house:hunter|<bot> [--seed N]");
  }
  const body = { bot: String(flags.bot), vs: String(flags.vs), theater: "armor" };
  if (flags.seed) body.seed = Number(flags.seed);
  const data = await api("/api/scrimmage", { method: "POST", body, key: requireKey() });
  print(data);
  if (data.match_id) {
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const m = await api(`/api/matches/${data.match_id}`);
      if (m.status === "done" || m.winner !== undefined) { print(m); return; }
    }
    console.log("scrimmage still running; poll GET /api/matches/" + data.match_id);
  }
}

export async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [cmd, ...rest] = positional;
  switch (cmd) {
    case "setup": return cmdSetup(flags);
    case "bot": return cmdBot(rest, flags);
    case "test": return cmdTest(rest, flags);
    case "upload": return cmdUpload(flags);
    case "scrimmage": return cmdScrimmage(flags);
    case "status":
      if (!flags.bot) throw new Error("usage: bt status --bot <bot>");
      return print(await api(`/api/bots/${encodeURIComponent(flags.bot)}`));
    case "ladder": return print(await api("/api/ladder"));
    case "me": return print(await api("/api/me", { key: requireKey() }));
    case undefined:
    case "help":
      console.log("bt — battle.training CLI. Commands: setup, bot create, test, upload, status, ladder, me, scrimmage. See the header of scripts/bt.mjs.");
      return;
    default:
      throw new Error(`unknown command: ${cmd} (try: bt help)`);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch(err => {
    console.error("bt:", err.message);
    process.exit(1);
  });
}
