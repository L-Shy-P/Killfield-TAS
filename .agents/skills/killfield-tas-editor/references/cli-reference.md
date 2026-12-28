# Killfield TAS CLI Reference (`tools/tas-cli.mjs`)

All commands accept `--json` for structured machine-readable output.

## Seat vs. colour

The engine derives spawn cells and random draws from the **seat index**, so seats can never be swapped without changing the match. A project recorded in Play mode stores `config.roles = ["black", "red"]` (seat 0 was the AI opponent shown black, seat 1 was the human shown red). This is presentation only — the tape, the physics and every action cache stay keyed by seat.

- `--seat red` / `--seat black`, and the `red@` / `black@` op prefixes, resolve through `config.roles`.
- `--seat 0` / `--seat 1`, and the `0@` / `1@` op prefixes, always name the seat itself.
- `inspect`, `state` and `timeline` report `roles` and print which seat each colour maps to.
- Never "fix" a colour mismatch by swapping seat inputs — set `config.roles` instead.

---

## 1. Project & Model Discovery

| Command | Purpose |
| :--- | :--- |
| `node tools/tas-cli.mjs list [--json]` | List all projects in `userdata/tas-projects/` (recursive, including date folders). |
| `node tools/tas-cli.mjs models [--json]` | List all built-in and user-imported AI controllers (including `t08r2`, `t05`, `fable`, `hybrid`, `r21`, `laika`, `killfield`, and imported models in `userdata/models/`). |
| `node tools/tas-cli.mjs create --title "Name" [--seed 12345] [--red manual] [--black t05]` | Create a new TAS project in `userdata/tas-projects/<YYYY-MM-DD>/`. |
| `node tools/tas-cli.mjs clone <project> --title "Copy Name"` | Clone an existing project by ID, exact title, unique title substring, or file path. |
| `node tools/tas-cli.mjs inspect <project>` | Simulate every map to its end and report seed, frame count, `RedKO`, `BlkKO`, `Settle`, `End`, score, and status. |

---

## 2. Spatial, Timeline & AI Evaluation

### `state`
```bash
node tools/tas-cli.mjs state <project> --map 0 --frame 42 --ascii --eval t08r2 [--seat 0] [--json]
```
Returns:
- `maze`: `{ cols, rows, scale, worldW, worldH, wallCount }`
- `tanks[0|1]`: `{ alive, x, y, col, row, rotation, facing, size, ammo, clearance: { front, back, left, right } }`
- `tactical`: `{ distance, distanceCells, directLineOfSight, redAimErrorDeg, blackAimErrorDeg }`
- `bullets[]`: `{ id, x, y, col, row, vx, vy, distRed, distBlack, threat: { target, etaFrames, missDist } | null }`
- `eval` (when `--eval <model>` is passed): recommended action, 0–100 score, grade, moveScore, fireScore, winPct.
- `ascii` (when `--ascii` is passed): top-down ASCII grid with `R^`/`B<` headings and `*` bullets.

### `timeline`
```bash
node tools/tas-cli.mjs timeline <project> --map 0 --from 0 --to 80 [--eval hybrid] [--seat 0]
```
Prints frame-by-frame Red/Black inputs, sources (`player`, `override`, or AI controller ID), events (`RED_KO`, `BLACK_KO`, `SETTLE`, `END`), and optional per-frame AI evaluation.

### `eval`
```bash
# Single frame: full 9-move ranked breakdown + fire probability + WDL win/draw/loss %
node tools/tas-cli.mjs eval <project> --map 0 --frame 42 --model t08r2 --seat 0

# Frame range: average score + top 8 worst blunder frames
node tools/tas-cli.mjs eval <project> --map 0 --from 0 --to 200 --model t08r2 --seat 0
```

### `render`
```bash
# Single PNG frame with 15-frame motion trails and grid labels
node tools/tas-cli.mjs render <project> --map 0 --frame 42 --trail 15 --out frame42.png

# Multi-frame contact sheet PNG (filmstrip)
node tools/tas-cli.mjs render <project> --map 0 --from 20 --to 80 --step 15 --trail 10 --out strip.png
node tools/tas-cli.mjs render <project> --map 0 --frames 10,25,40,55 --out key.png

# Crisp vector SVG (single frame)
node tools/tas-cli.mjs render <project> --map 0 --frame 42 --out frame42.svg
```
Note: Keep temporary renders inside a scratch directory (not `userdata/` or `original/`), and delete or overwrite them when done.

