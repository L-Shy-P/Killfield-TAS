#!/usr/bin/env node
/**
 * Killfield TAS CLI for LLM Agents & Power Users.
 *
 * Run `node tools/tas-cli.mjs --help` for full usage.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  AI_CONTROLLERS,
  CONTROLLER_NAMES,
  HeadlessTasRuntime,
  PROJECTS_DIR,
  REPO_ROOT,
  TAS_ACTION_MASK,
  TAS_OVERRIDE_BIT,
  analyzeRenderBuffer,
  formatActionMask,
  listProjects,
  loadProjectEnvelope,
  mapSeed,
  parseOpsSpec,
  r21ActionToMask,
  renderAsciiMaze,
  renderFrameSvg,
  renderFramesPng,
  resolveProjectFile,
  saveProjectEnvelope,
  scoreAction,
  searchManeuvers,
} from './tas-engine.mjs';

const HELP = `Killfield TAS CLI — Headless bit-exact TAS inspection, evaluation, rendering & editing tool.

Usage:
  node tools/tas-cli.mjs <command> [args] [options]

Commands:
  list                                 List all TAS projects in userdata/tas-projects/
  models                               List all available built-in & imported AI controllers
  create --title <name> [opts]         Create a new TAS project (--seed N --red manual --black t05)
  clone <project> --title <name>       Safely clone an existing project for experiments
  inspect <project>                    Show project config, maps, markers (KO/settlement/end) & scores
  state <project> --frame F [opts]     Inspect tanks, bullets, LOS, threats, ASCII maze (--map M --ascii --eval model)
  timeline <project> [opts]            Show frame-by-frame inputs & events (--map M --from A --to B --eval model)
  eval <project> --frame F [opts]      Run real AI scoring (9-move + fire + WDL) or range blunder scan (--to F2 --model t08r2)
  edit <project> --ops <dsl> [opts]    Apply batch edits & re-simulate (--map M --seat 0 --extend N --until-settle --dry-run --file ops.json)
  next-map <project> [opts]            Finish neutral settlement on last map and advance to the next map (--dry-run --ascii)
  adopt-ai <project> --from A --to B   Roll out & apply an AI model over a frame range (--model t08r2 --seat 0 --dry-run)
  search <project> --from A [opts]     Fast WASM branch search (--horizon 30 --goal win|kill|survive --seat 0 --apply)
  render <project> --out <file> [opts] Render PNG/SVG frame or multi-frame contact sheet (--frame F | --frames A,B,C --trail 15)
  trim <project> --map M --to F        Trim map inputs after frame F and save

Global options:
  --json                               Emit machine-readable JSON output
  --map <N>                            0-based map index (default: project activeMapIndex)
  --seat <0|1|red|black>               Target seat (default: 0 / red)
  --help, -h                           Show this help

Action DSL (--ops):
  "<frame[-end]>:<action>, ..."  e.g. "0-15:up+right, 16:up+fire, 17-30:left, 35:none"
  Seat prefix supported:         "red@10-20:up+fire, black@15:ai"
  Keys: up(w/↑), down(s/↓), left(a/←), right(d/→), fire(f/•), none(0), ai (release AI override)
`;

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { flags.help = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) flags[key] = true;
        else { flags[key] = next; i++; }
      }
    } else {
      pos.push(a);
    }
  }
  return { cmd: pos[0], args: pos.slice(1), flags };
}

function parseSeat(v, fallback = 0, roles = ['red', 'black']) {
  if (v === undefined || v === null || v === true) return fallback;
  const s = String(v).toLowerCase();
  // Seat indices stay authoritative (the engine derives spawn cells from them);
  // red / black resolve through the project's recorded display pairing.
  if (s === '0') return 0;
  if (s === '1') return 1;
  if (s === 'red' || s === 'r') return roles[1] === 'red' ? 1 : 0;
  if (s === 'black' || s === 'b') return roles[1] === 'black' ? 1 : 0;
  throw new Error(`Invalid --seat "${v}" (expected 0/1 or red/black)`);
}

function parseMapIndex(v, project) {
  if (v === undefined || v === null || v === true) return project.activeMapIndex;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n >= project.maps.length) {
    throw new Error(`Invalid --map ${v}. Project has ${project.maps.length} map(s) (0..${project.maps.length - 1}).`);
  }
  return n;
}

function sanitizeFileName(name) {
  return String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'untitled';
}

async function simulateMapToEnd(project, mapIndex) {
  await project.selectMap(mapIndex);
  const target = project.maps[mapIndex].inputs.length;
  if (target > 0) await project.seekAsync(target);
  const m = project.maps[mapIndex];
  const st = analyzeRenderBuffer(project.adapter.readRender(), null, project.adapter.ammo?.(), project.roles);
  const deaths = m.markers?.deaths ?? [null, null];
  const redSeat = project.isRedSeat(1) ? 1 : 0;
  const redDeath = deaths[redSeat] ?? null;
  const blackDeath = deaths[1 - redSeat] ?? null;
  let winner = null;
  if (project.roundEnded) {
    if (blackDeath != null && redDeath == null) winner = 'red';
    else if (redDeath != null && blackDeath == null) winner = 'black';
    else if (redDeath != null && blackDeath != null) winner = 'draw';
  }
  return {
    mapIndex,
    seed: mapSeed(project.config, mapIndex),
    length: m.inputs.length,
    playableLength: project.playableLength,
    controllers: project.controllersAt(0, mapIndex),
    roles: [...project.roles],
    markers: {
      redDeath,
      blackDeath,
      settlement: m.markers?.settlement ?? null,
      end: m.markers?.end ?? null,
    },
    roundEnded: project.roundEnded,
    winner,
    scores: st.scores,
    alive: [!!st.tanks[0]?.alive, !!st.tanks[1]?.alive],
  };
}

function printOutput(data, formatter, asJson) {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(formatter(data));
  }
}

async function main() {
  const { cmd, args, flags } = parseArgs(process.argv.slice(2));
  if (!cmd || flags.help) {
    console.log(HELP);
    return;
  }
  const asJson = !!flags.json;

  // --- Commands that don't require WASM ---
  if (cmd === 'list') {
    const projects = listProjects(flags.dir ? path.resolve(flags.dir) : PROJECTS_DIR);
    printOutput(projects, (list) => {
      if (!list.length) return 'No TAS projects found in userdata/tas-projects/.';
      const lines = ['ID                                    Title                        Controllers              Maps  Frames  Path'];
      for (const p of list) {
        const ctrls = `${p.controllers[0]} vs ${p.controllers[1]}`;
        lines.push(`${p.id.padEnd(37)} ${p.title.slice(0, 26).padEnd(28)} ${ctrls.slice(0, 22).padEnd(24)} ${String(p.mapCount).padStart(4)}  ${String(p.frameCount).padStart(6)}  ${p.relPath}`);
      }
      return lines.join('\n');
    }, asJson);
    return;
  }

  const runtime = new HeadlessTasRuntime();

  if (cmd === 'models') {
    await runtime.init();
    const list = AI_CONTROLLERS.map(c => ({
      id: c.id,
      name: c.name,
      kind: c.kind,
      tas: c.tas !== false,
      stateful: !!c.stateful,
      hasEval: !!c.hasEval,
      imported: !!c.imported,
    }));
    printOutput(list, (rows) => {
      const lines = ['ID                             Name               TAS   Eval  Imported'];
      for (const r of rows) {
        lines.push(`${r.id.padEnd(30)} ${r.name.padEnd(18)} ${(r.tas ? 'yes' : 'no').padEnd(5)} ${(r.hasEval ? 'WDL' : '-').padEnd(5)} ${r.imported ? 'yes' : 'no'}`);
      }
      return lines.join('\n');
    }, asJson);
    return;
  }

  if (cmd === 'create') {
    const title = String(flags.title ?? `Agent TAS ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`);
    const seed = flags.seed != null ? (Number(flags.seed) >>> 0) : (crypto.randomBytes(4).readUInt32BE(0) >>> 0);
    const red = String(flags.red ?? 'manual');
    const black = String(flags.black ?? 'hybrid');
    await runtime.ensureControllers([red, black]);
    const config = {
      seed,
      controllers: [red, black],
      ...(flags.chained ? {} : { mapSeeds: [] }),
    };
    const session = await runtime.openSession({ config });
    try {
      const exported = session.project.exportProject();
      const id = crypto.randomUUID();
      const dateDir = new Date().toISOString().slice(0, 10);
      const outPath = flags.out
        ? path.resolve(flags.out)
        : path.join(PROJECTS_DIR, dateDir, `${sanitizeFileName(title)}.json`);
      const saved = saveProjectEnvelope(
        outPath,
        { id, title, revision: crypto.randomUUID(), source: 'tas' },
        exported,
        { create: true, actionCache: session.project.exportActionCache() },
      );
      const result = { id: saved.id, title: saved.title, seed, mapMode: flags.chained ? 'chained' : 'random', controllers: [red, black], file: outPath, relPath: path.relative(REPO_ROOT, outPath).replace(/\\/g, '/') };
      printOutput(result, r => `Created TAS project "${r.title}"\n  id:          ${r.id}\n  seed:        ${r.seed} (${r.mapMode})\n  controllers: ${r.controllers[0]} vs ${r.controllers[1]}\n  file:        ${r.relPath}`, asJson);
    } finally {
      session.dispose();
    }
    return;
  }

  if (cmd === 'clone') {
    const srcFile = resolveProjectFile(args[0]);
    const { envelope, project } = loadProjectEnvelope(srcFile);
    const title = String(flags.title ?? `${envelope.title} (clone)`);
    const id = crypto.randomUUID();
    const dateDir = new Date().toISOString().slice(0, 10);
    const outPath = flags.out
      ? path.resolve(flags.out)
      : path.join(PROJECTS_DIR, dateDir, `${sanitizeFileName(title)}.json`);
    const saved = saveProjectEnvelope(
      outPath,
      {
        id,
        title,
        revision: crypto.randomUUID(),
        source: envelope.source ?? (project.tas === false ? 'match' : 'tas'),
        favorite: !!envelope.favorite,
        archived: !!envelope.archived,
        ...(envelope.matchMeta ? { matchMeta: envelope.matchMeta } : {}),
      },
      project,
      { create: true, actionCache: envelope.actionCache ?? null },
    );
    const result = { id: saved.id, title: saved.title, from: path.relative(REPO_ROOT, srcFile).replace(/\\/g, '/'), file: outPath, relPath: path.relative(REPO_ROOT, outPath).replace(/\\/g, '/') };
    printOutput(result, r => `Cloned "${r.from}" -> "${r.title}"\n  id:   ${r.id}\n  file: ${r.relPath}`, asJson);
    return;
  }

  // --- Commands operating on an existing project ---
  const projectFile = resolveProjectFile(args[0]);
  const { envelope, project: projJson, isRawExport } = loadProjectEnvelope(projectFile);
  const evalModel = flags.eval || flags.model ? String(flags.eval || flags.model) : null;
  const extraControllers = evalModel && evalModel !== 'true' && evalModel !== 'follow' ? [evalModel] : [];
  const requestedMap = flags.map != null && flags.map !== true ? Number(flags.map) : (cmd === 'inspect' ? 0 : null);
  const handle = await runtime.openSession(projJson, {
    extraControllers,
    initialMapIndex: requestedMap,
    actionCache: envelope.actionCache ?? null,
  });
  const { project, adapter } = handle;

  try {
    if (cmd === 'inspect') {
      const maps = [];
      for (let i = 0; i < project.maps.length; i++) {
        maps.push(await simulateMapToEnd(project, i));
      }
      const info = {
        id: envelope.id,
        title: envelope.title,
        file: path.relative(REPO_ROOT, projectFile).replace(/\\/g, '/'),
        revision: envelope.revision ?? 0,
        controllers: project.config.controllers,
        roles: [...project.roles],
        activeMapIndex: project.activeMapIndex,
        maps,
      };
      printOutput(info, (d) => {
        const redSeat = d.roles[1] === 'red' ? 1 : 0;
        const blackSeat = 1 - redSeat;
        const lines = [
          `Project: "${d.title}" (${d.id})`,
          `File:    ${d.file}  (rev ${d.revision})`,
          `Sides:   Red=${d.controllers[redSeat]} (${CONTROLLER_NAMES[d.controllers[redSeat]] ?? d.controllers[redSeat]}) [seat ${redSeat}] vs Black=${d.controllers[blackSeat]} (${CONTROLLER_NAMES[d.controllers[blackSeat]] ?? d.controllers[blackSeat]}) [seat ${blackSeat}]`,
          `Maps (${d.maps.length}):`,
          '  Idx  Seed        Len  RedKO  BlkKO  Settle  End  Score  Winner  Status',
        ];
        for (const m of d.maps) {
          const mk = m.markers ?? {};
          const status = m.roundEnded ? 'ended' : (mk.settlement != null ? 'settled' : 'open');
          lines.push(
            `  ${String(m.mapIndex).padStart(3)}  ${String(m.seed).padEnd(10)}  ${String(m.length).padStart(3)}  ` +
            `${String(mk.redDeath ?? '-').padStart(5)}  ${String(mk.blackDeath ?? '-').padStart(5)}  ` +
            `${String(mk.settlement ?? '-').padStart(6)}  ${String(mk.end ?? '-').padStart(3)}  ` +
            `${m.scores[0]}-${m.scores[1]}    ${String(m.winner ?? '-').padEnd(6)}  ${status}`,
          );
        }
        return lines.join('\n');
      }, asJson);
      return;
    }

    const mapIndex = parseMapIndex(flags.map, project);
    await project.selectMap(mapIndex);

    if (cmd === 'state') {
      const frame = Number(flags.frame ?? project.frame);
      if (!Number.isInteger(frame) || frame < 0) throw new Error(`Invalid --frame "${flags.frame}"`);
      let prevBuf = null;
      if (frame > 0) {
        await project.seekAsync(frame - 1);
        prevBuf = Float32Array.from(adapter.readRender());
      }
      await project.seekAsync(frame);
      const curBuf = Float32Array.from(adapter.readRender());
      const state = analyzeRenderBuffer(curBuf, prevBuf, adapter.ammo?.(), project.roles);
      const rawIn = project.maps[mapIndex].inputs[frame] ?? [0, 0];
      const packed = project.frameActions(frame);
      const resolved = [0, 1].map((s) => {
        const ctrl = project.controllersAt(frame)[s];
        if (ctrl === 'manual' || (rawIn[s] & TAS_OVERRIDE_BIT)) return rawIn[s] & TAS_ACTION_MASK;
        return packed != null ? ((packed >> (8 * s)) & 255) : null;
      });
      let evalOut = null;
      if (evalModel && evalModel !== 'true') {
        const seat = parseSeat(flags.seat, 0, project.roles);
        project.setIntentEnabled(true);
        project.setIntentSource(seat, evalModel);
        project.updateIntents({ budgetMs: 800, currentOnly: true });
        const intent = project.intentAt(frame, seat);
        const ev = intent ? scoreAction(intent, resolved[seat] ?? 0) : null;
        if (ev) {
          evalOut = {
            seat,
            model: evalModel,
            recommended: formatActionMask(intent.mask, { ascii: true }),
            evaluation: {
              score: Math.round(ev.score),
              grade: ev.grade,
              moveScore: Math.round(ev.move?.score ?? ev.score),
              fireScore: Math.round(ev.fire?.score ?? ev.score),
              winPct: ev.winProb != null ? Math.round(ev.winProb * 1000) / 10 : null,
            },
          };
        }
      }
      const redSeat = project.isRedSeat(1) ? 1 : 0;
      const blackSeat = 1 - redSeat;
      const payload = {
        mapIndex,
        frame,
        controllers: project.controllersAt(frame),
        roles: [...project.roles],
        inputs: {
          red: formatActionMask(resolved[redSeat], { ascii: true }),
          black: formatActionMask(resolved[blackSeat], { ascii: true }),
        },
        maze: state.maze,
        scores: state.scores,
        roundEnded: state.roundEnded,
        tanks: state.tanks,
        tactical: state.tactical,
        bullets: state.bullets,
        eval: evalOut,
        ascii: flags.ascii ? renderAsciiMaze(state) : undefined,
      };
      printOutput(payload, (d) => {
        const lines = [
          `Map ${d.mapIndex} · Frame ${d.frame} · Score ${d.scores[0]}-${d.scores[1]} · Maze ${d.maze.cols}x${d.maze.rows} (scale=${d.maze.scale})`,
          `Inputs: Red=${d.inputs.red} (${d.controllers[redSeat]}) [seat ${redSeat}] | Black=${d.inputs.black} (${d.controllers[blackSeat]}) [seat ${blackSeat}]`,
        ];
        for (const t of d.tanks) {
          if (!t) continue;
          const cl = t.clearance ? `clear[F:${t.clearance.front} B:${t.clearance.back} L:${t.clearance.left} R:${t.clearance.right}]` : '';
          lines.push(`  ${t.name.toUpperCase().padEnd(5)} ${t.alive ? 'ALIVE' : 'DEAD '} pos=(${t.x}, ${t.y}) cell=(${t.col},${t.row}) rot=${t.rotation}° ammo=${t.ammo ?? '?'} ${cl}`);
        }
        if (d.tactical) {
          lines.push(`Tactical: dist=${d.tactical.distance} (${d.tactical.distanceCells} cells) LOS=${d.tactical.directLineOfSight} redAimErr=${d.tactical.redAimErrorDeg}° blackAimErr=${d.tactical.blackAimErrorDeg}°`);
        }
        lines.push(`Bullets (${d.bullets.length}):`);
        for (const b of d.bullets) {
          const vel = b.vx != null ? `v=(${b.vx},${b.vy})` : 'v=(?)';
          const thr = b.threat ? ` [THREAT->${b.threat.target} in ~${b.threat.etaFrames}f]` : '';
          lines.push(`  #${b.id} (${b.x},${b.y}) cell=(${b.col},${b.row}) ${vel} dR=${b.distRed ?? '-'} dB=${b.distBlack ?? '-'}${thr}`);
        }
        if (d.eval) {
          const ev = d.eval.evaluation;
          lines.push(`AI Eval (${d.eval.model}, seat=${d.eval.seat}): best=${d.eval.recommended} · score=${ev.score} (${ev.grade}) · moveScore=${ev.moveScore} · fireScore=${ev.fireScore}${ev.winPct != null ? ` · win=${ev.winPct}%` : ''}`);
        }
        if (d.ascii) lines.push('', d.ascii);
        return lines.join('\n');
      }, asJson);
      return;
    }

    if (cmd === 'timeline') {
      const len = project.maps[mapIndex].inputs.length;
      const from = Math.max(0, Number(flags.from ?? 0));
      const to = Math.min(len, Number(flags.to ?? Math.min(len, from + 60)));
      await project.seekAsync(to);
      const seat = parseSeat(flags.seat, 0, project.roles);
      if (evalModel && evalModel !== 'true') {
        project.setIntentEnabled(true);
        project.setIntentSource(seat, evalModel);
        for (let f = from; f <= to; f++) {
          await project.seekAsync(f);
          project.updateIntents({ budgetMs: 300, currentOnly: true });
        }
      }
      const mk = project.maps[mapIndex].markers ?? {};
      const redSeat = project.isRedSeat(1) ? 1 : 0;
      const blackSeat = 1 - redSeat;
      const rows = [];
      for (let f = from; f < to; f++) {
        const raw = project.maps[mapIndex].inputs[f] ?? [0, 0];
        const ctrls = project.controllersAt(f);
        const packed = project.frameActions(f);
        const maskFor = (s) => (ctrls[s] === 'manual' || (raw[s] & TAS_OVERRIDE_BIT))
          ? (raw[s] & TAS_ACTION_MASK)
          : (packed != null ? ((packed >> (8 * s)) & 255) : null);
        const rMask = maskFor(redSeat);
        const bMask = maskFor(blackSeat);
        const events = [];
        if (mk.deaths?.[redSeat] === f) events.push('RED_KO');
        if (mk.deaths?.[blackSeat] === f) events.push('BLACK_KO');
        if (mk.settlement === f) events.push('SETTLE');
        if (mk.end === f) events.push('END');
        let scoreInfo = null;
        if (evalModel && evalModel !== 'true') {
          const intent = project.intentAt(f, seat);
          const ev = intent ? scoreAction(intent, seat === redSeat ? (rMask ?? 0) : (bMask ?? 0)) : null;
          if (ev) {
            scoreInfo = {
              score: Math.round(ev.score),
              grade: ev.grade,
              best: formatActionMask(intent.mask, { ascii: true }),
              winPct: ev.winProb != null ? Math.round(ev.winProb * 1000) / 10 : null,
            };
          }
        }
        rows.push({
          frame: f,
          red: formatActionMask(rMask, { ascii: true }),
          redSrc: ctrls[redSeat] === 'manual' ? 'player' : (raw[redSeat] & TAS_OVERRIDE_BIT ? 'override' : ctrls[redSeat]),
          black: formatActionMask(bMask, { ascii: true }),
          blackSrc: ctrls[blackSeat] === 'manual' ? 'player' : (raw[blackSeat] & TAS_OVERRIDE_BIT ? 'override' : ctrls[blackSeat]),
          events,
          eval: scoreInfo,
        });
      }
      printOutput({ mapIndex, from, to, roles: [...project.roles], rows }, (d) => {
        const lines = [`Map ${d.mapIndex} Timeline [${d.from}..${d.to - 1}]  (red=seat ${redSeat}, black=seat ${blackSeat}):`, 'Frame  Red (src)               Black (src)             Eval / Events'];
        for (const r of d.rows) {
          const rCol = `${r.red} (${r.redSrc})`.padEnd(23);
          const bCol = `${r.black} (${r.blackSrc})`.padEnd(23);
          const ev = r.eval ? `${r.eval.score} ${r.eval.grade} best=${r.eval.best}${r.eval.winPct != null ? ` W:${r.eval.winPct}%` : ''}` : '';
          const evt = r.events.join(',');
          lines.push(`${String(r.frame).padStart(5)}  ${rCol} ${bCol} ${[ev, evt].filter(Boolean).join(' · ')}`);
        }
        return lines.join('\n');
      }, asJson);
      return;
    }

    if (cmd === 'eval') {
      const model = String(flags.model ?? flags.eval ?? 'hybrid');
      await runtime.ensureControllers([model]);
      const seat = parseSeat(flags.seat, 0, project.roles);
      const from = Number(flags.from ?? flags.frame ?? 0);
      const to = flags.to != null ? Number(flags.to) : from;
      const len = project.maps[mapIndex].inputs.length;
      const clampedTo = Math.min(Math.max(from, to), Math.max(0, len - 1));
      project.setIntentEnabled(true);
      project.setIntentSource(seat, model);
      project.setIntentSource(1 - seat, 'off');

      const frames = [];
      for (let f = from; f <= clampedTo; f++) {
        await project.seekAsync(f);
        project.updateIntents({ budgetMs: 600, currentOnly: true });
        const intent = project.intentAt(f, seat);
        const raw = project.maps[mapIndex].inputs[f] ?? [0, 0];
        const ctrl = project.controllersAt(f)[seat];
        const packed = project.frameActions(f);
        const actual = (ctrl === 'manual' || (raw[seat] & TAS_OVERRIDE_BIT))
          ? (raw[seat] & TAS_ACTION_MASK)
          : (packed != null ? ((packed >> (8 * seat)) & 255) : 0);
        const ev = intent ? scoreAction(intent, actual) : null;
        if (!ev) continue;
        const moveScores = [];
        if (from === clampedTo && Array.isArray(ev.move?.combos)) {
          for (let m = 0; m < ev.move.combos.length; m++) {
            const opt = ev.move.combos[m];
            moveScores.push({
              move: formatActionMask(opt.mask ?? r21ActionToMask(m * 2), { ascii: true }),
              score: Math.round(opt.score),
            });
          }
          moveScores.sort((a, b) => b.score - a.score);
        }
        frames.push({
          frame: f,
          actual: formatActionMask(actual, { ascii: true }),
          best: formatActionMask(intent.mask, { ascii: true }),
          score: Math.round(ev.score),
          grade: ev.grade,
          moveScore: Math.round(ev.move?.score ?? ev.score),
          fireScore: Math.round(ev.fire?.score ?? ev.score),
          fireProb: ev.fire?.prob != null ? Math.round(ev.fire.prob * 100) : null,
          winPct: ev.winProb != null ? Math.round(ev.winProb * 1000) / 10 : null,
          wdl: intent.eval ? { win: Math.round(intent.eval.win * 1000) / 10, draw: Math.round(intent.eval.draw * 1000) / 10, loss: Math.round(intent.eval.loss * 1000) / 10 } : null,
          moveBreakdown: from === clampedTo ? moveScores : undefined,
        });
      }
      const avg = frames.length ? Math.round((frames.reduce((s, x) => s + x.score, 0) / frames.length) * 10) / 10 : null;
      const worst = [...frames].sort((a, b) => a.score - b.score).slice(0, 8);
      printOutput({ mapIndex, seat, model, from, to: clampedTo, avgScore: avg, worst, frames }, (d) => {
        if (d.frames.length === 1) {
          const x = d.frames[0];
          const lines = [
            `Eval Map ${d.mapIndex} Frame ${x.frame} (${d.model}, seat=${d.seat}):`,
            `  Actual: ${x.actual}  |  Best: ${x.best}  |  Score: ${x.score} (${x.grade})`,
            `  MoveScore: ${x.moveScore}  |  FireScore: ${x.fireScore} (fireProb=${x.fireProb ?? '?'}%)${x.wdl ? `  |  WDL: W ${x.wdl.win}% / D ${x.wdl.draw}% / L ${x.wdl.loss}%` : ''}`,
            `  All 9 moves ranked: ${(x.moveBreakdown ?? []).map(m => `${m.move}:${m.score}`).join(', ')}`,
          ];
          return lines.join('\n');
        }
        const lines = [
          `Eval Range Map ${d.mapIndex} [${d.from}..${d.to}] (${d.model}, seat=${d.seat}): avg=${d.avgScore} (${d.frames.length} frames)`,
          'Top worst frames:',
        ];
        for (const w of d.worst) {
          lines.push(`  F${String(w.frame).padStart(4)}  score=${String(w.score).padStart(3)} (${w.grade.padEnd(10)}) actual=${w.actual.padEnd(14)} best=${w.best}${w.winPct != null ? ` W:${w.winPct}%` : ''}`);
        }
        return lines.join('\n');
      }, asJson);
      return;
    }

    if (cmd === 'edit') {
      const defaultSeat = parseSeat(flags.seat, 0, project.roles);
      const rawOps = flags.file ? fs.readFileSync(path.resolve(flags.file), 'utf8') : flags.ops;
      if (!rawOps) throw new Error('edit requires --ops "<dsl>" or --file <ops.json>');
      const ops = parseOpsSpec(rawOps, defaultSeat, project.roles);
      const before = await simulateMapToEnd(project, mapIndex);

      let maxFrameTouched = before.length;
      for (const op of ops) if (op.to + 1 > maxFrameTouched) maxFrameTouched = op.to + 1;
      const extend = flags.extend != null ? Number(flags.extend) : 0;
      const targetLen = Math.max(before.length, maxFrameTouched) + Math.max(0, extend);

      // Apply edits cleanly frame by frame
      const m = project.maps[mapIndex];
      const byFrame = new Map();
      for (const op of ops) {
        for (let f = op.from; f <= op.to; f++) {
          if (!byFrame.has(f)) byFrame.set(f, new Map());
          byFrame.get(f).set(op.seat, op);
        }
      }
      const sortedFrames = [...byFrame.keys()].sort((a, b) => a - b);
      for (const f of sortedFrames) {
        if (f > m.inputs.length) {
          // Extend with idle/AI up to f
          await project.seekAsync(m.inputs.length);
          while (m.inputs.length < f && !project.roundEnded) project.step([0, 0]);
        }
        if (f === m.inputs.length && !project.roundEnded) {
          await project.seekAsync(f);
          const nextIn = [0, 0];
          const ctrls = project.controllersAt(f);
          for (const [seat, op] of byFrame.get(f)) {
            if (op.releaseAi) nextIn[seat] = 0;
            else nextIn[seat] = ctrls[seat] !== 'manual' ? (op.mask | TAS_OVERRIDE_BIT) : op.mask;
          }
          project.step(nextIn);
        } else if (f < m.inputs.length) {
          const nextIn = (m.inputs[f] ?? [0, 0]).slice(0, 2);
          const ctrls = project.controllersAt(f);
          for (const [seat, op] of byFrame.get(f)) {
            if (op.releaseAi) nextIn[seat] = 0;
            else nextIn[seat] = ctrls[seat] !== 'manual' ? (op.mask | TAS_OVERRIDE_BIT) : op.mask;
          }
          project.edit(f, nextIn);
        }
      }
      // Extend further if requested and round hasn't ended
      if (extend > 0) {
        await project.seekAsync(m.inputs.length);
        while (m.inputs.length < targetLen && !project.roundEnded) project.step([0, 0]);
      }
      // Optionally advance pure neutral [0, 0] frames through the 75-frame settlement window until round ends.
      if (flags['until-settle']) {
        await project.seekAsync(m.inputs.length);
        if (project.canAutoCompleteSettlement()) {
          project.autoCompleteSettlement();
        } else {
          let settleGuard = 0;
          while (!project.roundEnded && settleGuard++ < 100) {
            const dead = adapter.deadSeats?.() ?? [];
            if (dead.length === 0) break;
            project.step([0, 0]);
          }
          if (project.canAutoCompleteSettlement()) project.autoCompleteSettlement();
        }
      }
      const after = await simulateMapToEnd(project, mapIndex);
      const saved = !flags['dry-run'];
      if (saved) {
        saveProjectEnvelope(projectFile, envelope, project.exportProject(), { isRawExport, actionCache: project.exportActionCache() });
      }
      const payload = { mapIndex, dryRun: !saved, appliedOps: ops.length, before, after };
      printOutput(payload, (d) => {
        const b = d.before, a = d.after;
        return [
          `${d.dryRun ? '[DRY-RUN] ' : '[SAVED] '}Edited Map ${d.mapIndex} (${d.appliedOps} op(s)):`,
          `  Before: len=${b.length} redKO=${b.markers.redDeath ?? '-'} blkKO=${b.markers.blackDeath ?? '-'} settle=${b.markers.settlement ?? '-'} score=${b.scores[0]}-${b.scores[1]} winner=${b.winner ?? '-'}`,
          `  After:  len=${a.length} redKO=${a.markers.redDeath ?? '-'} blkKO=${a.markers.blackDeath ?? '-'} settle=${a.markers.settlement ?? '-'} score=${a.scores[0]}-${a.scores[1]} winner=${a.winner ?? '-'}`,
        ].join('\n');
      }, asJson);
      return;
    }

    if (cmd === 'next-map') {
      const lastIndex = project.maps.length - 1;
      await project.selectMap(lastIndex);
      await project.seekAsync(project.maps[lastIndex].inputs.length);
      if (project.canAutoCompleteSettlement()) {
        project.autoCompleteSettlement();
      }
      if (!project.roundEnded) {
        throw new Error(`Map ${lastIndex} has not ended/settled yet (frame=${project.frame}, len=${project.maps[lastIndex].inputs.length}). Finish the round and settle first (e.g. edit --until-settle).`);
      }
      const newMapIndex = await project.advanceToNextMap();
      const saved = !flags['dry-run'];
      if (saved) {
        saveProjectEnvelope(projectFile, envelope, project.exportProject(), { isRawExport, actionCache: project.exportActionCache() });
      }
      const buf = Float32Array.from(adapter.readRender());
      const state = analyzeRenderBuffer(buf, null, adapter.ammo?.(), project.roles);
      const payload = {
        dryRun: !saved,
        previousMapIndex: lastIndex,
        mapIndex: newMapIndex,
        seed: mapSeed(project.config, newMapIndex),
        scores: state.scores,
        maze: state.maze,
        tanks: state.tanks,
        tactical: state.tactical,
        ascii: flags.ascii ? renderAsciiMaze(state) : undefined,
      };
      printOutput(payload, (d) => {
        const lines = [
          `${d.dryRun ? '[DRY-RUN] ' : '[SAVED] '}Advanced to Map ${d.mapIndex} (seed=${d.seed}) · Score ${d.scores[0]}-${d.scores[1]} · Maze ${d.maze.cols}x${d.maze.rows}`,
        ];
        if (d.tactical) {
          lines.push(`Tactical: dist=${d.tactical.distance} (${d.tactical.distanceCells} cells) LOS=${d.tactical.directLineOfSight} redAimErr=${d.tactical.redAimErrorDeg}° blackAimErr=${d.tactical.blackAimErrorDeg}°`);
        }
        if (d.ascii) lines.push('', d.ascii);
        return lines.join('\n');
      }, asJson);
      return;
    }

    if (cmd === 'adopt-ai') {
      const seat = parseSeat(flags.seat, 0, project.roles);
      const model = String(flags.model ?? 'hybrid');
      const from = Number(flags.from ?? 0);
      const to = Number(flags.to ?? (from + 30));
      await runtime.ensureControllers([model]);
      const before = await simulateMapToEnd(project, mapIndex);
      project.setIntentEnabled(true);
      project.setIntentSource(seat, model);
      project.setIntentSource(1 - seat, 'off');

      const applied = [];
      for (let f = from; f <= to; f++) {
        const m = project.maps[mapIndex];
        if (f > m.inputs.length) break;
        await project.seekAsync(f);
        if (project.roundEnded || (m.markers?.settlement != null && f >= m.markers.settlement)) break;
        project.updateIntents({ budgetMs: 600, currentOnly: true });
        const intent = project.intentAt(f, seat);
        if (!intent) break;
        const ctrls = project.controllersAt(f);
        const mask = intent.mask & TAS_ACTION_MASK;
        const nextIn = (m.inputs[f] ?? [0, 0]).slice(0, 2);
        nextIn[seat] = ctrls[seat] !== 'manual'
          ? (ctrls[seat] === model ? 0 : (mask | TAS_OVERRIDE_BIT))
          : mask;
        if (f === m.inputs.length) project.step(nextIn);
        else project.edit(f, nextIn);
        applied.push({ frame: f, action: formatActionMask(mask, { ascii: true }) });
      }
      const after = await simulateMapToEnd(project, mapIndex);
      const saved = !flags['dry-run'];
      if (saved) saveProjectEnvelope(projectFile, envelope, project.exportProject(), { isRawExport, actionCache: project.exportActionCache() });
      printOutput({ mapIndex, seat, model, dryRun: !saved, appliedCount: applied.length, before, after }, (d) => [
        `${d.dryRun ? '[DRY-RUN] ' : '[SAVED] '}Adopted ${d.model} on seat ${d.seat} for ${d.appliedCount} frame(s) [${from}..${from + Math.max(0, d.appliedCount - 1)}]:`,
        `  Before: len=${d.before.length} redKO=${d.before.markers.redDeath ?? '-'} blkKO=${d.before.markers.blackDeath ?? '-'} score=${d.before.scores[0]}-${d.before.scores[1]}`,
        `  After:  len=${d.after.length} redKO=${d.after.markers.redDeath ?? '-'} blkKO=${d.after.markers.blackDeath ?? '-'} score=${d.after.scores[0]}-${d.after.scores[1]}`,
      ].join('\n'), asJson);
      return;
    }

    if (cmd === 'search') {
      const seat = parseSeat(flags.seat, 0, project.roles);
      const fromFrame = Number(flags.from ?? flags.frame ?? 0);
      const horizon = Math.max(5, Math.min(120, Number(flags.horizon ?? 35)));
      const goal = String(flags.goal ?? 'win');
      const topK = Math.max(1, Math.min(15, Number(flags.top ?? 5)));
      const results = await searchManeuvers(project, adapter, {
        seat, fromFrame, horizon, goal, includeFire: flags['no-fire'] !== true, topK,
      });
      let appliedSummary = null;
      if (flags.apply && results.length) {
        const ops = parseOpsSpec(results[0].ops, seat, project.roles);
        const m = project.maps[mapIndex];
        for (const op of ops) {
          for (let f = op.from; f <= op.to; f++) {
            const ctrls = project.controllersAt(f);
            const nextIn = (m.inputs[f] ?? [0, 0]).slice(0, 2);
            nextIn[seat] = ctrls[seat] !== 'manual' ? (op.mask | TAS_OVERRIDE_BIT) : op.mask;
            if (f >= m.inputs.length && !project.roundEnded) {
              await project.seekAsync(m.inputs.length);
              project.step(nextIn);
            } else if (f < m.inputs.length) {
              project.edit(f, nextIn);
            }
          }
        }
        appliedSummary = await simulateMapToEnd(project, mapIndex);
        saveProjectEnvelope(projectFile, envelope, project.exportProject(), { isRawExport, actionCache: project.exportActionCache() });
      }
      printOutput({ mapIndex, seat, fromFrame, horizon, goal, candidates: results, applied: appliedSummary }, (d) => {
        const lines = [`Search Map ${d.mapIndex} from F${d.fromFrame} (horizon=${d.horizon}, goal=${d.goal}, seat=${d.seat}):`];
        d.candidates.forEach((c, idx) => {
          lines.push(`  #${idx + 1} score=${c.score} alive=${c.alive} selfKO=${c.selfDeadAt ?? '-'} oppKO=${c.oppDeadAt ?? '-'} minBullet=${c.minBulletDist ?? '-'}`);
          lines.push(`     ops: "${c.ops}"`);
        });
        if (d.applied) {
          lines.push(`[SAVED #1] After: len=${d.applied.length} redKO=${d.applied.markers.redDeath ?? '-'} blkKO=${d.applied.markers.blackDeath ?? '-'} score=${d.applied.scores[0]}-${d.applied.scores[1]}`);
        }
        return lines.join('\n');
      }, asJson);
      return;
    }

    if (cmd === 'render') {
      const outPath = path.resolve(String(flags.out ?? `tas-map${mapIndex}-f${flags.frame ?? 0}.png`));
      const trailLen = Math.max(0, Number(flags.trail ?? 12));
      const showGrid = flags['no-grid'] !== true;
      let frameList = [];
      if (flags.frames) {
        frameList = String(flags.frames).split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n >= 0);
      } else if (flags.from != null && flags.to != null) {
        const step = Math.max(1, Number(flags.step ?? 10));
        for (let f = Number(flags.from); f <= Number(flags.to); f += step) frameList.push(f);
      } else {
        frameList = [Number(flags.frame ?? project.frame)];
      }
      if (!frameList.length) throw new Error('render requires --frame F or --frames A,B,C or --from A --to B');

      const panels = [];
      for (const f of frameList) {
        const trails = trailLen > 0 ? [[], []] : null;
        let prevBuf = null;
        const startF = Math.max(0, f - trailLen);
        for (let k = startF; k <= f; k++) {
          await project.seekAsync(k);
          const buf = Float32Array.from(adapter.readRender());
          if (trails) {
            const st = analyzeRenderBuffer(buf);
            if (st.tanks[0]?.alive) trails[0].push([st.tanks[0].x, st.tanks[0].y]);
            if (st.tanks[1]?.alive) trails[1].push([st.tanks[1].x, st.tanks[1].y]);
          }
          if (k === f - 1) prevBuf = buf;
          if (k === f) {
            const state = analyzeRenderBuffer(buf, prevBuf, adapter.ammo?.(), project.roles);
            panels.push({ frame: f, state, trails });
          }
        }
      }

      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      if (outPath.toLowerCase().endsWith('.svg')) {
        const svg = renderFrameSvg(panels[0].state, { frame: panels[0].frame, trails: panels[0].trails, showGrid });
        fs.writeFileSync(outPath, svg, 'utf8');
      } else {
        const png = renderFramesPng(panels, { showGrid });
        fs.writeFileSync(outPath, png);
      }
      const res = { out: outPath, format: outPath.toLowerCase().endsWith('.svg') ? 'svg' : 'png', mapIndex, frames: frameList, bytes: fs.statSync(outPath).size };
      printOutput(res, r => `Rendered ${r.frames.length} frame(s) [${r.frames.join(', ')}] -> ${r.out} (${r.bytes} bytes)`, asJson);
      return;
    }

    if (cmd === 'trim') {
      const to = Number(flags.to);
      if (!Number.isInteger(to) || to < 0) throw new Error('trim requires --to <frame>');
      const before = await simulateMapToEnd(project, mapIndex);
      await project.seekAsync(Math.min(to, project.maps[mapIndex].inputs.length));
      project.maps[mapIndex].inputs.length = Math.min(to, project.maps[mapIndex].inputs.length);
      project.maps[mapIndex].actions.length = Math.min(to, project.maps[mapIndex].actions.length);
      const after = await simulateMapToEnd(project, mapIndex);
      if (!flags['dry-run']) saveProjectEnvelope(projectFile, envelope, project.exportProject(), { isRawExport, actionCache: project.exportActionCache() });
      printOutput({ mapIndex, before, after }, d => `Trimmed Map ${d.mapIndex}: ${d.before.length} -> ${d.after.length} frames`, asJson);
      return;
    }

    throw new Error(`Unknown command "${cmd}". Run "node tools/tas-cli.mjs --help" for usage.`);
  } finally {
    handle.dispose();
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
