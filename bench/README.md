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

## Courses in the main world

Courses can be built in the world Yosi lives in, far from anything else. In `config.json`:

- `"shared_world": true`. The runner then never changes the time or weather (they're everyone's),
  sets the tester's respawn point at each course, waits (up to `wait_for_players_s`, default
  300) while any other player is within 24 blocks of a course, and unloads the chunks it loaded.
- `"region": [[x1, z1], [x2, z2]]`: the course strip. Every course area, spare copy, point and
  the `scratch` corner must be inside it, or the runner refuses to start. It never changes a
  block outside it.
- `"never_test": ["Yosi", "<player names>"]`: the runner clears the tested bot's inventory, so
  it refuses to test these. Test a separate bot (`"bot": "YosiTest"`).
- The real Yosi ignores the `Coach` and `YosiTest` accounts (`ignore_players` in
  `profiles/companion.json`), so their chat and `!stop` never reach him.

Each hand-built course is a test with `"absolute": true`, an `area` of at most 32,768 blocks
(32x32x32, the most one copy can reset), and `pristine`: the corner of its spare copy, inside
the region and not overlapping the course. Once a course is built, and before any test runs on
it, save the spare copy:

    node bench/run.js --save-pristine --only parkour-1,bridge-1

Every run then starts by copying the spare over the course. On a peaceful server there are no
hostile mobs, so fighting tests can't pass there.
