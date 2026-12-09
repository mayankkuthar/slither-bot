"""
slither_bot.py - a heuristic bot for slither.io

How it works
------------
* Opens slither.io in a real Chromium browser via Playwright.
* Every tick it reads the game state straight from the page's JavaScript
  globals (your snake, nearby snakes, nearby food).
* It scores N candidate headings: food pulls a heading up, enemy bodies/heads
  and the map edge push it down. The best heading wins.
* It steers by setting the game's mouse-direction variables, and boosts only
  when it's safe and there's a reward (or when it needs to escape).

Setup
-----
    pip install playwright
    python -m playwright install chromium
    python slither_bot.py --nick MyBot

Notes
-----
* The bot relies on slither.io's client globals ((window.slither || window.snake), (window.slithers || window.snakes),
  window.foods, window.xm/ym, window.setAcceleration). The community has used
  these for years, but the site can rename them in any update. If the bot
  just sits there, open DevTools on slither.io and check those names.
* Botting may break the site's terms of service. Use at your own discretion.
"""

import argparse
import math
import time

from playwright.sync_api import sync_playwright

URL = "http://slither.io"

# ---------------- tunables ----------------
NUM_HEADINGS = 36          # candidate directions evaluated each tick
LOOKAHEAD = 450            # how far ahead (game units) we check for danger
FOOD_RADIUS = 900          # consider food within this distance
DANGER_RADIUS = 700        # consider enemy body points within this distance
HEAD_DANGER_MULT = 3.0     # enemy heads are extra dangerous (they move)
EDGE_MARGIN = 1200         # start avoiding the map border this far out
TURN_SMOOTHING = 0.35      # 0 = never turn, 1 = snap instantly
TICK = 0.04                # seconds between decisions (~25 Hz)

# JS that runs inside the page and returns a compact, pre-filtered state.
# Filtering in JS keeps the payload small (snakes can have thousands of points).
STATE_JS = """
(args) => {
  const [foodR, dangerR] = args;
  const me = (window.slither || window.snake);
  if (!window.playing || !me) return null;
  const hx = me.xx, hy = me.yy;
  const myWidth = (me.sc || 1) * 29;          // approx body width

  const foods = [];
  const fl = window.foods || [];
  for (let i = 0; i < fl.length; i++) {
    const f = fl[i];
    if (!f || f.eaten) continue;
    const dx = f.xx - hx, dy = f.yy - hy;
    if (dx*dx + dy*dy < foodR*foodR) foods.push([dx, dy, f.sz || 1]);
  }

  const body = [], heads = [];
  const sl = (window.slithers || window.snakes) || [];
  for (let i = 0; i < sl.length; i++) {
    const s = sl[i];
    if (!s || s.id === me.id) continue;
    const w = (s.sc || 1) * 29;
    const dxh = s.xx - hx, dyh = s.yy - hy;
    if (dxh*dxh + dyh*dyh < (dangerR*1.5)**2) {
      heads.push([dxh, dyh, w, s.ang || 0, s.sp || 5.7]);
    }
    const pts = s.pts || [];
    // sample every 2nd point for speed
    for (let j = 0; j < pts.length; j += 2) {
      const p = pts[j];
      if (!p || p.dying) continue;
      const dx = p.xx - hx, dy = p.yy - hy;
      if (dx*dx + dy*dy < dangerR*dangerR) body.push([dx, dy, w]);
    }
  }

  const grd = window.grd || 16384;            // map radius; centre = (grd, grd)
  return {
    x: hx, y: hy, ang: me.ang, width: myWidth,
    len: (me.pts || []).length,
    grd: grd, foods: foods, body: body, heads: heads
  };
}
"""

STEER_JS = """
(args) => {
  const [ang, boost] = args;
  window.xm = Math.cos(ang) * 120;
  window.ym = Math.sin(ang) * 120;
  if (window.setAcceleration) window.setAcceleration(boost ? 1 : 0);
}
"""

START_JS = """
(nick) => {
  const n = document.getElementById('nick');
  if (n) n.value = nick;
  const btn = document.querySelector('#playh .btnt, .btnt');
  if (btn) btn.click();
  // Turn off the mouse handler so the game doesn't override our steering.
  window.onmousemove = null;
  document.onmousemove = null;
}
"""


def angle_diff(a, b):
    """Smallest signed difference between two angles."""
    d = (a - b + math.pi) % (2 * math.pi) - math.pi
    return d


