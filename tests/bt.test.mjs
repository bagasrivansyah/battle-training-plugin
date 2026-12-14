import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, keyPath, saveKey, loadKey } from "../scripts/bt.mjs";

test("parseArgs splits positionals, --flag value and --flag=value", () => {
  const { positional, flags } = parseArgs(
    ["test", "bot.js", "--seeds", "20", "--vs=brawler,hunter", "--profile"]);
  assert.deepEqual(positional, ["test", "bot.js"]);
  assert.equal(flags.seeds, "20");
  assert.equal(flags.vs, "brawler,hunter");
  assert.equal(flags.profile, true);
});

test("keyPath defaults under ~/.config and honours the env override", () => {
  assert.equal(keyPath({}, "/home/x"), "/home/x/.config/battle-training/key");
  assert.equal(keyPath({ BATTLE_TRAINING_KEY_FILE: "/tmp/k" }, "/home/x"), "/tmp/k");
});

test("saveKey writes mode 0600 and loadKey reads it back", () => {
  const home = mkdtempSync(join(tmpdir(), "bt-test-"));
  const p = saveKey("secret-key", {}, home);
  assert.equal(readFileSync(p, "utf8").trim(), "secret-key");
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.equal(loadKey({}, home), "secret-key");
});

test("loadKey prefers the environment and returns null when absent", () => {
  assert.equal(loadKey({ BATTLE_TRAINING_KEY: " env-key " }, "/nonexistent"), "env-key");
  assert.equal(loadKey({}, "/nonexistent"), null);
});

test("example controller parses and exposes draft/hello/tick", () => {
  const src = readFileSync(new URL("../examples/controller.js", import.meta.url), "utf8");
  const g = {};
  new Function("globalThis", src)(g);
  assert.equal(typeof g.controller.draft, "function");
  assert.equal(typeof g.controller.hello, "function");
  assert.equal(typeof g.controller.tick, "function");
  const draft = g.controller.draft({
    draft: { roster: ["scout", "mbt", "artillery", "drone", "missile", "engineer", "apc"],
             costs: { scout: 2, mbt: 4, artillery: 4, drone: 2, missile: 4, engineer: 3, apc: 3 },
             budget: 12 },
  });
  assert.ok(Array.isArray(draft) && draft.length >= 3 && draft.length <= 5);
});
