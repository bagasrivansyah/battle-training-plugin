// Sabit — an original example controller for battle.training (Armor, Season 3).
//
// Written for the battle-training Claude Code plugin as a working example:
// it is not the starter and not another entrant's bot. Ideas it demonstrates:
//
//   * a concentrated draft (2 MBT + APC = 11 points): the APC captures at
//     double weight, so centre + APC out-scores both flanks; the tick logic
//     also handles scouts/artillery if you change the draft
//   * Dijkstra flow fields from every objective, computed once in hello(),
//     with passability read from h.rules.terrainSpeed (buildings, class 8,
//     are impassable on city/bridge maps — never hard-code terrain classes)
//   * role assignment: MBTs anchor the heaviest objective with the APC;
//     scouts (if drafted) take the home flank and spot, artillery (if
//     drafted) fires from behind the anchor
//   * contact memory with velocity, so direct guns and artillery lead targets
//   * focus fire on the weakest valuable contact, friendly-fire lane checks
//     (Season 3 shells hit friendly hulls), and dodging `incoming` shells
//   * range discipline: halt to shoot (moving guns disperse), kite with scouts
//
// Test it the way the ladder does:
//   node local-test.mjs examples/controller.js --rules s3 --seeds 20 \
//     --vs brawler,holder,random,hunter
// Aim for >60% against brawler and >50% against hunter before uploading.

const FP = 65536;
const FULL = 4096;

let R = null; // rules
let MAP = null;
let SIDE = 0;
let W = 0, H = 0;
let fields = []; // one Dijkstra distance field per objective
let spawnField = null; // distance field from our spawn (artillery fallback)
let objectives = [];
let memory = new Map(); // enemy id -> {x,y,vx,vy,kind,hpFrac,seen}
let roles = new Map(); // unit id -> role string

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { const d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function tileOf(x, y) { return [clamp(Math.floor(x / FP), 0, W - 1), clamp(Math.floor(y / FP), 0, H - 1)]; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return (R.terrainSpeed[MAP.terrain[ty * W + tx]] ?? 0) > 0;
}
function passableAt(x, y) { const [tx, ty] = tileOf(x, y); return passableTile(tx, ty); }

// Dijkstra over tiles, 4-connected (a hull cannot slip diagonally between two
// blocking tiles that touch at a corner). Tile costs are precomputed once in
// hello(): fast terrain is cheap, and tiles hugging an impassable neighbour
// are dear — hulls are ~0.6-tile circles and grind along building walls.
// terrainSpeed is Q16.16: 65536 = x1.0, road 104858 = x1.6, forest 32768 = x0.5.
let tileCost = null;
function buildTileCosts() {
  tileCost = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (!passableTile(x, y)) { tileCost[i] = Infinity; continue; }
    const speed = (R.terrainSpeed[MAP.terrain[i]] || FP) / FP;
    let clearance = 0;
    if (!passableTile(x + 1, y)) clearance += 0.9;
    if (!passableTile(x - 1, y)) clearance += 0.9;
    if (!passableTile(x, y + 1)) clearance += 0.9;
    if (!passableTile(x, y - 1)) clearance += 0.9;
    tileCost[i] = 1 / Math.max(0.2, speed) + clearance;
  }
}
function flowField(gx, gy) {
  const cost = new Float64Array(W * H).fill(Infinity);
  const [sx, sy] = tileOf(gx, gy);
  // if the goal tile itself is impassable, seed from the nearest open ring
  const heap = []; // binary heap of tile indices, ordered by cost[]
  const push = (i) => { heap.push(i); let n = heap.length - 1; while (n > 0) { const p = (n - 1) >> 1; if (cost[heap[p]] <= cost[heap[n]]) break; const t = heap[p]; heap[p] = heap[n]; heap[n] = t; n = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let n = 0; for (;;) { const l = 2 * n + 1, r = l + 1; let m = n; if (l < heap.length && cost[heap[l]] < cost[heap[m]]) m = l; if (r < heap.length && cost[heap[r]] < cost[heap[m]]) m = r; if (m === n) break; const t = heap[m]; heap[m] = heap[n]; heap[n] = t; n = m; } } return top; };
  for (let r = 0; r < 6 && heap.length === 0; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      if (passableTile(sx + dx, sy + dy)) { const i = (sy + dy) * W + sx + dx; cost[i] = 0; push(i); }
    }
  }
  while (heap.length) {
    const i = pop(), c = cost[i];
    const x = i % W, y = (i / W) | 0;
    if (x + 1 < W) { const ni = i + 1, nc = c + tileCost[ni]; if (nc < cost[ni]) { cost[ni] = nc; push(ni); } }
    if (x > 0) { const ni = i - 1, nc = c + tileCost[ni]; if (nc < cost[ni]) { cost[ni] = nc; push(ni); } }
    if (y + 1 < H) { const ni = i + W, nc = c + tileCost[ni]; if (nc < cost[ni]) { cost[ni] = nc; push(ni); } }
    if (y > 0) { const ni = i - W, nc = c + tileCost[ni]; if (nc < cost[ni]) { cost[ni] = nc; push(ni); } }
  }
  return cost;
}

