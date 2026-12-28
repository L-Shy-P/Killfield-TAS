import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  formatActionMask,
  parseActionSpec,
  parseOpsSpec,
} from '../../../tools/tas-engine.mjs';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../../../tools/tas-cli.mjs', import.meta.url));

async function runCli(args) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
    timeout: 45_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout, stderr };
}

test('Action DSL & Ops parser handle aliases, glyphs, ranges, seat prefixes, and ai release', () => {
  assert.deepEqual(parseActionSpec('up+right+fire'), { mask: 25, releaseAi: false });
  assert.deepEqual(parseActionSpec('↑→•'), { mask: 25, releaseAi: false });
  assert.deepEqual(parseActionSpec('none'), { mask: 0, releaseAi: false });
  assert.deepEqual(parseActionSpec('ai'), { mask: 0, releaseAi: true });
  assert.equal(formatActionMask(25, { ascii: true }), 'up+right+fire');
  assert.equal(formatActionMask(25), '↑→•');

  const ops = parseOpsSpec('0-5:up+right, 6:fire; black@3-4:ai', 0);
  assert.deepEqual(ops, [
    { from: 0, to: 5, seat: 0, mask: 9, releaseAi: false },
    { from: 6, to: 6, seat: 0, mask: 16, releaseAi: false },
    { from: 3, to: 4, seat: 1, mask: 0, releaseAi: true },
  ]);
});

