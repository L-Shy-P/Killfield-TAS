import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopAppController } from "../src/desktop-app.js";

function makeFakeButton() {
  return {
    hidden: true,
    dataset: {},
    innerHTML: "",
    listeners: new Map(),
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    },
  };
}

test("desktop-app stays dormant on static hosting when /api/app/info is 404", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({ error: "not found" }) });
  try {
    const button = makeFakeButton();
    const ctrl = createDesktopAppController({ getLang: () => "zh", button });
    const res = await ctrl.init();
    assert.equal(res, null);
    assert.equal(ctrl.isAvailable(), false);
    assert.equal(button.hidden, true);
    assert.equal(ctrl.getRemoteModelInfo("t10"), null);
    assert.equal(await ctrl.ensureRemoteModelDownloaded("t10"), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("desktop-app discovers local server, unhides version button, and streams on-demand model download", async () => {
  const origFetch = globalThis.fetch;
  let pollCount = 0;
  let downloadStarted = false;
  let cancelled = false;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/api/app/info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          desktop: true,
          portable: false,
          version: "0.2.0",
          baseVersion: "0.2.0",
          shellVersion: "0.2.0",
          dataDir: "C:\\Users\\Test\\AppData\\Local\\Killfield TAS\\userdata",
          settings: { autoCheckUpdates: false },
          models: {
            t10: { id: "t10", name: "T1.0 网络", size: 230994960, available: false, source: "missing", state: "missing" },
            r21: { id: "r21", name: "R2.1 网络", size: 48828116, available: true, source: "bundled", state: "ready" },
          },
        }),
      };
    }
    if (u.endsWith("/api/app/models/download") && opts.method === "POST") {
      downloadStarted = true;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "t10", name: "T1.0 网络", size: 230994960, available: false, source: "missing",
          state: "downloading", downloadedBytes: 0, totalBytes: 230994960, speedBps: 0, mirror: "modelscope",
        }),
      };
    }
    if (u.endsWith("/api/app/models/status")) {
      pollCount++;
      const ready = pollCount >= 2;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: {
            t10: {
              id: "t10", name: "T1.0 网络", size: 230994960, available: ready,
              source: ready ? "cached" : "missing",
              state: ready ? "ready" : "downloading",
              downloadedBytes: ready ? 230994960 : 115000000,
              totalBytes: 230994960,
              speedBps: ready ? 0 : 10485760,
              mirror: "modelscope",
            },
          },
        }),
      };
    }
    if (u.endsWith("/api/app/models/cancel") && opts.method === "POST") {
      cancelled = true;
      return { ok: true, status: 200, json: async () => ({ state: "cancelled" }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  try {
    const button = makeFakeButton();
    const ctrl = createDesktopAppController({ getLang: () => "zh", button });
    const data = await ctrl.init();
    assert.equal(Boolean(data), true);
    assert.equal(ctrl.isAvailable(), true);
    assert.equal(button.hidden, false);
    assert.match(button.innerHTML, /v0\.2\.0/);
    assert.equal(ctrl.getRemoteModelInfo("r21").available, true);
    assert.equal(await ctrl.ensureRemoteModelDownloaded("r21"), true);
    assert.equal(downloadStarted, false);

    const progressEvents = [];
    const ok = await ctrl.ensureRemoteModelDownloaded("t10", {
      onProgress: (ev) => progressEvents.push(ev),
    });
    assert.equal(ok, true);
    assert.equal(downloadStarted, true);
    assert.equal(cancelled, false);
    assert.ok(progressEvents.length >= 2);
    assert.match(progressEvents[0].detailSuffix, /10\.00 MB\/s/);
    assert.match(progressEvents[0].detailSuffix, /modelscope/);
    assert.equal(ctrl.getRemoteModelInfo("t10").available, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});