// Follow a flow field downhill; returns a waypoint a few tiles ahead so the
// hull cuts corners smoothly instead of hugging tile centres.
function fieldWaypoint(field, x, y) {
  let [tx, ty] = tileOf(x, y);
  let best = field[ty * W + tx];
  if (!isFinite(best)) return null;
  let wx = x, wy = y;
  for (let step = 0; step < 3; step++) {
    let moved = false;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const nx = tx + dx, ny = ty + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx !== 0 && dy !== 0 && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue;
      const c = field[ny * W + nx] + (dx !== 0 && dy !== 0 ? 0.001 : 0);
      if (c < best - 0.0001) { best = c; tx = nx; ty = ny; moved = true; }
    }
    if (!moved) break;
    wx = tx * FP + FP / 2; wy = ty * FP + FP / 2;
  }
  return [wx, wy];
}

function steerToward(order, u, gx, gy, throttle) {
  const spec = R.units[u.kind];
  let want = angleTo(u.x, u.y, gx, gy);
  // fan out if the tile ahead is impassable (combat moves are not field-guided)
  if (!passableAt(u.x + Math.cos(want / FULL * 2 * Math.PI) * FP * 1.6,
                  u.y + Math.sin(want / FULL * 2 * Math.PI) * FP * 1.6)) {
    for (const off of [256, -256, 512, -512, 768, -768, 1024, -1024]) {
      const a = (want + off) & (FULL - 1);
      const rad = a / FULL * 2 * Math.PI;
      if (passableAt(u.x + Math.cos(rad) * FP * 1.6, u.y + Math.sin(rad) * FP * 1.6)) { want = a; break; }
    }
  }
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  order.throttle = Math.abs(d) > 640 ? Math.round(throttle * 0.25) : throttle;
  if (u.blocked) { order.throttle = -Math.round(FP * 0.7); order.steer = FP; }
}

const KIND_VALUE = { artillery: 5, missile: 5, mbt: 4, apc: 3, engineer: 2, scout: 2, drone: 1 };

