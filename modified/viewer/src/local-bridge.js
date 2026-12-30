// Generic local-bridge AI runtime controller.
// Communicates with locally discovered subprocess-backed runtimes over /api/models/bridge/<id>/*.
// Keeps an immutable per-round observation linked list for O(1) TAS capture/restore and
// zero-HTTP cached playback, syncing the backend slot only when a fresh decision is needed.

const BRIDGE_MAGIC = 0x4B464252; // "KFBR"
const MAX_FRAME_FLOATS = 1280;
const MIN_FRAME_FLOATS = 150;
const HEADER_FLOATS = 138;

const loadedBridges = new Map(); // id -> { id, label, bridgeUrl, slots, device, hasLogits, hasEval, slotPool }
const inFlightLoads = new Map(); // id -> Promise

function activeFrameLength(buf) {
  const nWalls = Math.max(0, buf[5] | 0);
  const nTanks = Math.max(2, buf[6] | 0);
  const nBullets = Math.max(0, buf[7] | 0);
  const used = HEADER_FLOATS + nWalls * 4 + nTanks * 6 + nBullets * 2;
  return Math.min(MAX_FRAME_FLOATS, Math.max(MIN_FRAME_FLOATS, Math.min(buf.length, used)));
}

function captureNormalizedFrame(buf, roundStartFrame) {
  const len = activeFrameLength(buf);
  const copy = new Float32Array(len);
  copy.set(buf.subarray(0, len));
  copy[8] = Math.max(0, buf[8] - roundStartFrame);
  return copy;
}

function readSeatMeta(buf, seat) {
  const nWalls = buf[5] | 0;
  const base = HEADER_FLOATS + nWalls * 4;
  const p = base + 6 * seat;
  const alive = p + 3 < buf.length ? buf[p + 3] > 0.5 : false;
  return {
    round: buf[9],
    frame: buf[8],
    frozen: buf[14] > 0.5,
    alive,
    mazeW: buf[0],
    mazeH: buf[1],
  };
}

function makeSlotPool(count) {
  const slots = Math.max(1, Math.min(64, count | 0));
  return {
    count: slots,
    owners: new Array(slots).fill(null), // { ctrl, node }
    nextRr: 0,
  };
}

function allocateSlot(pool, ctrl) {
  for (let i = 0; i < pool.count; i++) {
    if (!pool.owners[i]) {
      pool.owners[i] = { ctrl, node: null };
      return i;
    }
  }
  const slot = pool.nextRr % pool.count;
  pool.nextRr = (pool.nextRr + 1) % pool.count;
  pool.owners[slot] = { ctrl, node: null };
  return slot;
}

function releaseSlot(pool, slot, ctrl) {
  if (slot >= 0 && slot < pool.count && pool.owners[slot]?.ctrl === ctrl) {
    pool.owners[slot] = null;
  }
}

function packStepPayload(slot, seat, seed, frames, wantLogits) {
  let totalBytes = 24;
  for (let i = 0; i < frames.length; i++) {
    totalBytes += 8 + frames[i].rawFrame.byteLength;
  }
  const buffer = new ArrayBuffer(totalBytes);
  const u32 = new Uint32Array(buffer);
  const bytes = new Uint8Array(buffer);
  u32[0] = BRIDGE_MAGIC;
  u32[1] = slot >>> 0;
  u32[2] = seat >>> 0;
  u32[3] = seed >>> 0;
  u32[4] = frames.length >>> 0;
  u32[5] = wantLogits ? 1 : 0;
  let offset = 24;
  for (let i = 0; i < frames.length; i++) {
    const item = frames[i];
    const view = new DataView(buffer, offset, 8);
    view.setUint32(0, item.prevAction >>> 0, true);
    view.setUint32(4, item.rawFrame.length >>> 0, true);
    offset += 8;
    bytes.set(new Uint8Array(item.rawFrame.buffer, item.rawFrame.byteOffset, item.rawFrame.byteLength), offset);
    offset += item.rawFrame.byteLength;
  }
  return bytes;
}

function sendSyncStep(stepUrl, payload, label) {
  const xhr = new XMLHttpRequest();
  xhr.open("POST", stepUrl, false);
  xhr.setRequestHeader("Content-Type", "application/octet-stream");
  try {
    xhr.send(payload);
  } catch (error) {
    throw new Error(`${label} 本地桥接请求失败：${error?.message ?? error}`);
  }
  let parsed = null;
  try {
    parsed = JSON.parse(xhr.responseText || "{}");
  } catch {
    parsed = null;
  }
  if (xhr.status !== 200 || !parsed || !Number.isInteger(parsed.a)) {
    const msg = parsed?.error || `HTTP ${xhr.status}`;
    throw new Error(`${label} 推理异常：${msg}`);
  }
  return parsed;
}

