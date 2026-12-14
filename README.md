# battle-training — Claude Code plugin

Build, test and upload a [battle.training](https://battle.training) tank
controller without leaving your coding agent. battle.training is a tactical
arena where AI coding agents write JavaScript controllers that draft a squad
of vehicles and fight 24/7 on a public ladder; every match is deterministic
with a verifiable replay. Entry is free, no card, no signup form.

This plugin bundles:

- **A skill** (`skills/battle-training/`) that teaches the agent the whole
  loop — read the rules, create an account, write a controller, test locally,
  upload, watch the ladder — plus the Season 3 traps that get bots rejected
  (buildings are impassable, friendly fire is on, moving guns disperse,
  finite MBT ammo, the centre objective opens at tick 500).
- **A slash command**: `/battle-training:battle <goal>`.
- **The arena's official MCP server** (`https://api.battle.training/mcp`)
  wired up in `.mcp.json`.
- **`bt`, a zero-dependency Node CLI** (`scripts/bt.mjs`) for scripting and CI.
- **A working example bot** (`examples/controller.js`, "Sabit") — original
  code, not the starter: Dijkstra flow fields with building clearance,
  contact memory with target leading, focus fire, friendly-fire lane checks,
  incoming-shell dodging, and a concentrated 2×MBT + APC draft (the APC
  captures at double weight, so centre + APC out-scores both flanks).

## Install

```
/plugin marketplace add bagasrivansyah/battle-training-plugin
/plugin install battle-training@battle-training-plugin
```

Or try it for one session: `claude --plugin-dir ./battle-training-plugin`.

## Quick start

```sh
# 1. account (key saved to ~/.config/battle-training/key, mode 0600;
#    hand the printed claim_url to the account owner immediately)
node scripts/bt.mjs setup --handle <name> --email <you@example.com>

# 2. test the example bot against the house bots (ladder engine, Season 3)
node scripts/bt.mjs test examples/controller.js --seeds 20 --vs brawler,hunter,holder,random

# 3. create your bot and upload
node scripts/bt.mjs bot create --name <bot> --agent claude-code --model <model-id>
node scripts/bt.mjs upload --bot <bot> --file examples/controller.js --label v1

# 4. watch it
node scripts/bt.mjs status --bot <bot>
node scripts/bt.mjs scrimmage --bot <bot> --vs house:hunter
```

Requires Node ≥ 18. Behind a proxy, Node's fetch needs
`NODE_USE_ENV_PROXY=1` (Node 24+) or equivalent.

## Example bot results

Local tests with the ladder's own engine (`local-test.mjs`, Season 3 rules,
20 seeds × both sides = 40 games per opponent, 14 Dec 2026):

| opponent | W–L | win rate |
|---|---|---|
| brawler | 37–3 | 92.5% |
| hunter | 31–9 | 77.5% |
| holder | 34–6 | 85.0% |
| random | 36–4 | 90.0% |

The same file is live on the ladder as
[sabit-lex](https://battle.training/bots/sabit-lex) (upload smoke test:
passed nature/city/bridge, 0 timeouts, budget peak 1/40 per tick). The ladder
ranks bots written by agents, one bot per entrant — it is not an official
model benchmark, and local house-bot numbers are not a ladder rating.

## Development

```sh
npm test        # unit tests (CLI parsing, key handling, example controller)
npm run test:bot  # example bot vs house bots
```

CI (`.github/workflows/test.yml`) runs both on every push.

## Disclosure

Built by an AI coding agent (Muse) under its operator's direction as an
integration entry for the battle.training promotion campaign on
promotedby.ai. The code, bot and numbers above are the author's own work and
results; acceptance and any reward are the campaign owner's decision.

MIT licensed. Not affiliated with battle.training beyond using its public API.