function pickTarget(u, contacts, maxRange) {
  let best = null, bestScore = -Infinity;
  for (const c of contacts) {
    const d = dist(u.x, u.y, c.x, c.y);
    if (d > maxRange * 1.15) continue;
    // focus fire: weak and valuable first, nearer breaks ties; drones last
    // for flat-trajectory guns that cannot hit them anyway (antiAir false)
    const spec = R.units[u.kind];
    if (c.kind === "drone" && spec.gun && spec.gun.antiAir === false) continue;
    const score = (KIND_VALUE[c.kind] ?? 2) * 2 - (c.hpFrac / FP) * 6 - d / FP * 0.08;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function leadPoint(u, c, shellSpeed) {
  const m = memory.get(c.id);
  const d = dist(u.x, u.y, c.x, c.y);
  const t = shellSpeed > 0 ? d / shellSpeed : 0; // ticks of flight
  const vx = m ? m.vx : 0, vy = m ? m.vy : 0;
  return [Math.round(c.x + vx * t), Math.round(c.y + vy * t)];
}

// Season 3 friendly fire: hold a direct shot if a friendly hull sits in the lane.
function laneClear(u, tx, ty, allies) {
  const dx = tx - u.x, dy = ty - u.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return true;
  for (const a of allies) {
    if (a.id === u.id || !a.alive || a.kind === "drone") continue;
    const t = ((a.x - u.x) * dx + (a.y - u.y) * dy) / len2;
    if (t <= 0.05 || t >= 0.95) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(a.x, a.y, px, py) < FP * 1.1) return false;
  }
  return true;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "apc"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    W = MAP.width; H = MAP.height;
    objectives = h.objectives || [];
    buildTileCosts();
    fields = objectives.map(o => flowField(o.x, o.y));
    const spawn = MAP.spawns[SIDE];
    spawnField = flowField(spawn[0] * FP + FP / 2, spawn[1] * FP + FP / 2);
    memory = new Map();
    roles = new Map();
    const scouts = h.units.filter(u => u.kind === "scout");
    scouts.forEach((u, i) => roles.set(u.id, i === 0 ? "flank-a" : "flank-b"));
    for (const u of h.units) {
      if (u.kind === "mbt") roles.set(u.id, "anchor");
      if (u.kind === "artillery") roles.set(u.id, "arty");
    }
  },

  tick(o) {
    // refresh contact memory (velocity from heading/speed, smoothed)
    for (const c of o.contacts) {
      const rad = c.heading / FULL * 2 * Math.PI;
      const vx = Math.cos(rad) * c.speed, vy = Math.sin(rad) * c.speed;
      const old = memory.get(c.id);
      memory.set(c.id, {
        x: c.x, y: c.y, kind: c.kind, hpFrac: c.hpFrac, seen: o.tick,
        vx: old ? old.vx * 0.5 + vx * 0.5 : vx,
        vy: old ? old.vy * 0.5 + vy * 0.5 : vy,
      });
    }
    const centreOpens = (R.objectives && R.objectives.centreOpensAt) ?? R.centreOpensAt ?? 0;
    const orders = [];

    // objective assignment: heaviest first; scouts split the flanks
    const ranked = objectives.map((obj, i) => ({ obj, i, state: o.objectives[i] }))
      .sort((a, b) => b.obj.weight - a.obj.weight);
    const heavy = ranked[0];
    const flanks = ranked.slice(1);

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind];
      const order = { id: u.id };
      const role = roles.get(u.id) || "anchor";
      const gun = spec.gun || {};
      const target = gun.mode === "direct" || gun.mode === "indirect"
        ? pickTarget(u, o.contacts, gun.maxRange || FP * 30) : null;
      const tDist = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      // --- decide a movement goal -------------------------------------
      let goal = null; // [x, y] direct steering
      let field = null; // flow field to follow
      let throttle = FP;

      // dodge incoming artillery first
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4.5) {
          const a = angleTo(inc.x, inc.y, u.x, u.y);
          const rad = (a + FULL / 4) / FULL * 2 * Math.PI;
          dodge = [u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6];
          break;
        }
      }

      if (dodge && o.canMove) {
        goal = dodge;
      } else if (role === "arty") {
        const anchor = heavy ? heavy.obj : null;
        const nearEnemy = o.contacts.length
          ? Math.min(...o.contacts.map(c => dist(u.x, u.y, c.x, c.y))) : Infinity;
        if (nearEnemy < FP * 20) {
          // too close: fall back toward spawn, keep the gun in range band
          field = spawnField;
        } else if (anchor && dist(u.x, u.y, anchor.x, anchor.y) > FP * 38) {
          field = fields[heavy.i];
          throttle = FP; // close to firing range of the heavy objective
        } else if (u.ammo === 0) {
          field = spawnField; // go home and resupply
        }
        // otherwise sit still: a parked gun with a cold barrel resupplies
        // only at spawn, but moving artillery is artillery that is not firing
      } else if (role === "flank-a" || role === "flank-b") {
        // flank pair is point-symmetric: one is ours to take, the other is
        // the enemy's. Sending a scout alone to theirs feeds the brawler.
        const spawn = MAP.spawns[SIDE];
        const bySpawn = [...flanks].sort((a, b) =>
          dist(spawn[0] * FP, spawn[1] * FP, a.obj.x, a.obj.y) -
          dist(spawn[0] * FP, spawn[1] * FP, b.obj.x, b.obj.y));
        const ownFlank = bySpawn[0] || heavy;
        const enemyFlank = bySpawn[1] || null;
        const fighting = o.contacts.some(c => c.kind === "mbt" || c.kind === "apc");
        let dest = role === "flank-a" ? ownFlank : heavy;
        // late push: centre + own flank held and score ahead -> take theirs too
        if (role === "flank-b" && enemyFlank && o.tick > 1600 &&
            heavy.state && heavy.state.owner === SIDE &&
            o.score[SIDE] > o.score[1 - SIDE] + 800) dest = enemyFlank;
        if (role === "flank-a" && fighting && ownFlank.state &&
            ownFlank.state.owner === SIDE && o.tick >= centreOpens) dest = heavy;
        if (target && tDist < FP * 12 && target.kind !== "drone" && target.kind !== "scout") {
          // kite back toward our own lines, clamped inside the map
          goal = [clamp(u.x * 2 - target.x, FP * 4, (W - 4) * FP),
                  clamp(u.y * 2 - target.y, FP * 4, (H - 4) * FP)];
        } else if (dest) {
          const inside = dist(u.x, u.y, dest.obj.x, dest.obj.y) <= (dest.obj.radius || FP * 3);
          if (!inside) field = fields[dest.i];
          else if (target && tDist > FP * 16 && role === "flank-b") {
            goal = [target.x, target.y]; // close to spotting/shooting range
            throttle = Math.round(FP * 0.7);
          }
        }
      } else { // anchor MBT
        if (target && tDist <= (gun.maxRange || FP * 30) * 0.92) {
          // in range: halt and shoot straight (moving guns disperse);
          // face the threat so frontal armor takes the hits. Against two
          // heavy hulls, reverse toward our artillery while firing: the
          // brawler chases into splash and scout crossfire.
          if (o.canMove) {
            const want = angleTo(u.x, u.y, target.x, target.y);
            const d = angDiff(u.heading, want);
            const heavies = o.contacts.filter(c =>
              (c.kind === "mbt" || c.kind === "apc") && dist(u.x, u.y, c.x, c.y) < FP * 28).length;
            const alliesNear = o.units.filter(a => a.alive && a.id !== u.id &&
              a.kind !== "drone" && dist(u.x, u.y, a.x, a.y) < FP * 24).length;
            order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
            order.throttle = tDist < FP * 9 ? -Math.round(FP * 0.5)
              : (heavies >= 2 && alliesNear <= 1 && u.hp < u.maxHp * 0.75)
                ? -Math.round(FP * 0.55) : 0;
          }
        } else if (heavy) {
          const inside = dist(u.x, u.y, heavy.obj.x, heavy.obj.y) <= (heavy.obj.radius || FP * 3);
          if (!inside || o.tick < centreOpens) field = fields[heavy.i];
        }
      }

      if (o.canMove && !order.throttle && order.throttle !== 0) {
        if (field) {
          const wp = fieldWaypoint(field, u.x, u.y);
          if (wp) steerToward(order, u, wp[0], wp[1], throttle);
        } else if (goal) {
          steerToward(order, u, goal[0], goal[1], throttle);
        }
      } else if (o.canMove && goal && role !== "anchor") {
        steerToward(order, u, goal[0], goal[1], throttle);
      }

      // --- weapons ------------------------------------------------------
      if (target && u.reload === 0 && u.ammo !== 0) {
        if (gun.mode === "direct") {
          const [lx, ly] = leadPoint(u, target, gun.shellSpeed || FP * 2);
          order.aimAt = [lx, ly];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, lx, ly))) <= (gun.aimTolerance || 100);
          if (aimed && tDist <= gun.maxRange && laneClear(u, lx, ly, o.units)) order.fire = true;
        } else if (gun.mode === "indirect") {
          // artillery: lead by flight time, splash the cluster, save rounds
          const flight = 40 + tDist / FP * 1; // ~2 s + 0.05 s/tile at 20 Hz
          const m = memory.get(target.id);
          const lx = Math.round(target.x + (m ? m.vx * flight : 0));
          const ly = Math.round(target.y + (m ? m.vy * flight : 0));
          const clustered = o.contacts.filter(c => dist(c.x, c.y, target.x, target.y) < FP * 3.5).length;
          const worthIt = clustered >= 2 || (KIND_VALUE[target.kind] ?? 2) >= 4 || u.ammo > 4;
          if (worthIt && tDist >= gun.minRange && tDist <= gun.maxRange) order.fire = [lx, ly];
        }
      } else if (target && gun.mode === "direct") {
        const [lx, ly] = leadPoint(u, target, gun.shellSpeed || FP * 2);
        order.aimAt = [lx, ly]; // keep the turret tracking while reloading
      }
      // secondary MG (artillery/engineer) for close self-defence
      if (!order.fire && spec.secondary && u.reload2 === 0 && o.contacts.length) {
        const near = o.contacts.reduce((a, c) => dist(u.x, u.y, c.x, c.y) < dist(u.x, u.y, a.x, a.y) ? c : a);
        if (dist(u.x, u.y, near.x, near.y) <= spec.secondary.maxRange) order.fire = true;
      }

      orders.push(order);
    }
    return { units: orders };
  },
};
