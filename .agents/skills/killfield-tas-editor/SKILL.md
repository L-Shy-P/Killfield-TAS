---
name: killfield-tas-editor
description: >-
  Inspect, analyze, visualize, evaluate, local-search, and bit-exactly edit Killfield
  (TankTrouble) TAS projects from the command line using `tools/tas-cli.mjs`. Use whenever
  asked to view, debug, optimize, rescue, or author a Killfield TAS replay or beat an AI
  opponent (Hybrid, Fable, T0.5, T0.8r2, T1.0, Laika, Killfield, etc.).
---

# Killfield TAS Editor Skill

This workspace provides a headless, zero-dependency, **bit-exact** Node.js CLI (`tools/tas-cli.mjs`) backed by the exact same Rust WASM physics engine (`modified/viewer/kf_engine.wasm`), `TasProject`, scoring head (`tas-scoring.js`), and real AI weights used by the web TAS editor.

Run the CLI from the Killfield package root. New and cloned projects go to `userdata/tas-projects/` by default. Use `--out <path>` for an isolated copy, and reopen a project in the viewer after editing it on disk. The CLI operates on local files and needs no running server.

---

## Core Physics & Rules Cheat Sheet

- **Tick rate**: `25 FPS` (`40 ms` per frame).
- **Tank movement** (at reference `scale = 50`):
  - Forward (`up`): `4.0 px/frame` (`~0.08` cells/frame, ~12.5 frames per cell).
  - Reverse (`down`): `2.5 px/frame` (`~0.05` cells/frame).
  - Turn (`left` / `right`): `10°/frame` (`90°` turn = `9 frames`, `180°` = `18 frames`).
  - Orientation convention: `0°` points UP (`-y`), `90°` RIGHT (`+x`), `180°` DOWN (`+y`), `270°` LEFT (`-x`).
- **Bullets**:
  - Speed `4.5 px/frame` at `scale = 50`, ricochet off walls, lethal to **both** tanks (including friendly fire!).
  - Max `5` active bullets per tank (`ammo` counts remaining available shots).
- **Settlement window**:
  - After one tank is destroyed (`RED_KO` or `BLACK_KO`), the round continues for **75 frames** (`3 s`) before `SETTLE`. If the surviving tank dies during those 75 frames, the round becomes a draw (`同归`). Always verify survival past `settlement`!
- **Seat vs. displayed colour**:
  - The engine derives spawn cells and random draws from the **seat index**, so seat 0 and seat 1 can never be swapped without changing the match.
  - A project recorded in Play mode stores `config.roles = ["black", "red"]` (seat 0 = the AI opponent was black, seat 1 = the human was red). This is **presentation only** — the tape, the physics and every action cache stay keyed by seat.
  - CLI names follow the recorded pairing: `--seat red`, `--seat black`, `red@…` and `black@…` resolve through `config.roles`, while `--seat 0` / `1` and `0@` / `1@` always name the seat itself. `inspect`, `state` and `timeline` print which seat each colour maps to.
  - Never "fix" a colour mismatch by swapping seat inputs: use `config.roles` instead.
- **Capture mode (`逐帧` / `实时`)**:
  - One state machine owns it. `captureMode` decides which option group is shown; `recording` says whether a live capture is running, and `recording ⇒ live` always holds.
  - Any explicit mode choice stops a running capture first. `J` (rebindable) starts a live capture from either mode and stops it again; stopping leaves live mode selected, so the button and the shortcut can never disagree.
  - The timeline stays editable while AI models download: rewriting a recorded frame is pure tape editing and never waits for a model. Only appending a *new* frame (`session.step`) has to wait.
