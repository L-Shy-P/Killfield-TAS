// V7.1 (9.25B) 运行时封装。V7 网络挂在引擎句柄上，由 kfv7-runtime.wasm 内的
// 搜索规划器逐帧给出动作，因此它需要独立的一套游戏引擎实例。
export const V7_SEARCH_STEPS = 8;

let loadPromise = null;

/** 读取 V7 运行时与共享权重；返回可直接 kf_new 的引擎导出。 */
export function loadV7(onProgress = null) {
  loadPromise ??= (async () => {
    // Report byte progress so the toolbar pill and the model library can show a
    // real bar instead of an indeterminate spinner for this 25.7 MB download.
    const readWithProgress = async (response, label) => {
      const total = Number(response.headers.get('Content-Length')) || 0;
      if (!response.body?.getReader || !total) return new Uint8Array(await response.arrayBuffer());
      const reader = response.body.getReader();
      const bytes = new Uint8Array(total);
      let loaded = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes.set(value, loaded);
        loaded += value.byteLength;
        onProgress?.({ label, loaded, total });
      }
      return bytes;
    };
    const [runtimeResp, weightsResp] = await Promise.all([
      fetch(new URL("../assets/kfv7-runtime.wasm", import.meta.url)),
      fetch(new URL("../assets/v71.kfv7", import.meta.url)),
    ]);
    if (!runtimeResp.ok || !weightsResp.ok) {
      throw new Error(`V7.1 资源加载失败: runtime=${runtimeResp.status}, weights=${weightsResp.status}`);
    }
    const [runtimeBytes, weights] = await Promise.all([
      runtimeResp.arrayBuffer(),
      readWithProgress(weightsResp, 'V7.1 (9.25B)'),
    ]);
    onProgress?.({ label: 'V7.1 (9.25B)', stage: 'compile' });
    const { module, instance } = await WebAssembly.instantiate(runtimeBytes, {});
    return { module, engine: instance.exports, weights, wasmBytes: runtimeBytes };
  })().catch((error) => {
    loadPromise = null;
    throw error;
  });
  return loadPromise;
}

/** 释放 V7.1 共享权重与 WASM 运行时缓存。 */
export function unloadV7() {
  loadPromise = null;
}

/** 由本局种子推导 V7 的搜索随机种子，保证 TAS/回放可复现。 */
export function v7Seed(seed, seat) {
  return ((Math.imul((seed >>> 0) + 1, 2654435761) ^ Math.imul((seat >>> 0) + 1, 1013904223)) >>> 0);
}

/** 把共享权重挂到一个席位上；返回是否成功。 */
export function attachV7(engine, handle, seat, weights, seed) {
  const ptr = engine.kf_v7_alloc_weights(handle, weights.byteLength);
  if (!ptr) throw new Error("V7.1 权重分配失败");
  new Uint8Array(engine.memory.buffer, ptr, weights.byteLength).set(weights);
  const attached = engine.kf_attach_v7_search_v71(
    handle, seat, V7_SEARCH_STEPS, 0.0, v7Seed(seed, seat));
  if (attached !== 1) throw new Error("V7.1 席位挂载失败");
  return true;
}
