import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { HybridPolicy } from '../src/vendor/fable-hybrid.js';
import { FableBrain } from '../src/vendor/fable-brain.js';
import { FableControllers, FABLE_OPTIONS, FABLE_BRAIN_SHA256, FABLE_POLICY_SHA256 } from '../src/fable.js';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = await readFile(new URL('../kf_engine.wasm', import.meta.url));
const module = await WebAssembly.compile(bytes);
const data = await readFile(new URL('../assets/fable_hybrid.bin', import.meta.url));
const policy = new HybridPolicy(JSON.parse(await readFile(new URL('../assets/fable_hybrid.json', import.meta.url))),
  new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
const logits = (e, h, seat) => {
  const p = e.kf_hybrid_observation(h, seat);
  const obs = new Float32Array(e.memory.buffer, p, e.kf_hybrid_observation_len());
  return policy.logits(obs, Array.from(obs.subarray(1028), v => v > 0.5), obs.subarray(1018, 1027));
};

test('Fable uses exact pinned upstream search, tanh-gated evaluator and original model', async () => {
  assert.equal(sha256(await readFile(new URL('../src/vendor/fable-brain.js', import.meta.url))), FABLE_BRAIN_SHA256);
  assert.equal(sha256(await readFile(new URL('../src/vendor/fable-hybrid.js', import.meta.url))), FABLE_POLICY_SHA256);
  assert.equal(sha256(data), '96d48cdfcd9a86e6cdcb841af5f6da173f47aa7e26a7fd167b80292a11bad83c');
  const fixture = JSON.parse(await readFile(new URL('../assets/fable-hybrid-parity.json', import.meta.url)));
  const out = policy.logits(Float32Array.from(fixture.obs), fixture.mask, Float32Array.from(fixture.dodge));
  const error = Math.max(...out.map((v,i) => Math.abs(v-fixture.logits[i])));
  assert.ok(error < 2e-5, `PyTorch parity error ${error}`);
  assert.equal(policy.act(Float32Array.from(fixture.obs),fixture.mask,Float32Array.from(fixture.dodge)),fixture.action);
});

test('both Fable seats match upstream choices and search never mutates the real game heap', () => {
  const e = new WebAssembly.Instance(module, {}).exports;
  const h = e.kf_new(20261118,0);
  const runtime = new FableControllers(module);
  const reference = [0,1].map(seat=>new FableBrain(module,{...FABLE_OPTIONS,seat}));
  let searched=0, changed=0;
  try {
    for(let n=0;n<450;n++) {
      for(const seat of [0,1]) {
        const l=logits(e,h,seat);
        const before=new Uint8Array(e.memory.buffer).slice(1<<20);
        const expected=reference[seat].choose(e,h,l);
        const actual=runtime.choose(e,h,seat,l,'fable');
        assert.equal(actual,expected,`frame ${n} seat ${seat}`);
        assert.deepEqual(new Uint8Array(e.memory.buffer).slice(1<<20),before,'sandbox must be read-only on source heap');
        if(runtime.brains[seat].last) searched++;
        if(actual!==l.indexOf(Math.max(...l))) changed++;
        e.kf_set_hybrid_action(h,seat,actual);
      }
      e.kf_step(h);
    }
    assert.ok(searched>0,'real bullets/self-fire must reach the simulator');
    assert.ok(changed>0,'regression must distinguish real search from a base-network alias');
    console.log(JSON.stringify({fableExactUpstream:{decisions:900,searched,changed}}));
  } finally {e.kf_free(h);}
});

test('checkpoint restores both cached survival plans, independent of wall clock and sandbox memory growth', () => {
  const e=new WebAssembly.Instance(module,{}).exports;
  const h=e.kf_new(17,0);
  const runtime=new FableControllers(module);
  const frame=()=>{
    const actions=[0,1].map(seat=>{
      const a=runtime.choose(e,h,seat,logits(e,h,seat),'fable');
      e.kf_set_hybrid_action(h,seat,a);return a;
    });
    const flags=e.kf_step(h),p=e.kf_render_ptr(h);
    return {actions,flags,render:Array.from(new Uint32Array(e.memory.buffer,p,e.kf_render_len(h)))};
  };
  for(let n=0;n<85;n++) frame();
  const snapshot=e.kf_snapshot(h),saved=runtime.capture();
  const savedJson=JSON.stringify(saved);
  assert.ok(saved.some(b=>b?.plan),'exercise a non-empty survival plan');
  const expected=Array.from({length:100},frame);
  // Lose every plan deliberately, then restore as the production adapter does.
  for(let attempt=0;attempt<2;attempt++){
    runtime.reset();
    assert.equal(e.kf_restore(h,snapshot),1);
    runtime.restore(saved);
    assert.deepEqual(Array.from({length:100},frame),expected);
    assert.equal(JSON.stringify(saved),savedJson,'saved checkpoint stays immutable');
  }
  assert.equal(FABLE_OPTIONS.budgetMs,Infinity,'never use wall time in a replayable decision');
  e.kf_snapshot_free(snapshot); e.kf_free(h);
});
