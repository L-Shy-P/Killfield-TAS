import { EVENT_FIRE, HUMAN_SEAT, LIMITS, NO_ACTION, packSession, unpackSession } from './ranked-replay-codec.js';

export const RANKED_REPLAY_STAMPS = Object.freeze({ engine: '7aea2a29bef93c63', policy: '96d48cdfcd9a86e6' });
export const RANKED_REPLAY_MAX_FRAMES = LIMITS.maxFrames;
const RANKED_OPPONENTS = new Set(['hybrid', 'laika', 'killfield']);
const OVERRIDE = 32;
const FIRE = 16;
const NEUTRAL_ACTION = 8;
const AXES = ['forward', 'backup', 'turnLeft', 'turnRight'];
const axisBit = index => (1 << index);

export function isRankedReplay(value) {
  return value?.v === 1 && typeof value.track === 'string';
}

export function rankedReplaySettings(value) {
  if (!value || !RANKED_OPPONENTS.has(value.opponent) ||
      !Number.isInteger(value.delayFrames) || value.delayFrames < 0 || value.delayFrames > 3 ||
      !Number.isFinite(value.openingDelaySeconds) || value.openingDelaySeconds < 0 || value.openingDelaySeconds > 3 ||
      (value.name !== undefined && typeof value.name !== 'string')) {
    throw new Error('录像对手或延迟设置无效 / Invalid replay opponent or delay');
  }
  return {
    opponent: value.opponent,
    delayFrames: value.delayFrames,
    openingDelaySeconds: value.openingDelaySeconds,
    name: value.name?.slice(0, LIMITS.maxNameLength) || 'Player',
    ...(value.tasEdited === true ? { tasEdited: true } : {}),
  };
}

export async function readRankedReplay(record) {
  if (!isRankedReplay(record) || !Number.isInteger(record.seed) || record.seed < 0 || record.seed > 0xffffffff) {
    throw new Error('无效的 Killfield 录像 / Invalid Killfield replay');
  }
  if (record.engine !== RANKED_REPLAY_STAMPS.engine || record.policy !== RANKED_REPLAY_STAMPS.policy) {
    throw new Error('此录像需要对应版本的原版引擎 / This replay requires a different original game build');
  }
  const settings = rankedReplaySettings(record);
  const { frames, events } = await unpackSession(record.track);
  if (!frames.length || frames.length !== record.frames) {
    throw new Error('录像帧数为空或与文件头不一致 / Empty replay or mismatched frame count');
  }
  if (!frames.every(({ action }) => (action !== NO_ACTION) === (settings.opponent === 'hybrid'))) {
    throw new Error('原版录像的 AI 动作不匹配 / Replay opponent actions do not match its controller');
  }
  return { settings, frames, events };
}

function actionMask(action) {
  const throttle = Math.floor(action / 6), turn = (action % 6) >> 1;
  return (throttle === 2 ? 1 : throttle === 0 ? 2 : 0)
    | (turn === 0 ? 4 : turn === 2 ? 8 : 0) | (action & 1 ? FIRE : 0);
}

export function rankedAction(mask) {
  const throttle = mask & 3, turn = (mask >> 2) & 3;
  if (throttle === 3 || turn === 3) return null;
  return (throttle === 1 ? 2 : throttle === 2 ? 0 : 1) * 6
    + (turn === 1 ? 0 : turn === 2 ? 2 : 1) * 2 + Number(!!(mask & FIRE));
}

function replayDetails(axes, edges) {
  return edges.length || axes.some(value => value !== 0 && value !== 1)
    ? Object.freeze([...axes, ...edges]) : undefined;
}

export function toTasReplayInput(frame, edges) {
  const axes = AXES.map(key => frame[key]);
  const mask = axes.reduce((bits, value, index) => value > 0 ? bits | axisBit(index) : bits, frame.fire ? FIRE : 0);
  const opponent = frame.action === NO_ACTION ? 0 : OVERRIDE | actionMask(frame.action);
  const details = replayDetails(axes, edges);
  return details ? [opponent, mask, details] : [opponent, mask];
}

export function validateReplayDetails(details, mask) {
  if (!Array.isArray(details) || details.length < AXES.length || details.length > AXES.length + LIMITS.maxEvents ||
      !Array.from(details).every((value, index) => index < AXES.length
        ? Number.isFinite(value) && value >= 0 && value <= 1 && (value > 0) === !!(mask & axisBit(index))
        : value === 0 || value === 1)) {
    throw new Error('无效的录像帧力度或开火事件 / Invalid replay strengths or trigger events');
  }
  return Object.freeze(details.slice());
}

export function mergeReplayDetails(previous, masks) {
  if (!previous?.[2]) return masks;
  const changed = previous[1] ^ masks[1];
  if (!(changed & 31)) return [...masks, previous[2]];
  const axes = AXES.map((_, index) => changed & axisBit(index)
    ? Number(!!(masks[1] & axisBit(index))) : previous[2][index]);
  const edges = changed & FIRE ? [] : previous[2].slice(AXES.length);
  const details = replayDetails(axes, edges);
  return details ? [...masks, details] : masks;
}

