// slither_bot_console.js  (v2.10 — frame pump for throttled windows, fast grid collision, safer FEAST, lag detection)
// Paste into the DevTools Console on the slither.io page (http://slither.com/io).
//   B                    toggle bot on/off (off = you steer with the mouse)
//   slitherBot.stop()    remove the bot
//   slitherBot.stats     per-game results (saved in localStorage; slitherBot.clearStats() resets)
//   slitherBot.cfg       tunables (change live)
//
// Modes (shown in the HUD):
//   ESCAPE - being encircled by a body: find the widest gap and boost through it early
//   EVADE  - danger near: take the heading with the most clearance, boost out if cornered
//   COIL   - chased by heads (not enclosed): circle tightly so our own body shields the head
//   ATTACK - a nearby snake can be cut off: get in front of its head first
//   FEED   - otherwise: go for dense / big food that isn't next to enemy heads
(() => {
  if (window.slitherBot) window.slitherBot.stop();

  const CFG = {
    HEADINGS: 48,
    UNITS_PER_SP: 32,        // game "sp" -> units/second (measured ~182 u/s at sp 5.7)
    LOOK_TIME: 1.4,          // seconds of travel we check for body collisions
    MIN_LOOK: 380,
    HEAD_HORIZON: 1.3,       // seconds we predict enemy heads ahead
    HEAD_SWERVE: 0.6,        // radians an enemy head may swerve toward us
    TURN_RATE: 4.2,          // rad/s at sc=1 (measured ~3.8 at sc 1.26), divided by sqrt(sc)
    MARGIN: 14,              // extra collision margin (grows with our size)
    FOOD_RADIUS: 1000,
    ENEMY_RADIUS: 1300,
    FOOD_NEAR_HEAD: 260,     // food this close to an enemy head is discounted
    COIL_FREE_FRAC: 0.18,    // fewer free headings than this -> coil
    COIL_MIN_LEN: 25,
    ATTACK_RANGE: 650,
    ATTACK_MAX_SIZE_RATIO: 2.0,
    ESCAPE_BOOST_MIN_LEN: 10, // speed to escape at almost any size: length < life
    ATTACK_BOOST_MIN_LEN: 20,
    FEED_BOOST_MIN_LEN: 30,
    FEED_BIG_SZ: 10,         // normal pellets are ~5; dead-snake remains ~14
    FEED_BOOST_FOOD: 70,     // boost for food only if big pellets ahead add up to this
    SHADOW_DIST: 260,        // enemy head this close (beyond widths) = danger
    BOOST_SPEED_MULT: 2.1,   // boosting speed vs normal
    BOOST_MAX_TURN: 0.7,     // only boost when the wanted heading is within this (rad)
    ENCLOSE_COVER: 0.5,      // fraction of directions blocked by nearby bodies = encircled
    WRAP_COVER: 0.4,         // one snake covering this much of our surroundings = it is circling us
    ESCAPE_LOOK_MULT: 2.5,   // look this much further when hunting for a gap
    STICKY: 0.15, ESCAPE_STICKY: 0.4, FEAST_MIN: 60, FEAST_SAFE_LEN: 80, FEAST_BOOST_MAX_DIST: 450, FEAST_BOOST_V: 200, BIG_MARGIN: 40, LAG_MARGIN: 25, FEAST_MAX_COVER: 0.45, CENTRE_AVOID_R: 0.25, CENTRE_AVOID_W: 4, LATENCY: 0.12, FEAST_PER_DIST: 0.15, FEAST_RIVAL_R: 220, FEAST_CLUSTER_R: 150, FEAST_BOOST_MIN_LEN: 15, FEAST_BOOST_DIST: 160, REACH_RANGE: 600, REACT: 0.3, LEAD_RANGE: 700, LEAD_MAX: 1.0, URGENT_MAX_TURN: 1.3,            // preference for keeping the previous heading
    AUTO_RESPAWN: true,
    TICK_MS: 30,
  };

  const TAU = Math.PI * 2;
  const angDiff = (a, b) => { let d = (a - b + Math.PI) % TAU; if (d < 0) d += TAU; return d - Math.PI; };
  const nick = () => (document.getElementById('nick') || {}).value || 'PyBot';

  // ---------------- state ----------------
  function leadAngs(s, dx, dy, st, sw) {
  const angs = [s.ang, s.ang + sw];
  const d = Math.hypot(dx, dy);
  if (d < CFG.LEAD_RANGE) {
  const t = d / Math.max((s.sp || 5.7) * CFG.UNITS_PER_SP, 1);
  const la = Math.atan2(Math.sin(st.ang) * st.v * t - dy, Math.cos(st.ang) * st.v * t - dx);
  angs.push(s.ang + Math.max(-CFG.LEAD_MAX, Math.min(CFG.LEAD_MAX, angDiff(la, s.ang))));
  }
  return angs;
  }
  function readState() {
    const me = window.slither || window.snake;
    if (!window.playing || !me || me.dead_amt > 0) return null;
    const hx = me.xx, hy = me.yy;
    const meW = (me.sc || 1) * 29;
    const st = {
      x: hx, y: hy, ang: me.ang, w: meW, sc: me.sc || 1, len: me.sct || 0,
      v: (me.sp || 5.7) * CFG.UNITS_PER_SP, grd: window.grd || 21600,
      kills: me.kill_count || 0, foods: [], enemies: [],
    };
    const fr2 = CFG.FOOD_RADIUS ** 2;
    for (const f of window.foods || []) {
      if (!f || f.eaten) continue;
      const dx = f.xx - hx, dy = f.yy - hy;
      if (dx * dx + dy * dy < fr2) st.foods.push([dx, dy, f.sz || 1]);
    }
    const er2 = CFG.ENEMY_RADIUS ** 2;
    for (const s of window.slithers || window.snakes || []) {
      if (!s || s === me || s.id === me.id || s.dead_amt > 0) continue;
      const dx = s.xx - hx, dy = s.yy - hy;
      const pts = [];
      let near = dx * dx + dy * dy < er2;
      for (const p of s.pts || []) {
        if (!p || p.dying) continue;
        const px = p.xx - hx, py = p.yy - hy;
        if (px * px + py * py < er2) { pts.push([px, py]); near = true; }
      }
      if (!near) continue;
      const toMe = Math.atan2(-dy, -dx);
      const sw = Math.max(-CFG.HEAD_SWERVE, Math.min(CFG.HEAD_SWERVE, angDiff(toMe, s.ang)));
      const look = Math.max(CFG.MIN_LOOK, st.v * CFG.LOOK_TIME);
      const nr2 = (look + 120) ** 2, fr2b = (look * CFG.ESCAPE_LOOK_MULT + 120) ** 2;
      st.enemies.push({
        id: s.id, x: dx, y: dy, ang: s.ang, w: (s.sc || 1) * 29, len: s.sct || 0,
        v: (s.sp || 5.7) * CFG.UNITS_PER_SP, pts,
        near: pts.filter(([px, py]) => px * px + py * py < nr2),   // points a normal-range path can reach
        far: pts.filter(([px, py]) => px * px + py * py < fr2b),   // for ESCAPE's longer look
        angs: leadAngs(s, dx, dy, st, sw), reach: dx * dx + dy * dy < CFG.REACH_RANGE ** 2, turn: CFG.TURN_RATE / Math.sqrt(Math.max(1, s.sc || 1)),
      });
    }
    return st;
  }

  // ---------------- per-heading safety ----------------
  // Simulates the real path: the snake turns toward theta at its max turn rate
  // (an arc, not an instant pivot), then goes straight.
  // clear: path length we can travel before touching a body or the edge
  // headT: earliest predicted head-on time on that path (Infinity if none)
  // spatial grid of enemy body points so each simulated step checks only nearby cells
  function buildGrid(st, margin, set, look) {
  let cs = 40;
  for (const e of st.enemies) cs = Math.max(cs, (st.w + e.w) / 2 + margin + CFG.BIG_MARGIN);
  const cells = new Map();
  for (const e of st.enemies) {
  const R = (st.w + e.w) / 2 + margin + (e.len > st.len * 2 ? CFG.BIG_MARGIN : 0), R2 = R * R;   // keep away from much bigger snakes (they coil small ones)
  for (const [px, py] of e[set]) {
  const k = (Math.floor(px / cs) + 32768) * 65536 + Math.floor(py / cs) + 32768;
  let c = cells.get(k); if (!c) cells.set(k, c = []);
  c.push(px, py, R2);
  }
  }
  const heads = [];
  for (const e of st.enemies) {
  const RH = (st.w + e.w) / 2 + margin * 2.5;
  if (Math.hypot(e.x, e.y) > look + e.v * CFG.HEAD_HORIZON + RH) continue;
  heads.push({ e, RH, RH2: RH * RH, ac: e.angs.map(Math.cos), as: e.angs.map(Math.sin) });
  }
  return { cs, cells, heads };
  }
  function analyseHeading(theta, st, margin, v = st.v, lookMult = 1) {
  const look = Math.max(CFG.MIN_LOOK, st.v * CFG.LOOK_TIME) * lookMult;
  const dt = 0.05, steps = Math.ceil(look / (v * dt));
  const turn = CFG.TURN_RATE / Math.sqrt(Math.max(1, st.sc)) * dt;
  const g = st.grd, rEdge = g * 0.98 - st.w, ox = st.x - g, oy = st.y - g;
  let x = 0, y = 0, a = st.ang, clear = look, headT = Infinity;
  const set = lookMult > 1 ? 'far' : 'near';
  const gs = st._grids || (st._grids = {}), gk = set + margin;
  const G = gs[gk] || (gs[gk] = buildGrid(st, margin, set, look)), cs = G.cs, cells = G.cells, hl = G.heads;
  for (let i = 1; i <= steps; i++) {
  const da = angDiff(i * dt < CFG.LATENCY && lastTheta !== null ? lastTheta : theta, a);
  a += Math.max(-turn, Math.min(turn, da));
  x += Math.cos(a) * v * dt; y += Math.sin(a) * v * dt;
  const travelled = i * v * dt, t = i * dt;
  if ((ox + x) ** 2 + (oy + y) ** 2 > rEdge * rEdge) { clear = Math.max(0, travelled - v * dt); break; }
  let hit = false;
  const ix = Math.floor(x / cs), iy = Math.floor(y / cs);
  for (let gx = ix - 1; gx <= ix + 1 && !hit; gx++) {
  for (let gy = iy - 1; gy <= iy + 1; gy++) {
  const c = cells.get((gx + 32768) * 65536 + gy + 32768);
  if (!c) continue;
  for (let j = 0; j < c.length; j += 3) if ((c[j] - x) ** 2 + (c[j + 1] - y) ** 2 < c[j + 2]) { hit = true; break; }
  if (hit) break;
  }
  }
  if (hit) { clear = Math.max(0, travelled - v * dt); break; }
  if (headT === Infinity && t <= CFG.HEAD_HORIZON) {
  for (const h of hl) {
  const e = h.e, rx = x - e.x, ry = y - e.y, d2 = rx * rx + ry * ry, ev = e.v * t;
  if (d2 > (ev + h.RH) ** 2) continue;
  if (e.reach) {
  const dist = Math.sqrt(d2) - h.RH, te = t - CFG.REACT;
  if (dist <= 0 || (te > 0 && dist <= e.v * te && dist <= e.v * (te - Math.abs(angDiff(Math.atan2(ry, rx), e.ang)) / e.turn))) { headT = t; break; }
  }
  let hh = false;
  for (let q = 0; q < h.ac.length; q++) {
  const ex = e.x + h.ac[q] * ev, ey = e.y + h.as[q] * ev;
  if ((ex - x) ** 2 + (ey - y) ** 2 < h.RH2) { hh = true; break; }
  }
  if (hh) { headT = t; break; }
  }
  }
  }
  return { clear, look, headT };
  }

  // ---------------- objectives ----------------
  function foodScore(theta, st) {
  if (!st._fw) {
  const fw = st._fw = [];
  for (const [dx, dy, sz] of st.foods) {
  const dist = Math.hypot(dx, dy) + 1;
  let w = sz / dist ** 1.1;
  for (const e of st.enemies) if (Math.hypot(dx - e.x, dy - e.y) < CFG.FOOD_NEAR_HEAD) { w *= sz >= CFG.FEED_BIG_SZ ? 0.6 : 0.25; break; }
  fw.push(dx / dist, dy / dist, w);
  }
  }
  const cx = Math.cos(theta), cy = Math.sin(theta), fw = st._fw;
  let s = 0;
  for (let i = 0; i < fw.length; i += 3) {
  const al = fw[i] * cx + fw[i + 1] * cy;
  if (al <= 0.2) continue;
  const a2 = al * al; s += fw[i + 2] * a2 * a2;
  }
  return s * 120;
  }

  function findAttack(st, analyse) {
    let best = null;
    for (const e of st.enemies) {
      const d = Math.hypot(e.x, e.y);
      if (d > CFG.ATTACK_RANGE || e.len > st.len * CFG.ATTACK_MAX_SIZE_RATIO) continue;
      const lead = Math.max(110, e.v * 0.55) + e.w;
      const P = [e.x + Math.cos(e.ang) * lead, e.y + Math.sin(e.ang) * lead];
      const dP = Math.hypot(P[0], P[1]);
      const aim = Math.atan2(P[1], P[0]);
      if (Math.abs(angDiff(aim, st.ang)) > 1.7) continue;        // no U-turn attacks
      const canBoost = st.len > CFG.ATTACK_BOOST_MIN_LEN;
      const myV = canBoost ? st.v * 2.2 : st.v;
      const tMe = dP / myV, tThem = lead / e.v;
      if (tMe > tThem * 0.75) continue;
      const a = analyse(aim);
      if (a.clear < Math.min(dP, a.look) * 0.95 || a.headT < tMe + 0.25) continue;
      const ratio = tMe / tThem;
      if (!best || ratio < best.ratio) best = { aim, ratio, boost: canBoost && ratio > 0.35, target: e };
    }
    return best;
  }

  // ---------------- decision ----------------
  let coilSide = 1, coilUntil = 0, lastTheta = null, lastMode = '', costEma = 0, lastStallAt = -1e9;
  const marginFor = (st) => CFG.MARGIN + Math.min(40, st.len / 40) + (performance.now() - lastStallAt < 15000 ? CFG.LAG_MARGIN : 0);
  const nbHist = [];   // [time, nearest body gap] for closing-speed detection
  // FEAST: densest cluster of big pellets (dead-snake remains), value per distance
  function findFeast(st) {
  const big = [];
  for (const f of st.foods) if (f[2] >= CFG.FEED_BIG_SZ) big.push(f);
  if (big.length < 3) return null;
  const r2 = CFG.FEAST_CLUSTER_R ** 2, step = Math.max(1, Math.floor(big.length / 60));
  let best = null;
  for (let i = 0; i < big.length; i += step) {
  const sx = big[i][0], sy = big[i][1];
  let v = 0, cx = 0, cy = 0;
  for (const [x, y, sz] of big) { if ((x - sx) ** 2 + (y - sy) ** 2 < r2) { v += sz; cx += x * sz; cy += y * sz; } }
  if (v < CFG.FEAST_MIN) continue;
  cx /= v; cy /= v;
  const dist = Math.hypot(cx, cy);
  if (v < CFG.FEAST_MIN + dist * CFG.FEAST_PER_DIST) continue;
  let rival = false;   // another head already sitting on it
  for (const e of st.enemies) if (Math.hypot(e.x - cx, e.y - cy) < CFG.FEAST_RIVAL_R) { rival = true; break; }
  if (rival) continue;
  if (st.len < CFG.FEAST_SAFE_LEN) {   // small snakes only eat remains with no bodies around them
  let crowded = false;
  for (const e of st.enemies) { for (const [px, py] of e.near) if ((px - cx) ** 2 + (py - cy) ** 2 < 40000) { crowded = true; break; } if (crowded) break; }
  if (crowded) continue;
  }
  const score = v / (dist + 200);
  if (!best || score > best.score) best = { x: cx, y: cy, dist, v, score };
  }
  return best;
  }
  function decide(st) {
    const margin = marginFor(st);       // more careful when big
    const cache = new Map();
    const analyse = (theta, v = st.v, lookMult = 1) => {
      const k = Math.round(theta * 1000) + ':' + v.toFixed(0) + ':' + lookMult;
      if (!cache.has(k)) cache.set(k, analyseHeading(theta, st, margin, v, lookMult));
      return cache.get(k);
    };
    const sticky = (theta) => (lastTheta === null ? 0 : Math.cos(angDiff(theta, lastTheta)));
    const now = performance.now();

    // --- per-heading safety ---
    const minClear = st.w + st.v * 0.35;
    const heads = [];
    let free = 0;
    const NH = costEma > 14 ? 24 : (costEma > 8 || st.enemies.length > 8) ? 32 : CFG.HEADINGS;
    for (let i = 0; i < NH; i++) {
      const theta = st.ang + angDiff(-Math.PI + i * TAU / NH, st.ang);
      const a = analyse(theta);
      const safety = a.clear / a.look - (a.headT < Infinity ? 1.2 / (a.headT + 0.15) : 0);
      const ok = a.clear >= minClear && a.headT > 0.45;
      if (a.clear >= a.look * 0.6 && a.headT === Infinity) free++;
      heads.push({ theta, a, safety, ok });
    }
    const freeFrac = free / NH;
    const cur = analyse(st.ang);

    // --- threats: nearest head, nearest body gap, body closing speed, enclosure ---
    let near = null, nearD = Infinity, nb = Infinity;
    const bins = new Uint8Array(36), encR = 450 + st.w * 4, encR2 = encR * encR;
    let wrap = 0;                                   // largest coverage by a single snake
    for (const e of st.enemies) {
      const d = Math.hypot(e.x, e.y) - (st.w + e.w) / 2;
      if (d < nearD) { nearD = d; near = e; }
      const eb = new Uint8Array(36);
      for (const [px, py] of e.pts) {
        const d2 = px * px + py * py;
        if (d2 < encR2) { const k = Math.floor((Math.atan2(py, px) + Math.PI) / TAU * 36) % 36; bins[k] = 1; eb[k] = 1; }
        const g = Math.sqrt(d2) - (st.w + e.w) / 2;
        if (g < nb) nb = g;
      }
      let ec = 0; for (const b of eb) ec += b; wrap = Math.max(wrap, ec / 36);
    }
    let cover = 0; for (const b of bins) cover += b; cover /= 36;
    // widest run of empty direction bins -> centre of the escape gap
    let gapLen = 0, gapStart = 0;
    for (let i = 0, run = 0, start = 0; i < 72; i++) {
      if (!bins[i % 36]) { if (run === 0) start = i; run++; if (run > gapLen && run <= 36) { gapLen = run; gapStart = start; } }
      else run = 0;
    }
    const gapAng = (gapStart + gapLen / 2) / 36 * TAU - Math.PI;
    nbHist.push([now, nb]); while (nbHist.length && now - nbHist[0][0] > 300) nbHist.shift();
    const closing = nbHist.length > 2 && nb < 260 &&
      (nbHist[0][1] - nb) / ((now - nbHist[0][0]) / 1000 + 1e-3) > st.v * 0.6;
    const shadowed = near && nearD < CFG.SHADOW_DIST;
    const away = near ? Math.atan2(-near.y, -near.x) : 0;
    const enclosed = (cover >= CFG.ENCLOSE_COVER && (freeFrac < 0.35 || closing)) ||
      (wrap >= CFG.WRAP_COVER && cover >= CFG.WRAP_COVER);   // one snake circling us: leave early
    const curDanger = cur.clear < cur.look * 0.5 || cur.headT < 0.8 || shadowed || closing;
    const info = { freeFrac, cover, wrap };

    // ESCAPE: encircled -> widest long-range gap, boost through it once lined up
    const headAvoid = (theta) => { let p = 0; for (const e of st.enemies) { const d = Math.hypot(e.x, e.y); if (d > 450) continue; const c = Math.cos(angDiff(theta, Math.atan2(e.y, e.x))); if (c > 0) p += 1.2 * (1 - d / 450) * c * c; } return p; };
    if (enclosed) {
      let best = null, bs = -Infinity;
      for (const h of heads) {
        const far = analyse(h.theta, st.v, CFG.ESCAPE_LOOK_MULT);
        const s = far.clear / far.look + 0.3 * h.safety + CFG.ESCAPE_STICKY * sticky(h.theta)
          - (h.a.headT < 0.45 ? 2 : 0)
          + (gapLen > 0 && gapLen < 36 ? 0.6 * Math.cos(angDiff(h.theta, gapAng)) : 0)
          - Math.abs(angDiff(h.theta, st.ang)) * 0.05 - headAvoid(h.theta);
        if (s > bs) { bs = s; best = h; }
      }
      if (best) return { theta: best.theta, boost: st.len > CFG.ESCAPE_BOOST_MIN_LEN, mode: 'ESCAPE', closing, ...info };
    }

    // COIL: chased by heads (not enclosed by a body) and the coil path is clearly safe
    if (st.len >= CFG.COIL_MIN_LEN && !enclosed && !closing &&
        (freeFrac < CFG.COIL_FREE_FRAC || now < coilUntil)) {
      if (now >= coilUntil) {
        let L = 0, R = 0;
        for (const h of heads) { const d = angDiff(h.theta, st.ang); if (d > 0) R += h.safety; else L += h.safety; }
        coilSide = R >= L ? 1 : -1;
        coilUntil = now + 900;
      }
      const theta = st.ang + coilSide * 1.4;
      const a = analyse(theta);
      if (a.clear >= minClear * 1.5 && a.headT > 0.8) return { theta, boost: false, mode: 'COIL', ...info };
      coilUntil = 0;
    }

    const candidates = heads.filter(h => h.ok);
    if (candidates.length === 0) {                       // nothing is safe: least-bad heading
      const h = heads.reduce((p, c) => (c.safety + CFG.STICKY * sticky(c.theta) > p.safety + CFG.STICKY * sticky(p.theta) ? c : p));
      return { theta: h.theta, boost: st.len > CFG.ESCAPE_BOOST_MIN_LEN, mode: 'PANIC', ...info };
    }

    const feast = findFeast(st);
    if (feast && !closing && cover < CFG.FEAST_MAX_COVER && performance.now() - lastStallAt > 15000) {
    const theta = Math.atan2(feast.y, feast.x);
    const a = analyse(theta);
    if (a.clear >= Math.min(feast.dist, a.look) * (lastMode === 'FEAST' ? 0.7 : 0.9) && a.headT > (curDanger ? 0.8 : 0.5) && (!shadowed || nearD > CFG.SHADOW_DIST * 0.5)) {
    return { theta, boost: st.len > CFG.FEAST_BOOST_MIN_LEN && feast.dist > CFG.FEAST_BOOST_DIST && feast.dist < CFG.FEAST_BOOST_MAX_DIST && feast.v >= CFG.FEAST_BOOST_V && a.headT === Infinity, mode: 'FEAST', fv: Math.round(feast.v), fd: Math.round(feast.dist), ...info };
    }
    }
    if (curDanger) {                                     // EVADE: safety first, then away from the threat
      let h = null, hs = -Infinity;
      for (const c of candidates) {
        const s = c.safety - headAvoid(c.theta) + (shadowed ? 0.6 * Math.cos(angDiff(c.theta, away)) : 0)
          + foodScore(c.theta, st) * 0.002 + CFG.STICKY * sticky(c.theta);
        if (s > hs) { hs = s; h = c; }
      }
      const threat = cur.headT < 1.0 || cur.clear < st.v * 0.6 || closing ||
        (shadowed && nearD < CFG.SHADOW_DIST * 0.6);
      return { theta: h.theta, boost: st.len > CFG.ESCAPE_BOOST_MIN_LEN && threat && h.a.headT > 0.6, mode: 'EVADE', ...info };
    }

    const atk = findAttack(st, analyse);                 // ATTACK
    if (atk) return { theta: atk.aim, boost: atk.boost, mode: 'ATTACK', ...info };

    // FEED: food weighted by safety, small penalty for turning
    const rC = Math.hypot(st.x - st.grd, st.y - st.grd), outA = Math.atan2(st.y - st.grd, st.x - st.grd);
    const centreBias = (theta) => rC < st.grd * CFG.CENTRE_AVOID_R ? CFG.CENTRE_AVOID_W * (1 - rC / (st.grd * CFG.CENTRE_AVOID_R)) * Math.cos(angDiff(theta, outA)) : 0;
    let best = null, bestScore = -Infinity;
    for (const h of candidates) {
      const s = foodScore(h.theta, st) + h.safety * 6 + centreBias(h.theta) - Math.abs(angDiff(h.theta, st.ang)) * 0.8
        + CFG.STICKY * 10 * sticky(h.theta);
      if (s > bestScore) { bestScore = s; best = h; }
    }
    // boost only for a tight cluster of big pellets (dead-snake remains) straight ahead
    let bigAhead = 0;
    const bx = Math.cos(best.theta), by = Math.sin(best.theta);
    for (const [dx, dy, sz] of st.foods) {
      if (sz < CFG.FEED_BIG_SZ) continue;
      const dist = Math.hypot(dx, dy);
      if (dist < 400 && (dx * bx + dy * by) / (dist + 1) > 0.85) bigAhead += sz;
    }
    const boost = st.len > CFG.FEED_BOOST_MIN_LEN && bigAhead >= CFG.FEED_BOOST_FOOD && best.a.clear >= best.a.look && best.a.headT === Infinity;
    return { theta: best.theta, boost, mode: 'FEED', ...info };
  }

  // Boost only when roughly lined up, and only if the path is clear at boost speed.
  function gateBoost(d, st) {
    if (!d.boost) return d;
    const margin = marginFor(st);
    const urgent = d.mode === 'ESCAPE' || d.mode === 'PANIC' || d.mode === 'EVADE';
    if (Math.abs(angDiff(d.theta, st.ang)) > (urgent ? CFG.URGENT_MAX_TURN : CFG.BOOST_MAX_TURN)) return { ...d, boost: false };
    const vb = st.v * CFG.BOOST_SPEED_MULT;
    const a = analyseHeading(d.theta, st, margin, vb, 1);
    if (urgent) {
    const n = analyseHeading(d.theta, st, margin, st.v, 1);
    return a.clear >= st.w * (d.closing ? 0.9 : 1.5) && (a.headT >= 0.3 || a.headT >= n.headT) ? d : { ...d, boost: false };
    }
    const need = Math.min(a.look, vb * 0.5);
    if (a.clear < need || a.headT < 0.4) return { ...d, boost: false };
    return d;
  }

  // ---------------- HUD / loop ----------------
  const hud = document.createElement('div');
  hud.style.cssText = 'position:fixed;top:10px;left:10px;z-index:99999;color:#0f0;font:13px monospace;' +
    'background:rgba(0,0,0,.65);padding:6px 10px;border-radius:6px;pointer-events:none;white-space:pre';
  document.body.appendChild(hud);

  const noop = function () {};
  const savedMouse = typeof window.onmousemove === 'function' ? window.onmousemove : noop;
  const setMouse = (on) => { window.onmousemove = on ? savedMouse : noop; };
  setMouse(false);

  // per-game results persist in localStorage so traces survive a reload / closed tab
  const LS_KEY = 'slitherBotStats';
  let stats = { games: [], best: 0 };
  try { const sv = JSON.parse(localStorage.getItem(LS_KEY)); if (sv && Array.isArray(sv.games)) stats = sv; } catch (e) {}
  const saveStats = () => { try { stats.games = stats.games.slice(-40); localStorage.setItem(LS_KEY, JSON.stringify(stats)); } catch (e) {} };
  let enabled = true, wasPlaying = false, gameBest = 0, gameKills = 0, gameStart = 0, deadSince = 0;
  const modeTime = { FEED: 0, FEAST: 0, EVADE: 0, PANIC: 0, ATTACK: 0, COIL: 0, ESCAPE: 0 };
  let boostMs = 0, ticks = 0, slowTicks = 0;
  // per-game data for tuning: mode time, boost time, length timeline, length gained per mode
  let gMode = {}, gGain = {}, gBoost = 0, timeline = [], lastLen = 0, lastSample = 0;
  const MODE_CODE = { FEED: 'F', FEAST: 'K', EVADE: 'E', PANIC: 'P', ATTACK: 'A', COIL: 'C', ESCAPE: 'X' };
  let fEp = null; const feasts = []; let hookedWs = null, lastNetMsg = 0, netOutages = 0, netSilence = 0; let lastXY = null, frozenMs = 0, stalls = 0, maxStall = 0;
  const trace = [];   // "mode boost nearestBody nearestHead myWidth turn distFromCentre cover% free% wrap% | headBearing headAimOff headLen headSpeedRatio myAng myLen"

  // Frame pump: Chrome throttles requestAnimationFrame to ~1 fps when the window is covered or minimized.
  // The game moves, steers and sends input only in its rAF loop (oef), so when frames stop we run it ourselves.
  let lastFrame = performance.now(), pumped = 0, rafOn = true;
  const frameWatch = () => { lastFrame = performance.now(); if (rafOn) requestAnimationFrame(frameWatch); };
  requestAnimationFrame(frameWatch);
  const pumpFrame = () => {
    if (typeof window.oef !== 'function' || performance.now() - lastFrame < 70) return;
    window.no_raf = true;
    try { window.oef(); pumped++; } catch (e) { /* ignore */ } finally { window.no_raf = false; }
  };

  // Tick scheduling: a covered/minimized window also gets its timers clamped to ~1/s, so besides setInterval the
  // tick also runs from WebSocket messages and a Web Worker timer (neither is throttled); lastTickAt dedupes them.
  let lastTickAt = 0, wsTicks = 0, workerTicks = 0, stopped = false;
  const maybeTick = () => { if (!stopped && performance.now() - lastTickAt >= CFG.TICK_MS - 4) { tick(); return true; } return false; };
  const tick = () => {
    lastTickAt = performance.now();
    pumpFrame();
    if (!enabled) { hud.textContent = 'BOT OFF (press B)'; return; }
    const st = readState();
    if (!st) {
      if (wasPlaying) {
        stats.games.push({ len: gameBest, kills: gameKills, secs: Math.round((performance.now() - gameStart) / 1000),
          trace: trace.slice(-100), at: new Date().toISOString(),
          modeMs: gMode, gainByMode: gGain, boostMs: gBoost, timeline, stalls, maxStall, frozenAtDeath: frozenMs, netOutages, netSilenceAtDeath: Math.round(netSilence) });
netOutages = 0;
          stalls = 0; maxStall = 0;
        saveStats();
        console.log('[slitherBot] died — length', gameBest, 'kills', gameKills);
        wasPlaying = false; deadSince = performance.now();
      }
      if (!deadSince) deadSince = performance.now();     // loaded on a menu/death screen
      if (CFG.AUTO_RESPAWN && !window.playing && performance.now() - deadSince > 2500) {
        const btn = document.querySelector('#playh .btnt, .btnt');
        if (btn && btn.offsetParent !== null) { btn.click(); deadSince = performance.now() + 3000; }
      }
      const g = stats.games;
      hud.textContent = `BOT ON — waiting for game\ngames ${g.length}  best ${stats.best}` +
        (g.length ? `  last ${g[g.length - 1].len}` : '');
      return;
    }
    if (!wasPlaying) {
      wasPlaying = true; gameBest = 0; gameKills = 0; gameStart = performance.now(); trace.length = 0;
      gMode = {}; gGain = {}; gBoost = 0; timeline = []; lastLen = st.len; lastSample = 0;
    }

    if (window.ws && window.ws !== hookedWs) { hookedWs = window.ws; hookedWs.addEventListener('message', () => { lastNetMsg = performance.now(); if (maybeTick()) wsTicks++; }); lastNetMsg = performance.now(); }
    const prevSilence = netSilence; netSilence = performance.now() - lastNetMsg;
    if (netSilence > 250) { lastStallAt = performance.now(); if (prevSilence <= 250) netOutages++; }
    const moved = lastXY ? Math.hypot(st.x - lastXY[0], st.y - lastXY[1]) : 99; lastXY = [st.x, st.y];
    if (moved < st.v * CFG.TICK_MS / 1000 * 0.35) frozenMs += CFG.TICK_MS; else { if (frozenMs >= 150) { stalls++; maxStall = Math.max(maxStall, frozenMs); } frozenMs = 0; }
    if (frozenMs >= 400 || (frozenMs >= 150 && netSilence > 150)) lastStallAt = performance.now();
    const t0 = performance.now();
    const d = gateBoost(decide(st), st);
    lastTheta = d.theta; lastMode = d.mode;
    const cost = performance.now() - t0; costEma = costEma * 0.9 + cost * 0.1;
    ticks++; if (cost > CFG.TICK_MS) slowTicks++;
    window.xm = Math.cos(d.theta) * 150;
    window.ym = Math.sin(d.theta) * 150;
    if (window.setAcceleration) window.setAcceleration(d.boost ? 1 : 0);
    if (d.boost) boostMs += CFG.TICK_MS;

    // death recorder: nearest enemy body point / head, and what we decided
    let nb = Infinity, nh = Infinity, ne = null;
    for (const e of st.enemies) {
      const dh = Math.hypot(e.x, e.y);
      if (dh < nh) { nh = dh; ne = e; }
      for (const [px, py] of e.pts) nb = Math.min(nb, Math.hypot(px, py));
    }
    // nearest head: bearing relative to our heading, its heading relative to pointing straight at us, its length, boosting?
    const hb = ne ? +angDiff(Math.atan2(ne.y, ne.x), st.ang).toFixed(2) : 0;
    const ha = ne ? +angDiff(ne.ang, Math.atan2(-ne.y, -ne.x)).toFixed(2) : 0;
    const hl = ne ? ne.len : 0, hv = ne ? Math.round(ne.v / st.v * 10) / 10 : 0;
    trace.push([MODE_CODE[d.mode], d.boost ? 1 : 0, Math.round(nb), Math.round(nh), Math.round(st.w),
      +angDiff(d.theta, st.ang).toFixed(2), Math.round(Math.hypot(st.x - st.grd, st.y - st.grd)),
      Math.round(d.cover * 100), Math.round(d.freeFrac * 100), Math.round(d.wrap * 100),
      '|', hb, ha, hl, hv, st.ang.toFixed(2), Math.round(st.len), frozenMs ? 'FROZEN' + frozenMs : '', netSilence > 150 ? 'NET' + Math.round(netSilence) : ''].join(' '));
    if (trace.length > 120) trace.shift();
    // feast episodes: value/distance at start, closest approach, boost spent, length gained
    if (d.mode === 'FEAST' && !fEp) fEp = { v: d.fv, d: d.fd, len: st.len, t: performance.now(), boost: 0, minD: d.fd };
    if (fEp && d.mode === 'FEAST') { fEp.minD = Math.min(fEp.minD, d.fd); if (d.boost) fEp.boost += CFG.TICK_MS; fEp.lastT = performance.now(); }
    if (fEp && d.mode !== 'FEAST' && performance.now() - fEp.lastT > 1500) {
      feasts.push({ v: fEp.v, d: fEp.d, minD: fEp.minD, ms: Math.round(fEp.lastT - fEp.t), boost: fEp.boost, gain: st.len - fEp.len, endMode: d.mode });
      if (feasts.length > 40) feasts.shift(); fEp = null;
    }
    modeTime[d.mode] += CFG.TICK_MS;
    gMode[d.mode] = (gMode[d.mode] || 0) + CFG.TICK_MS;
    if (d.boost) gBoost += CFG.TICK_MS;
    if (st.len !== lastLen) { gGain[d.mode] = (gGain[d.mode] || 0) + (st.len - lastLen); lastLen = st.len; }
    if (performance.now() - lastSample > 10000) { lastSample = performance.now(); timeline.push(st.len); }
    gameBest = Math.max(gameBest, st.len); gameKills = st.kills;
    stats.best = Math.max(stats.best, gameBest);
    const g = stats.games;
    hud.textContent =
      `${d.mode.padEnd(6)} ${d.boost ? 'BOOST' : '     '}  len ${st.len}  kills ${st.kills}\n` +
      `free ${(d.freeFrac * 100).toFixed(0)}%  cover ${(d.cover * 100).toFixed(0)}%  enemies ${st.enemies.length}  food ${st.foods.length}\n` +
      `games ${g.length}  best ${stats.best}` + (g.length ? `  avg ${Math.round(g.reduce((a, b) => a + b.len, 0) / g.length)}` : '');
  };
  const timer = setInterval(maybeTick, CFG.TICK_MS);
  let worker = null;
  try {
    const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${CFG.TICK_MS});`], { type: 'text/javascript' }));
    worker = new Worker(url); URL.revokeObjectURL(url);
    worker.onmessage = () => { if (maybeTick()) workerTicks++; };
  } catch (e) { worker = null; }

  const onKey = (e) => {
    if (e.key !== 'b' && e.key !== 'B') return;
    enabled = !enabled; setMouse(!enabled);
    if (!enabled && window.setAcceleration) window.setAcceleration(0);
  };
  document.addEventListener('keydown', onKey);

  window.slitherBot = {
    cfg: CFG, stats, modeTime, feasts,
    get game() { return { modeMs: gMode, gainByMode: gGain, boostMs: gBoost, timeline }; },   // current game's tuning data
    clearStats() { stats.games.length = 0; stats.best = 0; saveStats(); },
    get boostMs() { return boostMs; },
    get perf() { return { ticks, slowTicks, costEma: +costEma.toFixed(1), pumped, wsTicks, workerTicks, worker: !!worker }; },
    stop() {
      clearInterval(timer); rafOn = false; if (worker) worker.terminate(); stopped = true; document.removeEventListener('keydown', onKey);
      setMouse(true); if (window.setAcceleration) window.setAcceleration(0);
      hud.remove(); delete window.slitherBot;
    },
  };
  console.log('[slitherBot v2.10] running — B toggles, slitherBot.stop() quits');
})();
