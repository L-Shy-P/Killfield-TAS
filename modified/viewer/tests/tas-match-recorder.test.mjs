import assert from 'node:assert/strict';
import test from 'node:test';
import { MatchRecorder, recordedReplayFrames } from '../src/tas-match-recorder.js';
import { readRankedReplay, makeRankedReplay } from '../src/tas-ranked-replay.js';
import { inputValue, TAS_OVERRIDE_BIT } from '../src/tas.js';
import { RECORDED_PROJECT_VERSION, TAS_PROJECT_VERSION } from '../src/tas-project.js';

const identity = { engine: 'e', hybrid: 'h' };

function watchRecorder() {
  return new MatchRecorder({
    identity,
    config: { seed: 1, controllers: ['hybrid', 'laika'] },
    meta: { mode: 'watch', controllers: ['hybrid', 'laika'] },
  });
}

function playRecorder(opponent = 'hybrid', roles = undefined) {
  return new MatchRecorder({
    identity,
    config: { seed: 1, controllers: [opponent, 'manual'], ...(roles && { roles }) },
    meta: { mode: 'play', controllers: [opponent, 'manual'], opponent, openingDelaySeconds: 0, delayFrames: 0 },
  });
}

test('the tape clock stops while the game is paused', () => {
  const recorder = watchRecorder();
  const now = Date.now();
  recorder.startedAt = now - 10000;
  recorder.pausedMs = 2000;
  assert.equal(recorder.elapsed(now), 8000);
  recorder.pausedAt = now - 1000;
  assert.equal(recorder.elapsed(now), 7000);
  recorder.resume();
  assert.equal(recorder.pausedAt, null);
  assert.ok(recorder.pausedMs >= 3000 && recorder.pausedMs < 3100);
  recorder.pause();
  const pausedAt = recorder.pausedAt;
  recorder.pause();
  assert.equal(recorder.pausedAt, pausedAt);
  recorder.resume();
});

test('AI seats store the applied mask as an override and 255 stays a generator frame', () => {
  const recorder = watchRecorder();
  recorder.append({ aiMasks: [3, 255], human: null, flags: 0 });
  const input = recorder.finish().maps[0].inputs[0];
  assert.deepEqual(input, [TAS_OVERRIDE_BIT | 3, 0]);
});

test('a round boundary closes the map and the transition frame stays on the old one', () => {
  const recorder = watchRecorder();
  recorder.append({ aiMasks: [1, 1], human: null, flags: 0 });
  recorder.append({ aiMasks: [2, 2], human: null, flags: 1 });
  recorder.append({ aiMasks: [4, 4], human: null, flags: 64, winner: 1 });
  const project = recorder.finish();
  assert.equal(project.maps.length, 2);
  assert.equal(project.maps[0].completed, true);
  assert.equal(project.maps[0].endFrame, 2);
  assert.equal(project.maps[1].inputs.length, 1);
  assert.deepEqual(recorder.winners, [1]);
});

test('the human seat always keeps its continuous control record', () => {
  const binary = playRecorder();
  binary.append({
    aiMasks: [0, 255], flags: 0,
    human: { movement: { forward: 1, backup: 0, turnLeft: 0, turnRight: 0 }, fire: false, snap: null },
  });
  const binaryProject = binary.finish();
  assert.equal(binaryProject.version, RECORDED_PROJECT_VERSION);
  assert.deepEqual(binaryProject.maps[0].inputs[0], [TAS_OVERRIDE_BIT, 1, [1, 0, 0, 0]]);

  const watch = watchRecorder();
  watch.append({ aiMasks: [TAS_OVERRIDE_BIT, 0], human: null, flags: 0 });
  assert.equal(watch.finish().version, TAS_PROJECT_VERSION);

  const analog = playRecorder();
  analog.recordFireEdge();
  analog.append({
    aiMasks: [255, 255], flags: 64, winner: 1,
    human: { movement: { forward: 0.5, backup: 0, turnLeft: 0, turnRight: 0 }, fire: true, snap: null },
  });
  const analogProject = analog.finish();
  assert.equal(analogProject.version, RECORDED_PROJECT_VERSION);
  assert.deepEqual(analogProject.maps[0].inputs[0], [0, 17, [0.5, 0, 0, 0, 1]]);
});

test('an instant-turn snap is written as a fourth element even when the axes are binary', () => {
  const recorder = playRecorder();
  recorder.append({
    aiMasks: [255, 255], flags: 0,
    human: { movement: { forward: 1, backup: 0, turnLeft: 0, turnRight: 0 }, fire: false, snap: 90 },
  });
  const input = recorder.finish().maps[0].inputs[0];
  assert.deepEqual(input[2], [1, 0, 0, 0]);
  assert.equal(input[3], 90);
  assert.equal(recorder.hasSnap, true);
});