---

## 3. Editing, Rollout & Deterministic Local Search

### Action DSL (`--ops`)
- Single frame: `16:up+fire`
- Inclusive range: `0-15:up+right` (or `0..15:up+right`)
- Multiple clauses separated by `,` or `;`:
  `"0-12:up+right, 13:up+fire, 14-28:down+left, 29-40:none"`
- Per-clause seat prefix (`red@` / `black@` / `0@` / `1@`); `red`/`black` follow the project's recorded `config.roles`, `0`/`1` name the seat:
  `"red@10-20:up+left, black@15:ai"`
- Valid key tokens:
  - Forward (`1`): `up`, `u`, `w`, `fwd`, `↑`
  - Reverse (`2`): `down`, `d`, `s`, `back`, `↓`
  - Turn CCW (`4`): `left`, `l`, `a`, `ccw`, `←`
  - Turn CW (`8`): `right`, `r`, `cw`, `→`
  - Fire (`16`): `fire`, `f`, `shoot`, `space`, `•`
  - Idle (`0`): `none`, `idle`, `stop`, `0`, `-`
  - Release AI override: `ai`, `auto`, `release`

### Batch JSON Ops File (`--file ops.json`)
```json
[
  { "from": 0, "to": 14, "seat": 0, "action": "up+right" },
  { "from": 15, "to": 15, "seat": 0, "action": "up+fire" },
  { "from": 16, "to": 30, "seat": 0, "action": "down+left" }
]
```

### `edit`
```bash
node tools/tas-cli.mjs edit <project> --map 0 --seat 0 --ops "10-25:up+right, 26:fire" [--extend 60] [--until-settle] [--dry-run]
```
- Simulates the entire map before and after applying edits and prints a concise diff (`len`, `redKO`, `blkKO`, `settle`, `score`, `winner`).
- `--extend N` advances `N` extra frames after the edited tail so you can observe bullet travel or settlement.
- `--until-settle` advances pure neutral `[0, 0]` frames after a KO until the 75-frame settlement finishes (`roundEnded: true`).
- `--dry-run` evaluates the edit without writing to disk.

### `next-map`
```bash
node tools/tas-cli.mjs next-map <project> [--dry-run] [--ascii]
```
Completes any remaining neutral settlement padding on the final map, verifies `roundEnded: true`, advances to the next random/chained map, saves (with `actionCache`), and prints the new map's seed and opening state.

### `adopt-ai`
```bash
node tools/tas-cli.mjs adopt-ai <project> --map 0 --seat 0 --from 0 --to 80 --model t08r2 [--dry-run]
```
Rolls out the real AI model continuously frame-by-frame (accounting for stateful memory & search in `t08r2`/`t05`/`fable`) and applies its decisions to the tape.

### `search`
```bash
node tools/tas-cli.mjs search <project> --map 0 --seat 0 --from 45 --horizon 35 --goal win [--top 5] [--apply]
```
Goals:
- `win` (default): prioritize opponent KO while keeping self alive.
- `survive`: maximize survival frames and bullet clearance.
- `kill`: fastest opponent KO while minimizing self-KO risk.

Returns ranked candidate plans with ready-to-use `--ops` strings. Pass `--apply` to immediately apply and save rank `#1`.

### `trim`
```bash
node tools/tas-cli.mjs trim <project> --map 0 --to 120
```
Truncates recorded frames after frame `120`.

---

## 4. Tactical Tips for LLM Agents

1. **Aim calculation**: `redAimErrorDeg` tells you the exact signed angle to turn (`+` = turn `right` at `10°/frame`, `-` = turn `left` at `10°/frame`). An error of `+34°` takes `3`–`4` frames of `right` to line up a direct shot!
2. **Respect recoil/self-hits**: Firing right next to a wall bounces the bullet straight back into your own tank (`clearance.front < 18` is dangerous unless angled).
3. **Never stop at KO frame**: A kill triggers a `75`-frame settlement countdown. Always run `--extend 80` (or check `inspect`) to confirm no stray bullet causes a double-KO (`同归`).
4. **Combine AI macro + surgical micro**: Use `adopt-ai --model t08r2` to quickly build a strong baseline, use `eval` to spot tactical blunders or missed kills, then use `search` + `edit` to craft frame-perfect dodges or kill shots!