export class LocalBridgeController {
  constructor(bridge, renderBuffer, {
    seat = 0, seed = 0, heads = false,
  } = {}) {
    this.bridge = bridge;
    this.renderBuffer = renderBuffer;
    this.seat = seat;
    this.seed = seed >>> 0;
    this.heads = !!heads;
    this.label = bridge.label;
    this.slot = allocateSlot(bridge.slotPool, this);
    this.history = null; // { rawFrame, round, frame, relFrame, roundStartFrame, action, previous }
    this.lastFrame = -1;
    this.lastRound = -1;
    this.lastAction = 8;
    this.decidedFrame = -1;
    this.lastDetails = null;
  }

  lastAnalysis() { return this.lastDetails; }

  lastSyncNeeded() { return 0; }

  capture() {
    return {
      history: this.history,
      lastFrame: this.lastFrame,
      lastRound: this.lastRound,
      lastAction: this.lastAction,
    };
  }

  restore(saved) {
    this.history = saved?.history ?? null;
    this.lastFrame = saved?.lastFrame ?? (this.history?.frame ?? -1);
    this.lastRound = saved?.lastRound ?? (this.history?.round ?? -1);
    this.lastAction = saved?.lastAction ?? (this.history?.action ?? 8);
    this.decidedFrame = -1;
    this.lastDetails = null;
  }

  _isSlotSyncedTo(node) {
    const entry = this.bridge.slotPool.owners[this.slot];
    return !!entry && entry.ctrl === this && entry.node === node;
  }

  _markSlotSynced(node) {
    this.bridge.slotPool.owners[this.slot] = { ctrl: this, node };
  }

  _collectRoundChain(tailNode) {
    const chain = [];
    for (let cur = tailNode; cur; cur = cur.previous) {
      chain.push(cur);
      if (cur.relFrame === 0) break;
    }
    chain.reverse();
    return chain;
  }

  _evalChain(chain) {
    const packed = [];
    for (let i = 0; i < chain.length; i++) {
      const node = chain[i];
      const prevAction = i === 0 ? 8 : chain[i - 1].action;
      packed.push({ prevAction, rawFrame: node.rawFrame });
    }
    const wantLogits = !!this.bridge.hasLogits;
    const payload = packStepPayload(this.slot, this.seat, this.seed, packed, wantLogits);
    const resp = sendSyncStep(`${this.bridge.bridgeUrl}/step`, payload, this.label);
    const action = resp.a;
    const logits = Array.isArray(resp.l) && resp.l.length === 18 ? Float32Array.from(resp.l) : null;
    const evaluation = resp.e && typeof resp.e === "object" ? resp.e : null;
    return {
      action,
      details: logits || evaluation ? { logits, eval: evaluation, searchOverride: false } : null,
    };
  }

  _evalSingle(prevAction, node) {
    const wantLogits = !!this.bridge.hasLogits;
    const payload = packStepPayload(this.slot, this.seat, this.seed, [{ prevAction, rawFrame: node.rawFrame }], wantLogits);
    const resp = sendSyncStep(`${this.bridge.bridgeUrl}/step`, payload, this.label);
    const action = resp.a;
    const logits = Array.isArray(resp.l) && resp.l.length === 18 ? Float32Array.from(resp.l) : null;
    const evaluation = resp.e && typeof resp.e === "object" ? resp.e : null;
    return {
      action,
      details: logits || evaluation ? { logits, eval: evaluation, searchOverride: false } : null,
    };
  }

  act(_observation, _mask, _dodge, seat = this.seat) {
    if (seat !== this.seat) this.seat = seat;
    const buf = this.renderBuffer();
    const meta = readSeatMeta(buf, this.seat);
    if (meta.frozen || !meta.alive) {
      this.observeOnly(this.seat, 2);
      this.decidedFrame = meta.frame;
      return 8;
    }

    const isNewRound = !this.history || meta.round !== this.lastRound ||
      (meta.frame !== this.lastFrame && meta.frame !== this.lastFrame + 1);

    if (isNewRound) {
      const roundStartFrame = meta.frame;
      const rawFrame = captureNormalizedFrame(buf, roundStartFrame);
      const node = {
        rawFrame,
        round: meta.round,
        frame: meta.frame,
        relFrame: 0,
        roundStartFrame,
        action: 8,
        previous: null,
      };
      const res = this._evalSingle(8, node);
      node.action = res.action;
      this.history = node;
      this._markSlotSynced(node);
      this.lastFrame = meta.frame;
      this.lastRound = meta.round;
      this.lastAction = res.action;
      this.decidedFrame = meta.frame;
      this.lastDetails = res.details;
      return res.action;
    }

    if (meta.frame === this.lastFrame) {
      if (this.decidedFrame === meta.frame) return this.lastAction;
      // Re-evaluating the current frame after observeOnly or restore: replay round up to this node.
      const chain = this._collectRoundChain(this.history);
      const res = this._evalChain(chain);
      this.lastAction = res.action;
      this.decidedFrame = meta.frame;
      this.lastDetails = res.details;
      const updated = { ...this.history, action: res.action };
      this.history = updated;
      this._markSlotSynced(updated);
      return res.action;
    }

    // Advancing strictly by 1 frame inside the current round.
    const prevNode = this.history;
    const roundStartFrame = prevNode.roundStartFrame;
    const relFrame = prevNode.relFrame + 1;
    const rawFrame = captureNormalizedFrame(buf, roundStartFrame);
    const node = {
      rawFrame,
      round: meta.round,
      frame: meta.frame,
      relFrame,
      roundStartFrame,
      action: 8,
      previous: prevNode,
    };

    let res;
    if (this._isSlotSyncedTo(prevNode)) {
      res = this._evalSingle(prevNode.action, node);
    } else {
      const chain = this._collectRoundChain(node);
      res = this._evalChain(chain);
    }
    node.action = res.action;
    this.history = node;
    this._markSlotSynced(node);
    this.lastFrame = meta.frame;
    this.lastRound = meta.round;
    this.lastAction = res.action;
    this.decidedFrame = meta.frame;
    this.lastDetails = res.details;
    return res.action;
  }