export function rankedHumanInput(input) {
  const details = input[2];
  return { axes: details ? details.slice(0, AXES.length) : AXES.map((_, index) => Number(!!(input[1] & axisBit(index)))),
    fire: Number(!!(input[1] & FIRE)), edges: details?.slice(AXES.length) ?? [] };
}

export function applyRankedHuman(engine, game, input, seat = HUMAN_SEAT) {
  const { axes, fire, edges } = rankedHumanInput(input);
  let fired = false;
  for (const edge of edges) if (engine.kf_set_fire_immediate(game, seat, edge)) fired = true;
  engine.kf_set_input(game, seat, ...axes, fire, 1);
  return fired ? 2 : 0;
}

/** Upstream pauses Killfield and Hybrid at each start, but never Laika. */
export class RankedOpponent {
  constructor(settings, engine, game) {
    this.settings = settings;
    this.opening = settings.opponent === 'laika' ? 0 : Math.round(settings.openingDelaySeconds * 25);
    this.pause = this.opening;
    this.queue = [];
    if (settings.opponent === 'killfield') {
      engine.kf_set_mpc_delay(game, 0, settings.delayFrames);
      engine.kf_set_mpc_enabled(game, 0, Number(this.pause === 0));
    }
  }

  capture() { return { settings: this.settings, opening: this.opening, pause: this.pause, queue: this.queue.slice() }; }

  static restore(state) {
    return state ? Object.assign(Object.create(RankedOpponent.prototype), state, { queue: state.queue.slice() }) : null;
  }

  decide(mask, compute) {
    const override = mask & OVERRIDE;
    const recorded = override ? rankedAction(mask) : null;
    if (this.pause > 0) return recorded ?? NEUTRAL_ACTION;
    const delay = this.settings.delayFrames;
    if (!delay) return recorded ?? compute();
    // Keep the live queue current so returning this seat to AI works mid-round.
    this.queue.push(compute());
    const live = this.queue.length > delay ? this.queue.shift() : NEUTRAL_ACTION;
    return recorded ?? live;
  }

  afterStep(engine, game, flags) {
    if (flags & 1) {
      this.pause = this.opening;
      this.queue.length = 0;
      if (this.settings.opponent === 'killfield') engine.kf_set_mpc_enabled(game, 0, Number(this.pause === 0));
    } else if (this.pause > 0 && --this.pause === 0 && this.settings.opponent === 'killfield') {
      engine.kf_set_mpc_enabled(game, 0, 1);
    }
  }
}

export function rankedExportAllowed(config) {
  return !!config.ranked && !config.mapSeeds && config.controllers[0] === config.ranked.opponent && config.controllers[1] === 'manual';
}

/** True only when a project comes from an original ranked replay (e.g. Hybrid site JSON)
 *  and has NOT been modified by any TAS edit (human/AI edits, frame insert/delete,
 *  custom map, seed override, or mid-round controller switch). */
export function isUnmodifiedRankedProject(project) {
  if (project?.tas === true) return false;
  const cfg = project?.config;
  if (!cfg || !rankedExportAllowed(cfg)) return false;
  if (cfg.ranked?.tasEdited === true) return false;
  const maps = project?.maps ?? [];
  if (!maps.length) return false;
  const opponent = cfg.ranked.opponent;
  const RANKED_EDIT = 1 << 6;
  for (const m of maps) {
    if (m?.customMap) return false;
    if (Array.isArray(m?.generators) && m.generators.some(tr => Array.isArray(tr) && tr.length > 0)) return false;
    for (const inp of m?.inputs ?? []) {
      const m0 = inp?.[0] ?? 0;
      const m1 = inp?.[1] ?? 0;
      if ((m0 | m1) & RANKED_EDIT) return false;
      if (m1 & OVERRIDE) return false;
      if (opponent !== 'hybrid' && (m0 & OVERRIDE)) return false;
      if (opponent === 'hybrid' && (m0 & OVERRIDE) && rankedAction(m0) === null) return false;
    }
  }
  return true;
}

export function appendRankedFrame(frames, events, input, opponent, action) {
  if (input[0] & OVERRIDE && (opponent !== 'hybrid' || rankedAction(input[0]) === null)) {
    throw new Error('有 AI 操作无法保存为原版录像 / Some edited AI actions cannot be represented in an original replay');
  }
  const { axes, edges, fire } = rankedHumanInput(input);
  for (const value of edges) events.push({ frame: frames.length, kind: EVENT_FIRE, value });
  frames.push({ ...Object.fromEntries(AXES.map((key, index) => [key, axes[index]])), fire, action: action ?? NO_ACTION });
}

export async function makeRankedReplay(config, frames, events, winners, title) {
  if (!frames.length || frames.length > LIMITS.maxFrames || events.length > LIMITS.maxEvents || winners.length > LIMITS.maxRounds) {
    throw new Error('录像超过原版支持的记录范围 / The project exceeds the original replay limits');
  }
  const { opponent, openingDelaySeconds, delayFrames, name } = config.ranked;
  return {
    v: 1, name: (title?.trim() || name).slice(0, LIMITS.maxNameLength), github: null,
    seed: config.seed, opponent, openingDelaySeconds, delayFrames, ...RANKED_REPLAY_STAMPS,
    claim: winners.filter(seat => seat === 1).length, rounds: winners.length, frames: frames.length,
    track: await packSession({ frames, events }),
  };
}
