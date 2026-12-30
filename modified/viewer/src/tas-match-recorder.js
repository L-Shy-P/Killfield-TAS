/** Watch/Play match recorder.
 *
 * Captures one continuous engine session from frame zero, so the result can be
 * replayed bit-exactly by the TAS project player:
 *   - AI seats store the button mask the engine actually applied that frame as
 *     an explicit override (bit 5). Laika, Killfield and every JS policy are
 *     therefore reproduced even when their internal state or play-mode delays
 *     would otherwise differ.
 *   - The human seat stores the same time-weighted strengths the live tick used,
 *     plus trigger edges, in the replay-details slot consumed by
 *     applyRankedHuman(). A project that needs those details is written as
 *     RECORDED_PROJECT_VERSION.
 *   - A joystick instant-turn snap is stored as a fourth element; only seat 1
 *     (the human in Play) can carry one.
 *
 * Frames are grouped into one map per engine round, exactly like TasProject:
 * the frame that reports NewRound is the last frame of the previous map.
 */
import { TAS_FORMAT, TAS_FPS, TAS_MAX_FRAMES, TAS_OVERRIDE_BIT, seatRolesValue } from './tas.js?v=tas-release-20261229f';
import { RECORDED_PROJECT_VERSION, TAS_PROJECT_VERSION } from './tas-project.js?v=tas-release-20261229g';
import { rankedAction } from './tas-ranked-replay.js?v=tas-release-20261227a';
import { attachCompatEnvelope, sanitizeEmbeddedCustomMap } from './tas-compat.js?v=tas-release-20261229f';

export const NO_ACTION = 255;
export const MATCH_REPLAY_OPPONENTS = Object.freeze(['hybrid', 'laika', 'killfield']);

const clone = (value) => JSON.parse(JSON.stringify(value));

function emptyMap(index, customMap = null) {
  const checked = customMap ? sanitizeEmbeddedCustomMap(customMap) : null;
  return {
    id: `map-${index + 1}`, inputs: [], frame: 0,
    ...(checked?.ok ? { customMap: checked.map } : {}),
    completed: false, endFrame: null, paddingFrames: 0,
  };
}

export class MatchRecorder {
  constructor({ identity, config, meta, initialCustomMap = null }) {
    this.identity = clone(identity);
    this.config = { seed: config.seed, controllers: [...config.controllers] };
    // Presentation only: which role (red / black) each seat wore on screen.
    // The engine derives spawn cells from the seat index, so the tape itself
    // must stay in seat order for the replay to be bit-exact.
    const roles = seatRolesValue(config.roles);
    if (roles) this.config.roles = roles;
    this.meta = { ...meta };
    this.maps = [emptyMap(0, initialCustomMap)];
    this.pendingEdges = [];
    this.winners = [];
    this.usesStrengths = false;
    this.hasSnap = false;
    this.finished = false;
    this.limitReached = false;
    this.startedAt = Date.now();
    this.pausedAt = null;
    this.pausedMs = 0;
  }

  get active() { return !this.finished; }
  get frameCount() { return this.maps.reduce((total, map) => total + map.inputs.length, 0); }
  get mapCount() { return this.maps.length; }
  get humanSeat() { return this.config.controllers[1] === 'manual' ? 1 : null; }

  /** Queue one accepted trigger edge for the next recorded frame. */
  recordFireEdge() {
    if (!this.finished) this.pendingEdges.push(1);
  }

  /** Pausing the game pauses the tape clock; no frame is appended, so the
   *  resumed recording continues at the exact next engine frame. */
  pause() {
    if (this.pausedAt === null && !this.finished) this.pausedAt = Date.now();
  }

  resume() {
    if (this.pausedAt !== null) {
      this.pausedMs += Date.now() - this.pausedAt;
      this.pausedAt = null;
    }
  }

  elapsed(now = Date.now()) {
    const currentPause = this.pausedAt === null ? 0 : now - this.pausedAt;
    return Math.max(0, now - this.startedAt - this.pausedMs - currentPause);
  }

