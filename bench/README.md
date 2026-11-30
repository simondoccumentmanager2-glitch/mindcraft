# Yosi's test course

Runs a fixed set of tasks against Yosi, the same way every time, and scores each run from
the world itself: pass or fail, seconds, API cost, deaths, and what he said.

## What it needs

- A test server (Paper or vanilla, 1.21.x) with RCON on. In `server.properties`:
  `enable-rcon=true`, `rcon.port=25575`, `rcon.password=<something>`.
- Yosi (Mindcraft) running and logged in on that server.
- A free player name for the coach account (default `Coach`). It joins, goes into spectator
  mode, and gives Yosi each task in chat. With AuthMe, set `BENCH_COACH_PASSWORD`.
- For starter tests: a flat area. Each test gets its own 25x25 spot, 48 blocks apart along x
  from `origin`, and the runner clears and resets that spot before each run.
- A `scratch` corner far from everything (at least 32x16x32 free). The runner copies a box
  there to count blocks in it, so test areas are never touched by the counting.

## Run it

    cp bench/config.example.json bench/config.json    # then edit host, ports, origin, scratch
    BENCH_RCON_PASSWORD=... node bench/run.js                         # every test once
    node bench/run.js --only walk-to-gold,craft-pickaxe --repeat 5     # learning curve
    node bench/run.js --tier 1,2 --label fresh                         # tag the run
    node bench/run.js --dry-run                                        # print the commands only
    node bench/selftest.js                                             # no server needed

Results: `bench/results/<time>-<label>.jsonl`, one line per run, plus a summary table.
Cost only shows when the runner can read Mindcraft's `bots/spend` folder (`spend_dir`).

## The three ways to compare

- **fresh**: Yosi with an empty `bots/<name>/learned` folder and no memory. The baseline.
- **learned**: with everything he has saved. Learned beating fresh means learning works.
- **repeat**: `--repeat 5` on the same tests. Time and cost should go down run by run.

## Writing a test

A test is one JSON file in `bench/tests/`. Coordinates are relative to the test's own spot
(`[0,0,0]` is the first air block above the floor where Yosi starts). Write `~x ~y ~z` in
commands, `{name}` for a named point, `{bot}` for Yosi's name.

    {
      "id": "fill-chest", "tier": 2,
      "points": { "chest": [3, 0, 0] },
      "setup": ["setblock {chest} chest"],          // console commands, run after the reset
      "give": ["wheat 12"],                         // items for Yosi
      "task": "put all your wheat in the chest at {chest}.",
      "checks": [                                   // all must pass
        { "type": "container", "pos": "chest", "item": "minecraft:wheat", "min": 12 },
        { "type": "item", "item": "minecraft:wheat", "max": 0, "min": 0 }
      ],
      "timeout_s": 120
    }

Check types: `kills` (mobs killed during the run), `alive` (no deaths during the run), `item` (in Yosi's inventory, `#minecraft:logs` style tags work), `container`
(chest, barrel...), `blocks` (count of one block type in a box), `near` (Yosi within `radius`
of a spot), `outside` (Yosi out of a box), `matches` (a box equals a reference box block for
block, for builds: put the finished build somewhere as `ref`).

For areas built by hand in a custom world, set `"absolute": true` (coordinates are then world
coordinates), `"area": [[x1,y1,z1],[x2,y2,z2]]`, and `"pristine": [x,y,z]`, the corner of an
untouched copy of the area. The runner `/clone`s the copy over the area before every run.