- **Rebindable keys**: every shortcut in `src/tas-keymap.js` (record, seat, intent, auto-advance, map nav, playback, fullscreen, step, and the five driving keys) can be changed from the deck's 按键 button. Bindings are stored by `KeyboardEvent.code` and persisted in `localStorage`; defaults reproduce the shipped layout exactly.
- **Action bitmask & DSL**:
  - `1 = up (w/↑)`, `2 = down (s/↓)`, `4 = left (a/←)`, `8 = right (d/→)`, `16 = fire (f/•)`, `0 = none`.
  - Combine with `+`: `up+right`, `down+left+fire`, `up+fire`, `none`.
  - On an AI-controlled seat, `ai` clears manual override (`TAS_OVERRIDE_BIT`) and returns that frame to the AI.

---

## Recommended Agent Workflow

### 1. Discover & Safely Clone
Use a clone for experiments. `--map` and frame numbers are zero-based, with frame 0 showing the state before its first inputs. Prefer the project ID or absolute file path when titles are ambiguous.

```bash
node tools/tas-cli.mjs list
node tools/tas-cli.mjs clone "my-tas" --title "my-tas - Agent实验"
node tools/tas-cli.mjs inspect "my-tas - Agent实验"
```

### 2. Diagnose Key Frames (Blunders, Threats & Visuals)
Find critical frames (deaths, blunders, low WDL win%) and inspect both spatial data and rendered PNGs:

```bash
# Scan a frame range with a strong evaluator (t10 / t08r2 / t05 / hybrid)
node tools/tas-cli.mjs eval "my-tas - Agent实验" --map 0 --from 0 --to 120 --model t08r2

# Inspect exact coordinates, wall clearances, LOS, aim error, bullet threats + ASCII maze
node tools/tas-cli.mjs state "my-tas - Agent实验" --map 0 --frame 57 --ascii --eval t08r2

# Render a PNG contact sheet (filmstrip) with motion trails for multimodal visual inspection
node tools/tas-cli.mjs render "my-tas - Agent实验" --map 0 --from 40 --to 70 --step 10 --trail 15 --out scratch_filmstrip.png
```

Then inspect `scratch_filmstrip.png` directly with your image-reading tool to see exact corridor geometry, bullet angles, and tank orientations.

### 3. Prototype Edits Safely (`--dry-run` & `search`)
Always test candidate sequences with `--dry-run` or `search` before committing:

```bash
# Fast deterministic WASM branch search (tests ~150 1- and 2-phase maneuvers in <200ms)
node tools/tas-cli.mjs search "my-tas - Agent实验" --map 0 --from 45 --horizon 35 --goal survive --seat 0

# Test a custom sequence without saving yet
node tools/tas-cli.mjs edit "my-tas - Agent实验" --map 0 --seat 0 --ops "45-54:down+left, 55:down+fire, 56-75:up+right" --dry-run

# Or adopt a strong AI over a macro segment, then hand-tune micro dodges/shots
node tools/tas-cli.mjs adopt-ai "my-tas - Agent实验" --map 0 --seat 0 --from 45 --to 90 --model t08r2 --dry-run
```

### 4. Commit & Verify Settlement
Once a branch achieves the objective (e.g. opponent KO with zero self-KO through `SETTLE`):

```bash
node tools/tas-cli.mjs edit "my-tas - Agent实验" --map 0 --seat 0 --ops "45-54:down+left, 55:down+fire, 56-75:up+right" --until-settle
node tools/tas-cli.mjs inspect "my-tas - Agent实验"
node tools/tas-cli.mjs next-map "my-tas - Agent实验" --ascii
```

Remind the user to refresh the browser (or select the cloned project in `工程管理`) to watch and play back the updated TAS!

---

## Detailed Reference

For complete CLI flags, `--json` output schemas, batch JSON op files, and tactical tips (dodging, bank shots, AI seat overrides), read [references/cli-reference.md](./references/cli-reference.md).

For firsthand T0.5 behavior analysis, physics gotchas (`HEADER = 138`, fire cooldown, wall end-caps, 1-cell lock), and counterplay notes for future AI agents, read [references/t05-tactics.md](./references/t05-tactics.md).