test('Killfield TAS CLI creates, inspects, edits, evaluates, searches, renders PNG/SVG, and saves bit-exactly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-tas-cli-'));
  const projPath = path.join(tmpDir, 'agent-test.json');
  const pngPath = path.join(tmpDir, 'filmstrip.png');
  const svgPath = path.join(tmpDir, 'frame10.svg');
  try {
    // 1. Create a fresh manual vs hybrid TAS project (seed 582693031: separated spawns)
    const created = JSON.parse((await runCli([
      'create', '--title', 'Agent Unit Test', '--seed', '582693031', '--red', 'manual', '--black', 'hybrid',
      '--out', projPath, '--json',
    ])).stdout);
    assert.equal(created.seed, 582693031);
    assert.ok(fs.existsSync(projPath));
    const original = fs.readFileSync(projPath);
    const createdDoc = JSON.parse(original.toString('utf8'));
    assert.equal(createdDoc.source, 'tas');
    assert.equal(typeof createdDoc.revision, 'string');
    assert.ok(createdDoc.revision.length > 0);
    assert.equal(createdDoc.project.tas, true);
    assert.deepEqual(createdDoc.project.config.mapSeeds, []);
    await assert.rejects(runCli(['clone', projPath, '--title', 'Existing', '--out', projPath]), /EEXIST/);
    assert.deepEqual(fs.readFileSync(projPath), original);
    const clonePath = path.join(tmpDir, 'clone.json');
    const clone = JSON.parse((await runCli(['clone', projPath, '--out', clonePath, '--json'])).stdout);
    assert.notEqual(clone.id, created.id);
    assert.deepEqual(JSON.parse(fs.readFileSync(clonePath, 'utf8')).project, JSON.parse(original).project);

    // 2. Dry-run edit must NOT write to disk
    const dry = JSON.parse((await runCli([
      'edit', projPath, '--map', '0', '--seat', '0',
      '--ops', '0-14:up+right, 15:up+fire, 16-25:down+left', '--dry-run', '--json',
    ])).stdout);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.before.length, 0);
    assert.equal(dry.after.length, 26);
    assert.equal(JSON.parse(fs.readFileSync(projPath, 'utf8')).frameCount, 0, 'dry-run leaves file untouched');

    // 3. Real edit saves atomically and updates frameCount
    const edited = JSON.parse((await runCli([
      'edit', projPath, '--map', '0', '--seat', '0',
      '--ops', '0-14:up+right, 15:up+fire, 16-25:down+left', '--json',
    ])).stdout);
    assert.equal(edited.dryRun, false);
    assert.equal(edited.after.length, 26);
    assert.equal(JSON.parse(fs.readFileSync(projPath, 'utf8')).frameCount, 26);

    // 4. Inspect & State (with ASCII maze & Hybrid AI eval)
    const inspected = JSON.parse((await runCli(['inspect', projPath, '--json'])).stdout);
    assert.equal(inspected.maps.length, 1);
    assert.equal(inspected.maps[0].length, 26);

    const state = JSON.parse((await runCli([
      'state', projPath, '--map', '0', '--frame', '10', '--ascii', '--eval', 'hybrid', '--json',
    ])).stdout);
    assert.equal(state.frame, 10);
    assert.ok(state.tanks[0]?.alive && state.tanks[1]?.alive);
    assert.ok(typeof state.ascii === 'string' && state.ascii.includes('R'));
    assert.ok(state.eval && Number.isFinite(state.eval.evaluation.score));

    // 5. Eval single frame (9-move breakdown) & range scan
    const evSingle = JSON.parse((await runCli([
      'eval', projPath, '--map', '0', '--frame', '10', '--model', 'hybrid', '--json',
    ])).stdout);
    assert.equal(evSingle.frames.length, 1);
    assert.equal(evSingle.frames[0].moveBreakdown.length, 9);

    // 6. Deterministic WASM local maneuver search
    const searched = JSON.parse((await runCli([
      'search', projPath, '--map', '0', '--from', '10', '--horizon', '15', '--goal', 'survive', '--top', '3', '--json',
    ])).stdout);
    assert.equal(searched.candidates.length, 3);
    assert.ok(searched.candidates[0].ops.length > 0);

    // 7. Adopt-AI continuous rollout (dry-run)
    const adopted = JSON.parse((await runCli([
      'adopt-ai', projPath, '--map', '0', '--seat', '0', '--from', '20', '--to', '28', '--model', 'hybrid', '--dry-run', '--json',
    ])).stdout);
    assert.equal(adopted.appliedCount, 9);
    assert.equal(adopted.after.length, 29);

    // 8. Render PNG contact sheet & vector SVG
    const pngRes = JSON.parse((await runCli([
      'render', projPath, '--map', '0', '--frames', '0,10,16,25', '--trail', '8', '--out', pngPath, '--json',
    ])).stdout);
    assert.equal(pngRes.format, 'png');
    const pngBytes = fs.readFileSync(pngPath);
    assert.deepEqual([...pngBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'valid PNG header');

    const svgRes = JSON.parse((await runCli([
      'render', projPath, '--map', '0', '--frame', '10', '--out', svgPath, '--json',
    ])).stdout);
    assert.equal(svgRes.format, 'svg');
    assert.ok(fs.readFileSync(svgPath, 'utf8').includes('<svg'));

    // 9. Trim map cleanly
    const trimmed = JSON.parse((await runCli([
      'trim', projPath, '--map', '0', '--to', '12', '--json',
    ])).stdout);
    assert.equal(trimmed.after.length, 12);

    // 10. next-map advances cleanly once a round finishes and settles (verify via self/opp KO or Laika match)
    const multiPath = path.join(tmpDir, 'multi-map.json');
    await runCli([
      'create', '--title', 'NextMap Test', '--seed', '582693031', '--red', 'laika', '--black', 'hybrid',
      '--out', multiPath, '--json',
    ]);
    await runCli(['edit', multiPath, '--map', '0', '--ops', '0:ai', '--extend', '400', '--until-settle', '--json']);
    const insp0 = JSON.parse((await runCli(['inspect', multiPath, '--json'])).stdout);
    if (insp0.maps[0].roundEnded) {
      const next = JSON.parse((await runCli(['next-map', multiPath, '--json'])).stdout);
      assert.equal(next.mapIndex, 1);
      assert.ok(Number.isInteger(next.seed) && next.seed >= 0);
      const afterDoc = JSON.parse(fs.readFileSync(multiPath, 'utf8'));
      assert.equal(afterDoc.project.maps.length, 2);
      assert.ok(afterDoc.actionCache, 'actionCache should be saved');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