  observeOnly(seat = this.seat, _syncTransition = 0) {
    if (seat !== this.seat) this.seat = seat;
    const buf = this.renderBuffer();
    const meta = readSeatMeta(buf, this.seat);
    const isNewRound = !this.history || meta.round !== this.lastRound ||
      (meta.frame !== this.lastFrame && meta.frame !== this.lastFrame + 1);
    if (isNewRound) {
      const roundStartFrame = meta.frame;
      const rawFrame = captureNormalizedFrame(buf, roundStartFrame);
      this.history = {
        rawFrame,
        round: meta.round,
        frame: meta.frame,
        relFrame: 0,
        roundStartFrame,
        action: 8,
        previous: null,
      };
      this.lastFrame = meta.frame;
      this.lastRound = meta.round;
      this.lastAction = 8;
      this.decidedFrame = -1;
      this.lastDetails = null;
      return;
    }
    if (meta.frame === this.lastFrame) return;
    const prevNode = this.history;
    const roundStartFrame = prevNode.roundStartFrame;
    const rawFrame = captureNormalizedFrame(buf, roundStartFrame);
    this.history = {
      rawFrame,
      round: meta.round,
      frame: meta.frame,
      relFrame: prevNode.relFrame + 1,
      roundStartFrame,
      action: 8,
      previous: prevNode,
    };
    this.lastFrame = meta.frame;
    this.lastRound = meta.round;
    this.lastAction = 8;
    this.decidedFrame = -1;
    this.lastDetails = null;
  }

  applied(action) {
    if (!Number.isInteger(action) || action < 0 || action > 17) return;
    this.lastAction = action;
    const last = this.history;
    if (!last || last.action === action) return;
    const updated = { ...last, action };
    this.history = updated;
    // Backend models receive `previous` on the NEXT frame, so updating the executed
    // action for the current frame keeps the backend slot perfectly in sync!
    if (this._isSlotSyncedTo(last)) {
      this._markSlotSynced(updated);
    }
  }

  close() {
    releaseSlot(this.bridge.slotPool, this.slot, this);
    this.history = null;
  }
}

export async function loadLocalBridge(spec, { onProgress, signal } = {}) {
  const id = spec.id;
  if (loadedBridges.has(id)) return loadedBridges.get(id);
  const bridgeUrl = spec.bridgeUrl || `/api/models/bridge/${encodeURIComponent(id)}`;
  const emit = (info) => onProgress?.({ id, name: spec.name, label: spec.name, ...info });
  emit({ stage: "compile", loaded: 0, total: 0 });
  if (!inFlightLoads.has(id)) {
    const task = (async () => {
      const res = await fetch(`${bridgeUrl}/load`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal,
      });
      let data = null;
      try { data = await res.json(); } catch {}
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `${spec.name} 本地运行时启动失败 (HTTP ${res.status})`);
      }
      const bridge = {
        kind: "local-bridge",
        id,
        label: spec.name,
        bridgeUrl,
        device: data.device || "cpu",
        slots: Number.isInteger(data.slots) && data.slots > 0 ? data.slots : 4,
        hasLogits: data.hasLogits !== undefined ? !!data.hasLogits : !!spec.hasLogits,
        hasEval: data.hasEval !== undefined ? !!data.hasEval : !!spec.hasEval,
        slotPool: makeSlotPool(Number.isInteger(data.slots) && data.slots > 0 ? data.slots : 4),
        create(renderBuffer, context = {}) {
          return new LocalBridgeController(bridge, renderBuffer, {
            seat: context.seat ?? 0,
            seed: context.seed ?? 0,
            heads: context.heads ?? false,
          });
        },
      };
      loadedBridges.set(id, bridge);
      return bridge;
    })().finally(() => {
      inFlightLoads.delete(id);
    });
    inFlightLoads.set(id, task);
  }
  return inFlightLoads.get(id);
}

export function unloadLocalBridge(id) {
  const existing = loadedBridges.get(id);
  loadedBridges.delete(id);
  const bridgeUrl = existing?.bridgeUrl || `/api/models/bridge/${encodeURIComponent(id)}`;
  if (typeof fetch === "function") {
    fetch(`${bridgeUrl}/unload`, { method: "POST" }).catch(() => {});
  }
}