  /** Append the frame that just stepped.
   *  `aiMasks` is the packed kf_tas_actions() result for both seats. */
  append({ aiMasks, human, flags = 0, winner = null, nextCustomMap = null }) {
    if (this.finished) return;
    if (this.frameCount >= TAS_MAX_FRAMES) { this.limitReached = true; return; }
    const seat = this.humanSeat;
    const inputs = [0, 0];
    for (let index = 0; index < 2; index++) {
      if (index === seat) continue;
      const mask = aiMasks[index];
      // 255 means the engine did not act; replay's own generator handles it.
      if (mask !== NO_ACTION) inputs[index] = TAS_OVERRIDE_BIT | (mask & 31);
    }

    const edges = this.pendingEdges;
    this.pendingEdges = [];
    if (seat !== null) {
      const movement = human?.movement ?? { forward: 0, backup: 0, turnLeft: 0, turnRight: 0 };
      const fire = human?.fire ? 1 : 0;
      const axes = [movement.forward, movement.backup, movement.turnLeft, movement.turnRight]
        .map((value) => (Number.isFinite(value) && value > 0 ? Math.min(1, value) : 0));
      inputs[seat] = (axes[0] > 0 ? 1 : 0) | (axes[1] > 0 ? 2 : 0)
        | (axes[2] > 0 ? 4 : 0) | (axes[3] > 0 ? 8 : 0) | (fire ? 16 : 0);
      const snap = human?.snap;
      const hasSnap = snap !== null && snap !== undefined;
      if (!human?.discrete || edges.length || hasSnap) {
        // Always keep the analog control record for continuous real-time play:
        // replay must use the continuous input path, not the discrete ten-degree
        // lattice an ordinary TAS pad frame uses. Discrete frame-by-frame Play
        // matches use the exact TAS discrete path so they omit inputs[2].
        inputs[2] = [...axes, ...edges];
        this.usesStrengths = true;
      }
      if (hasSnap) {
        inputs[3] = snap;
        this.hasSnap = true;
      }
    } else {
      edges.length = 0;
    }

    const map = this.maps[this.maps.length - 1];
    map.inputs.push(inputs);
    if (flags & 64) this.winners.push(winner);
    if (flags & 1) {
      map.completed = true;
      map.endFrame = map.inputs.length;
      this.maps.push(emptyMap(this.maps.length, nextCustomMap));
    }
  }

  /** Build a portable TAS project object without ending the live recording. */
  snapshot() {
    const maps = this.maps.map((map) => ({
      ...map,
      inputs: map.inputs.map((input) => [...input]),
      ...(map.customMap ? { customMap: clone(map.customMap) } : {}),
      frame: 0,
    }));
    while (maps.length > 1 && !maps[maps.length - 1].inputs.length) maps.pop();
    if (!maps.length || !maps.some((map) => map.inputs.length)) return null;
    return attachCompatEnvelope({
      format: TAS_FORMAT,
      version: this.usesStrengths ? RECORDED_PROJECT_VERSION : TAS_PROJECT_VERSION,
      fps: TAS_FPS,
      identity: clone(this.identity),
      config: clone(this.config),
      activeMapIndex: 0,
      maps,
      slots: [],
    });
  }

  finish() {
    this.finished = true;
    return this.snapshot();
  }

  get replayEligible() {
    const opponent = this.meta.opponent;
    return this.meta.mode === 'play'
      && this.humanSeat === 1
      && this.config.controllers[0] === opponent
      && MATCH_REPLAY_OPPONENTS.includes(opponent)
      && !this.hasSnap;
  }
}

/** Flatten a recorded project into the original board's session format.
 *  Only Play recordings against the three upstream opponents can be exported:
 *  the upstream format has exactly one human seat and no neutral/generator
 *  seats. */
export function recordedReplayFrames(project, meta) {
  if (meta?.mode !== 'play' || !MATCH_REPLAY_OPPONENTS.includes(meta.opponent)
      || project.config.controllers[0] !== meta.opponent || project.config.controllers[1] !== 'manual') {
    throw new Error('This recording cannot be represented as an original replay / 该录制无法保存为原版录像');
  }
  const frames = [];
  const events = [];
  for (const map of project.maps) {
    for (const input of map.inputs) {
      if (input.length > 3) {
        throw new Error('Instant-turn recordings cannot be exported / 含瞬间转向的录制无法导出为原版录像');
      }
      const seat0 = input[0];
      const seat1 = input[1];
      const details = input[2];
      const axes = details
        ? details.slice(0, 4)
        : [seat1 & 1 ? 1 : 0, seat1 & 2 ? 1 : 0, seat1 & 4 ? 1 : 0, seat1 & 8 ? 1 : 0];
      const fire = seat1 & 16 ? 1 : 0;
      if (details) {
        for (let edge = 4; edge < details.length; edge++) {
          if (details[edge]) events.push({ frame: frames.length, kind: 0, value: 1 });
        }
      }
      let action = NO_ACTION;
      if (meta.opponent === 'hybrid') {
        const code = seat0 & TAS_OVERRIDE_BIT ? rankedAction(seat0 & 31) : null;
        // Frozen frames have no recorded action. Any neutral discrete action is
        // legal there and cannot affect a frozen world.
        action = code ?? 8;
      }
      frames.push({
        forward: axes[0], backup: axes[1], turnLeft: axes[2], turnRight: axes[3],
        fire, action,
      });
    }
  }
  return { frames, events };
}