test('strength inputs validate only when the project format allows them', () => {
  assert.throws(() => inputValue([0, 17, [0.5, 0, 0, 0, 1]], 63));
  assert.deepEqual(inputValue([0, 17, [1, 0, 0, 0], 90], 63, false, true), [0, 17, [1, 0, 0, 0], 90]);
});

test('a recorded match carries the on-screen red/black pairing without touching the tape', () => {
  // Play draws the human (seat 1) red and the opponent (seat 0) black.
  const recorder = playRecorder('hybrid', ['black', 'red']);
  recorder.append({
    aiMasks: [TAS_OVERRIDE_BIT | 3, 255], flags: 0,
    human: { movement: { forward: 1, backup: 0, turnLeft: 0, turnRight: 0 }, fire: false, snap: null },
  });
  const project = recorder.finish();
  // Seat order and every mask are untouched: the engine derives spawn cells
  // from the seat index, so swapping seats could not replay the same match.
  assert.deepEqual(project.config.roles, ['black', 'red']);
  assert.deepEqual(project.config.controllers, ['hybrid', 'manual']);
  assert.deepEqual(project.maps[0].inputs[0], [TAS_OVERRIDE_BIT | 3, 1, [1, 0, 0, 0]]);
  // The pairing is still an original replay: the human seat never moves.
  assert.equal(recordedReplayFrames(project, recorder.meta).frames.length, 1);
});

test('a default pairing is omitted and an invalid one is rejected', () => {
  const plain = playRecorder('hybrid');
  plain.append({ aiMasks: [0, 255], human: null, flags: 0 });
  assert.equal(Object.hasOwn(plain.finish().config, 'roles'), false);

  // MatchRecorder passes the pairing through verbatim; configValue() is what
  // normalizes it, so a recorded default pairing must survive as such.
  const explicit = playRecorder('hybrid', ['red', 'black']);
  explicit.append({ aiMasks: [0, 255], human: null, flags: 0 });
  assert.deepEqual(explicit.finish().config.roles, ['red', 'black']);

  for (const roles of [['red', 'red'], ['black', 'black'], ['red'], ['red', 'blue'], 'red']) {
    assert.throws(() => playRecorder('hybrid', roles), /阵营显示映射无效/);
  }
});

test('only Play recordings against the three original opponents become original replay frames', () => {
  const recorder = playRecorder('hybrid');
  recorder.append({
    aiMasks: [TAS_OVERRIDE_BIT | 16, 255], flags: 0,
    human: { movement: { forward: 1, backup: 0, turnLeft: 0, turnRight: 0 }, fire: true, snap: null },
  });
  const project = recorder.finish();
  const { frames, events } = recordedReplayFrames(project, recorder.meta);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].forward, 1);
  assert.equal(frames[0].fire, 1);
  assert.equal(frames[0].action, 9); // fire only, throttle and turn neutral
  assert.deepEqual(events, []);

  const laika = playRecorder('laika');
  laika.append({ aiMasks: [TAS_OVERRIDE_BIT | 1, 0], human: { movement: { forward: 0, backup: 0, turnLeft: 0, turnRight: 0 }, fire: false, snap: null }, flags: 0 });
  assert.equal(recordedReplayFrames(laika.finish(), laika.meta).frames[0].action, 255);
  assert.throws(() => recordedReplayFrames(laika.finish(), { ...laika.meta, opponent: 'neon' }));
});

for (const opponent of ['hybrid', 'laika']) {
  test(`${opponent} recording exports a replay the original reader accepts`, async () => {
    const recorder = playRecorder(opponent);
    recorder.recordFireEdge();
    recorder.append({
      aiMasks: [TAS_OVERRIDE_BIT | 6, 255], flags: 0,
      human: { movement: { forward: 0.5, backup: 0, turnLeft: 1, turnRight: 0 }, fire: true, snap: null },
    });
    recorder.append({
      aiMasks: [255, 255], flags: 64, winner: 1,
      human: { movement: { forward: 1, backup: 0, turnLeft: 0, turnRight: 0 }, fire: false, snap: null },
    });
    const project = recorder.finish();
    const { frames, events } = recordedReplayFrames(project, recorder.meta);
    const replay = await makeRankedReplay({
      seed: 20261126,
      ranked: { opponent, openingDelaySeconds: 0, delayFrames: 0, name: 'recorded' },
    }, frames, events, recorder.winners, 'recorded');
    const decoded = await readRankedReplay(replay);
    assert.equal(decoded.frames.length, frames.length);
    assert.equal(decoded.events.length, 1);
    assert.equal(decoded.settings.opponent, opponent);
    assert.equal(decoded.frames[0].forward, 0.5);
    assert.equal(decoded.frames[0].fire, 1);
    if (opponent === 'hybrid') assert.notEqual(decoded.frames[0].action, 255);
    else assert.equal(decoded.frames[0].action, 255);
  });
}