def score_heading(theta, st):
    """Higher is better. Returns (score, danger_level)."""
    cx, cy = math.cos(theta), math.sin(theta)
    my_w = st["width"]
    score = 0.0
    danger = 0.0

    # ---- food attraction ----
    for dx, dy, sz in st["foods"]:
        dist = math.hypot(dx, dy) + 1
        # how aligned is this food with the heading (1 = straight ahead)
        align = (dx * cx + dy * cy) / dist
        if align <= 0:
            continue
        score += (sz * align ** 3) / (dist ** 1.2) * 100

    # ---- enemy body avoidance (ray vs. circles) ----
    for dx, dy, w in st["body"]:
        proj = dx * cx + dy * cy                # distance along heading
        if proj < -my_w:                        # behind us, ignore
            continue
        perp = abs(dx * cy - dy * cx)           # distance from heading line
        clearance = perp - (w + my_w) * 0.6
        if proj < LOOKAHEAD and clearance < my_w * 2:
            # closer and more in-line => much worse
            d = max(proj, 1)
            pen = (1.0 / d) * (1 + max(0, my_w * 2 - clearance) / my_w)
            danger += pen * 400

    # ---- enemy heads: predict where they'll be ----
    for dx, dy, w, ang, sp in st["heads"]:
        for t in (0, 6, 12):                    # a few frames ahead
            px = dx + math.cos(ang) * sp * t * 3
            py = dy + math.sin(ang) * sp * t * 3
            proj = px * cx + py * cy
            if proj < 0:
                continue
            perp = abs(px * cy - py * cx)
            if proj < LOOKAHEAD * 1.2 and perp < (w + my_w) * 2.5:
                danger += HEAD_DANGER_MULT * 400 / max(proj, 1)

    # ---- map edge ----
    grd = st["grd"]
    for step in (100, 250, LOOKAHEAD):
        fx = st["x"] + cx * step - grd
        fy = st["y"] + cy * step - grd
        dist_from_edge = (grd * 0.98) - math.hypot(fx, fy)
        if dist_from_edge < EDGE_MARGIN:
            danger += (EDGE_MARGIN - dist_from_edge) / EDGE_MARGIN * 50

    # small preference for not turning sharply (keeps motion smooth)
    score -= abs(angle_diff(theta, st["ang"])) * 0.5

    return score - danger, danger


def decide(st):
    best = None
    for i in range(NUM_HEADINGS):
        theta = -math.pi + i * 2 * math.pi / NUM_HEADINGS
        s, d = score_heading(theta, st)
        if best is None or s > best[0]:
            best = (s, d, theta)
    score, danger, theta = best

    # Smooth the turn toward the chosen heading
    target = st["ang"] + angle_diff(theta, st["ang"]) * TURN_SMOOTHING \
        if danger < 5 else theta            # in danger: turn hard

    # Boost logic: escape when danger is high around us, or chase a big
    # nearby food cluster when it's safe. Boosting costs length, so need >60 pts.
    current_danger = score_heading(st["ang"], st)[1]
    big_food_ahead = sum(
        sz for dx, dy, sz in st["foods"]
        if math.hypot(dx, dy) < 400
        and (dx * math.cos(theta) + dy * math.sin(theta)) > 0
    )
    boost = st["len"] > 60 and (
        (current_danger > 8 and danger < current_danger * 0.5)  # escape
        or (danger < 0.5 and big_food_ahead > 40)              # feast
    )
    return target, boost


def run(nick, headless, channel="msedge"):
    with sync_playwright() as p:
        # channel="msedge" uses the installed Microsoft Edge; None = bundled Chromium
        browser = p.chromium.launch(headless=headless, channel=channel)
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        page.goto(URL)
        page.wait_for_selector("#nick", timeout=30000)

        games = 0
        best_len = 0
        while True:
            games += 1
            print(f"[game {games}] starting...")
            page.evaluate(START_JS, nick)

            # wait until we're actually playing
            for _ in range(200):
                if page.evaluate("() => !!(window.playing && (window.slither || window.snake))"):
                    break
                time.sleep(0.1)

            last_report = time.time()
            while True:
                try:
                    st = page.evaluate(STATE_JS, [FOOD_RADIUS, DANGER_RADIUS])
                except Exception as e:  # page navigated / reloaded
                    print("state read failed:", e)
                    st = None
                if st is None:
                    break               # dead or not playing
                ang, boost = decide(st)
                page.evaluate(STEER_JS, [ang, boost])

                best_len = max(best_len, st["len"])
                if time.time() - last_report > 5:
                    print(f"  length={st['len']:5d}  best={best_len}  "
                          f"food={len(st['foods'])} enemies_pts={len(st['body'])}")
                    last_report = time.time()
                time.sleep(TICK)

            print(f"[game {games}] died. best length so far: {best_len}")
            time.sleep(2.5)             # let the death screen pass


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Heuristic slither.io bot")
    ap.add_argument("--nick", default="PyBot")
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--browser", default="msedge",
                    help="msedge (default), chrome, or chromium (bundled)")
    args = ap.parse_args()
    run(args.nick, args.headless,
        None if args.browser == "chromium" else args.browser)
