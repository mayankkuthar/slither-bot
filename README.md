# slither-bot

A slither.io bot that tries to play like a careful top player: stay alive first, grow steadily, attack only when it's clearly winning, and boost only when it pays off.

It runs inside your own browser tab. You paste one script into the DevTools console and it steers your snake. It reads the game state from the page's JavaScript globals, simulates every possible heading a second or so ahead, and picks the safest useful one about 30 times a second.

> **Note:** Running a bot may break slither.io's terms of service. This is a hobby and learning project. Use it at your own discretion and don't use it to ruin other people's games.

## Results so far

From 40 recorded games (December 2026):

| | |
|---|---|
| Best length | 182 |
| Average length | 46 |
| Average survival | 90 s |
| Kills | 41 |

These are honest numbers from the in-game recorder (`slitherBot.stats`). The bot is not unbeatable yet. Most deaths now come from small snakes boosting across its head.

## Quick start (console bot, recommended)

1. Open http://slither.io in Chrome or Edge and start a game.
2. Open DevTools (F12) and go to the **Console** tab.
3. Paste the whole of [`slither_bot_console.js`](slither_bot_console.js) and press Enter.

Controls:

| | |
|---|---|
| `B` | toggle the bot on/off (off = you steer with the mouse) |
| `slitherBot.stop()` | remove the bot |
| `slitherBot.stats` | per-game results, saved in localStorage |
| `slitherBot.clearStats()` | reset the saved results |
| `slitherBot.cfg` | every tunable; change values live |
| `slitherBot.perf` | tick cost, throttling and scheduling counters |

The bot respawns on its own after a death and keeps recording games.

## How it decides

Each tick (30 ms) it does the following:

1. **Reads the state:** our head, speed and width; nearby food; every nearby snake's body points, heading, speed and length.
2. **Simulates 24–48 headings.** For each one it follows a real turning arc at the snake's turn rate, then goes straight, about 1.4 s ahead. It records:
   - `clear`: how far it can travel before touching a body or the map edge. A spatial grid keeps this fast.
   - `headT`: the earliest time an enemy head could cut across that path. Each enemy head gets a reachability model (speed, turn rate, reaction time) plus "lead" predictions for snakes trying to intercept us.
3. **Picks a mode**, in priority order:

   | Mode | When | What it does |
   |---|---|---|
   | **ESCAPE** | being encircled | find the widest long-range gap and boost through it early |
   | **COIL** | chased by heads, not enclosed | circle tightly so our own body shields the head |
   | **PANIC** | no heading is safe | take the least-bad heading |
   | **FEAST** | a dead snake's remains are reachable and uncontested | go eat them, boosting only for close, valuable piles |
   | **EVADE** | danger nearby | most clearance, away from the nearest head |
   | **ATTACK** | a smaller snake can be cut off | get in front of its head |
   | **FEED** | otherwise | dense or big food that isn't next to enemy heads, away from the crowded centre |

4. **Gates the boost.** It only boosts when roughly lined up and the path is clear at boost speed. Urgent modes may boost through tighter gaps.

## Built-in data collection

Every game is recorded so the strategy can be tuned from evidence instead of guesses:

- time and length gained per mode, boost time, and a length timeline
- a trace of the last ~100 decisions before death: mode, boost, nearest body and head, cover, free headings, and the nearest head's bearing, aim, length and speed
- feast episodes: value, distance, time, boost spent, and length gained
- network silences and client freezes, so lag deaths can be told apart from strategy deaths

## Freezes and background tabs

Two things made the bot "freeze":

- **Wi-Fi:** a 2.4 GHz link at 1 Mbps produced 1–3 s gaps in game updates. Switching to 5 GHz fixed it.
- **Chrome throttling:** when the window is covered or minimized, Chrome slows animation frames and timers to about 1 per second. The game only moves and sends input from its animation frame loop. The bot now:
  - runs the game's loop itself when frames stop (a "frame pump")
  - triggers its ticks from WebSocket messages and a Web Worker timer, which Chrome doesn't throttle

For the best results, keep the game window visible anyway.

## Python / Playwright version

[`slither_bot.py`](slither_bot.py) is the first, simpler version. It's a heading-scoring bot that drives a browser with Playwright:

```
pip install playwright
python -m playwright install chromium
python slither_bot.py --nick MyBot
```

The console bot is far more advanced. The Python one is kept for reference.

## Caveats

- The bot depends on slither.io client globals: `slither`, `slithers`, `foods`, `xm`/`ym`, `setAcceleration`, `oef`. A site update can rename them.
- It's tuned on one machine and connection. The latency and margin settings in `cfg` may need adjusting for yours.

## License

MIT. See [LICENSE](LICENSE).
