/**
 * Desktop App, Incremental Auto-Updater, and On-Demand Large Model Downloader UI controller.
 * Completely dormant when served statically (e.g. Hugging Face Spaces) where `/api/app/info` is absent.
 */
import { pickerMarkup, mountPickers } from "./themed-picker.js?v=tas-release-20261230a";

const APP_API = "/api/app";

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function formatSpeed(bps) {
  const n = Number(bps) || 0;
  if (n <= 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB/s`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB/s`;
  return `${Math.round(n)} B/s`;
}

async function fetchJson(url, options = {}) {
  const resp = await fetch(url, options);
  let body = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }
  if (!resp.ok) {
    throw new Error(body?.error || `HTTP ${resp.status}`);
  }
  return body;
}

const CLOSE_X_SVG = `<svg class="ui-close-x" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7"/></svg>`;
const GITHUB_ISSUES_NEW = "https://github.com/L-Shy-P/Killfield-TAS/issues/new";
const GITEE_ISSUES_NEW = "https://gitee.com/L_Shy_P/killfield-tas/issues/new";
const FEEDBACK_DRAFT_KEY = "killfield-feedback-draft-v1";
const MAX_FEEDBACK_URL_BODY_ENCODED = 1500;

function loadFeedbackDraft() {
  const base = { kind: "bug", title: "", body: "", includeEnv: true };
  try {
    const raw = globalThis.sessionStorage?.getItem(FEEDBACK_DRAFT_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      if (["bug", "feat", "ux", "other"].includes(parsed.kind)) base.kind = parsed.kind;
      if (typeof parsed.title === "string") base.title = parsed.title.slice(0, 100);
      if (typeof parsed.body === "string") base.body = parsed.body.slice(0, 2000);
      if (typeof parsed.includeEnv === "boolean") base.includeEnv = parsed.includeEnv;
    }
  } catch { /* private mode */ }
  return base;
}

function persistFeedbackDraft(draft) {
  try {
    globalThis.sessionStorage?.setItem(FEEDBACK_DRAFT_KEY, JSON.stringify(draft));
  } catch { /* ignore */ }
}

export function createDesktopAppController({
  getLang = () => "zh",
  button = null,
  onModelStatusChange = () => {},
  getFeedbackContext = () => ({}),
} = {}) {
  let available = false;
  let info = null;
  let modelsMap = Object.create(null);
  let lastCheck = null;
  let checking = false;
  let applying = false;
  let dialog = null;
  let activeTab = "overview"; // "overview" | "models" | "paths" | "feedback"
  let advancedOpen = false;
  let feedbackDraft = loadFeedbackDraft();
  let armedConfirm = { key: "", timer: null };
  let toastText = "";
  let toastKind = "ok";
  let toastTimer = null;
  let pathCopied = false;
  let pathCopyTimer = null;
  const activeDownloads = new Map(); // modelId -> Promise

  const isZh = () => getLang() === "zh";

  let lastMaximized = false;

  function clearArmedConfirm() {
    clearTimeout(armedConfirm.timer);
    armedConfirm = { key: "", timer: null };
  }

  function isArmed(key) {
    return armedConfirm.key === key;
  }

  function armConfirm(key, onTimeout) {
    clearArmedConfirm();
    armedConfirm.key = key;
    armedConfirm.timer = setTimeout(() => {
      if (armedConfirm.key === key) {
        armedConfirm = { key: "", timer: null };
        onTimeout?.();
      }
    }, 3500);
  }

  function isDialogEditingProtected() {
    if (!dialog?.open) return false;
    if (activeTab === "feedback") return true;
    const ae = typeof document !== "undefined" ? document.activeElement : null;
    if (!ae || !dialog.contains(ae)) return false;
    const tag = ae.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  async function openExternalUrl(url) {
    if (available) {
      try {
        await fetchJson(`${APP_API}/open-url`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url }),
        });
        return true;
      } catch { /* fallback below */ }
    }
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }

  function setToast(text, kind = "ok") {
    toastText = text;
    toastKind = kind;
    clearTimeout(toastTimer);
    if (text) {
      toastTimer = setTimeout(() => {
        toastText = "";
        if (dialog?.open) syncToastEl();
      }, 2600);
    }
    if (dialog?.open) syncToastEl();
  }

  function syncToastEl() {
    const el = dialog?.querySelector("#desktop-dialog-toast");
    if (!el) return;
    el.textContent = toastText;
    el.dataset.kind = toastKind;
    el.hidden = !toastText;
  }

  function syncTitlebarLabels() {
    if (typeof document === "undefined") return;
    const zh = isZh();
    const minBtn = document.getElementById("desktop-win-min");
    const maxBtn = document.getElementById("desktop-win-max");
    const closeBtn = document.getElementById("desktop-win-close");
    const minLabel = zh ? "最小化" : "Minimize";
    const maxLabel = lastMaximized ? (zh ? "还原" : "Restore") : (zh ? "最大化" : "Maximize");
    const closeLabel = zh ? "关闭" : "Close";
    if (minBtn) { minBtn.title = minLabel; minBtn.setAttribute("aria-label", minLabel); }
    if (maxBtn) { maxBtn.title = maxLabel; maxBtn.setAttribute("aria-label", maxLabel); }
    if (closeBtn) { closeBtn.title = closeLabel; closeBtn.setAttribute("aria-label", closeLabel); }
  }

  function syncToolbarButton() {
    syncTitlebarLabels();
    if (!button) return;
    if (!available || !info) {
      button.hidden = true;
      return;
    }
    const zh = isZh();
    const hasUpdate = Boolean(lastCheck?.hasUpdate);
    button.hidden = false;
    button.dataset.hasUpdate = hasUpdate ? "1" : "0";
    button.dataset.desktop = info.desktop ? "1" : "0";
    const verLabel = `v${info.version}`;
    const btnLabel = hasUpdate
      ? (zh ? `更新 v${lastCheck.remoteVersion}` : `Update v${lastCheck.remoteVersion}`)
      : verLabel;
    button.innerHTML = `<span class="desktop-app-dot" aria-hidden="true"></span><span>${escapeHtml(btnLabel)}</span>`;
    button.dataset.tipHead = info.desktop
      ? (zh ? `Killfield 桌面端 · ${verLabel}` : `Killfield Desktop · ${verLabel}`)
      : (zh ? `本地服务与更新 · ${verLabel}` : `Local App & Updates · ${verLabel}`);
    button.dataset.tipBody = hasUpdate
      ? (zh
        ? `发现新版本 v${lastCheck.remoteVersion}（${formatBytes(lastCheck.deltaBytes)}），点击查看并更新`
        : `Update v${lastCheck.remoteVersion} available (${formatBytes(lastCheck.deltaBytes)}). Click to update`)
      : (zh
        ? "管理更新、下载源与文件路径"
        : "Manage updates, download sources, and folder paths");
  }

  async function refreshInfo() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      const data = await fetchJson(`${APP_API}/info`, { signal: controller.signal, cache: "no-store" });
      clearTimeout(timer);
      available = true;
      info = data;
      modelsMap = data.models || Object.create(null);
      if (data.updateState?.lastCheck) lastCheck = data.updateState.lastCheck;
      syncToolbarButton();
      onModelStatusChange(modelsMap);
      if (dialog?.open) renderDialog({ background: true });
      return data;
    } catch {
      available = false;
      info = null;
      syncToolbarButton();
      return null;
    }
  }

  async function refreshModelsStatus() {
    if (!available) return modelsMap;
    try {
      const data = await fetchJson(`${APP_API}/models/status`, { cache: "no-store" });
      modelsMap = data.models || Object.create(null);
      if (info) info.models = modelsMap;
      onModelStatusChange(modelsMap);
      if (dialog?.open) renderDialog({ background: true });
    } catch { /* non-fatal */ }
    return modelsMap;
  }

  function getRemoteModelInfo(modelId) {
    if (!available || !modelId) return null;
    return modelsMap[modelId] ?? null;
  }

  async function ensureRemoteModelDownloaded(modelId, { onProgress, signal, mirror } = {}) {
    if (!available || !modelId) return false;
    let st = modelsMap[modelId];
    if (!st) return false;
    if (st.available) return true;

    if (activeDownloads.has(modelId)) {
      return activeDownloads.get(modelId);
    }

    const promise = (async () => {
      const zh = isZh();
      const started = await fetchJson(`${APP_API}/models/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mirror ? { id: modelId, mirror } : { id: modelId }),
      });
      modelsMap[modelId] = started;
      onModelStatusChange(modelsMap);
      if (dialog?.open) renderDialog();
      if (started.available) return true;

      let aborted = false;
      const onAbort = () => {
        aborted = true;
        fetch(`${APP_API}/models/cancel`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: modelId }),
        }).catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        for (;;) {
          if (aborted || signal?.aborted) {
            const err = new Error(zh ? "已取消下载" : "Download cancelled");
            err.name = "AbortError";
            throw err;
          }
          const resp = await fetchJson(`${APP_API}/models/status`, { cache: "no-store" });
          modelsMap = resp.models || modelsMap;
          const cur = modelsMap[modelId];
          if (info) info.models = modelsMap;
          onModelStatusChange(modelsMap);
          if (dialog?.open) renderDialog({ background: true });

          if (!cur) throw new Error(zh ? "无法查询模型下载状态" : "Model download status unavailable");
          const speedLabel = formatSpeed(cur.speedBps);
          const mirrorLabel = cur.mirror ? ` · ${cur.mirror}` : "";
          onProgress?.({
            id: modelId,
            name: cur.name,
            stage: cur.state === "verifying" ? "compile" : "download",
            loaded: cur.downloadedBytes || 0,
            total: cur.totalBytes || cur.size || 0,
            detailSuffix: `${speedLabel ? ` · ${speedLabel}` : ""}${mirrorLabel}`,
          });

          if (cur.available || cur.state === "ready") return true;
          if (cur.state === "cancelled") {
            const err = new Error(zh ? "已取消下载" : "Download cancelled");
            err.name = "AbortError";
            throw err;
          }
          if (cur.state === "error") {
            throw new Error(cur.error || (zh ? "模型下载失败，可切换下载镜像重试" : "Model download failed; try switching mirror"));
          }
          await new Promise((r) => setTimeout(r, 300));
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    })().finally(() => {
      activeDownloads.delete(modelId);
      if (dialog?.open) renderDialog();
    });

    activeDownloads.set(modelId, promise);
    return promise;
  }

  async function cancelRemoteModelDownload(modelId) {
    if (!available || !modelId) return;
    await fetch(`${APP_API}/models/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: modelId }),
    }).catch(() => {});
    await refreshModelsStatus();
  }

  async function deleteCachedModel(modelId) {
    if (!available) return null;
    const updated = await fetchJson(`${APP_API}/models/${encodeURIComponent(modelId)}`, { method: "DELETE" });
    modelsMap[modelId] = updated;
    if (info) info.models = modelsMap;
    onModelStatusChange(modelsMap);
    setToast(isZh() ? "已清理本地模型缓存" : "Model cache removed");
    if (dialog?.open) renderDialog();
    return updated;
  }

  async function checkUpdates({ silent = false } = {}) {
    if (!available || checking) return lastCheck;
    checking = true;
    if (dialog?.open) renderDialog();
    try {
      const result = await fetchJson(`${APP_API}/update/check`, { cache: "no-store" });
      lastCheck = result;
      syncToolbarButton();
      return result;
    } catch (err) {
      if (!silent) {
        lastCheck = { error: err.message || String(err), checkedAt: new Date().toISOString() };
      }
      return lastCheck;
    } finally {
      checking = false;
      if (dialog?.open) renderDialog({ background: true });
    }
  }

  async function applyUpdate() {
    if (!available || applying) return;
    applying = true;
    if (dialog?.open) renderDialog();
    try {
      const res = await fetchJson(`${APP_API}/update/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      await refreshInfo();
      if (res?.reloadRequired) {
        window.location.reload();
      }
      return res;
    } catch (err) {
      lastCheck = { ...(lastCheck || {}), applyError: err.message || String(err) };
      if (dialog?.open) renderDialog();
      throw err;
    } finally {
      applying = false;
      if (dialog?.open) renderDialog();
    }
  }

  async function rollbackUpdate() {
    if (!available) return;
    const res = await fetchJson(`${APP_API}/update/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    await refreshInfo();
    if (res?.reloadRequired) window.location.reload();
    return res;
  }

  async function saveSettings(patch, { silentToast = false } = {}) {
    if (!available) return null;
    const saved = await fetchJson(`${APP_API}/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (info) info.settings = saved;
    if (!silentToast) {
      setToast(isZh() ? "设置已保存" : "Saved");
    }
    if (dialog?.open) renderDialog();
    return saved;
  }

  async function openDataDir() {
    if (!available) return;
    await fetchJson(`${APP_API}/open-data-dir`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  }

  async function openFolder(category = "data", filePath = "") {
    if (!available) return null;
    return await fetchJson(`${APP_API}/open-dir`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ category, ...(filePath ? { filePath } : {}) }),
    });
  }

  async function pickFolder(category, title) {
    if (!available) return null;
    return await fetchJson(`${APP_API}/pick-dir`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ category, title }),
    });
  }

  async function saveExportFile(category, blob, filename) {
    if (!available || !blob) return null;
    const qs = new URLSearchParams({ category, filename: filename || "export.bin" });
    const res = await fetch(`${APP_API}/save-file?${qs.toString()}`, {
      method: "POST",
      headers: { "Content-Type": blob.type || "application/octet-stream" },
      body: blob,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function buildDialog() {
    if (dialog) return dialog;
    dialog = document.createElement("dialog");
    dialog.id = "desktop-app-dialog";
    dialog.className = "tas-dialog desktop-app-dialog";
    dialog.innerHTML = `
      <div class="tas-help-heading desktop-dialog-head">
        <div class="desktop-head-brand">
          <img class="desktop-head-icon" src="assets/brand/favicon-48.png" alt="" width="24" height="24">
          <div class="desktop-head-titles">
            <h2 id="desktop-app-title"></h2>
            <span id="desktop-app-subtitle" class="desktop-head-sub"></span>
          </div>
        </div>
        <div class="desktop-head-right">
          <div class="desktop-tabs" role="tablist" id="desktop-tabs">
            <button type="button" role="tab" class="desktop-tab" data-tab="overview" aria-selected="true"></button>
            <button type="button" role="tab" class="desktop-tab" data-tab="models" aria-selected="false"></button>
            <button type="button" role="tab" class="desktop-tab" data-tab="paths" aria-selected="false"></button>
            <button type="button" role="tab" class="desktop-tab" data-tab="feedback" aria-selected="false"></button>
          </div>
          <form method="dialog"><button type="submit" aria-label="Close">${CLOSE_X_SVG}</button></form>
        </div>
      </div>
      <div id="desktop-app-body" class="desktop-app-body"></div>
      <div id="desktop-dialog-toast" class="desktop-dialog-toast" hidden></div>
    `;
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.querySelector("#desktop-tabs")?.addEventListener("click", (event) => {
      const tabBtn = event.target?.closest?.(".desktop-tab");
      if (!tabBtn || tabBtn.hidden) return;
      const next = tabBtn.dataset.tab;
      if (next && next !== activeTab) {
        clearArmedConfirm();
        activeTab = next;
        renderDialog();
      }
    });
    dialog.querySelector("#desktop-tabs")?.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const visibleTabs = [...dialog.querySelectorAll(".desktop-tab")].filter((t) => !t.hidden);
      if (visibleTabs.length < 2) return;
      const curIdx = visibleTabs.findIndex((t) => t.dataset.tab === activeTab);
      if (curIdx < 0) return;
      event.preventDefault();
      const nextIdx = (curIdx + (event.key === "ArrowRight" ? 1 : visibleTabs.length - 1)) % visibleTabs.length;
      clearArmedConfirm();
      activeTab = visibleTabs[nextIdx].dataset.tab;
      renderDialog();
      dialog.querySelector(`.desktop-tab[data-tab="${activeTab}"]`)?.focus();
    });
    dialog.addEventListener("close", () => clearArmedConfirm());
    document.body.append(dialog);
    return dialog;
  }

  function normalizeMirrorLabel(name) {
    const map = {
      gitee: "Gitee",
      github: "GitHub",
      huggingface: "Hugging Face",
      "hf-mirror": "HF-Mirror",
      modelscope: "ModelScope",
      cnb: "CNB",
      custom: "Custom",
    };
    const key = String(name || "").trim().toLowerCase();
    return map[key] || String(name || "");
  }

  function classifyChangelogEntry(entry, zh) {
    if (entry && typeof entry === "object" && entry.text) {
      const k = String(entry.type || "ux").toLowerCase();
      const map = {
        feat: { key: "feat", label: zh ? "新增" : "New" },
        ux: { key: "ux", label: zh ? "优化" : "UX" },
        fix: { key: "fix", label: zh ? "修复" : "Fix" },
        perf: { key: "perf", label: zh ? "性能" : "Perf" },
      };
      return { ...(map[k] || map.ux), text: String(entry.text) };
    }
    const text = String(entry || "").trim();
    if (/^(新增|添加|支持|上线|引入)/.test(text) || /新增/.test(text.slice(0, 12))) return { key: "feat", label: zh ? "新增" : "New", text };
    if (/^(修复|解决|修正|清除|消除)/.test(text) || /修复/.test(text.slice(0, 12))) return { key: "fix", label: zh ? "修复" : "Fix", text };
    if (/^(性能|提速|加速|降低耗时)/.test(text) || /性能/.test(text.slice(0, 10))) return { key: "perf", label: zh ? "性能" : "Perf", text };
    return { key: "ux", label: zh ? "优化" : "UX", text };
  }

  function formatSources(checkObj) {
    const raw = Array.isArray(checkObj?.sources) && checkObj.sources.length
      ? checkObj.sources
      : (checkObj?.mirrorLabel ? [checkObj.mirrorLabel] : (checkObj?.mirror ? [normalizeMirrorLabel(checkObj.mirror)] : []));
    return [...new Set(raw.filter(Boolean))].join(" / ");
  }

  function renderOverviewTab(zh, s) {
    const regionLabel = info.detectedRegion === "cn"
      ? (zh ? "国内节点" : "CN")
      : (zh ? "海外节点" : "Global");
    const sourcesText = lastCheck ? formatSources(lastCheck) : "";

    let statusBadge = "";
    let updateExpand = "";
    if (checking) {
      statusBadge = `<span class="dt-pill dt-pill-muted">${zh ? "检查中…" : "Checking…"}</span>`;
    } else if (applying) {
      statusBadge = `<span class="dt-pill dt-pill-accent">${zh ? "正在更新并校验…" : "Updating…"}</span>`;
    } else if (lastCheck?.applyError) {
      statusBadge = `<span class="dt-pill dt-pill-err">${zh ? "更新失败" : "Failed"}</span>`;
      updateExpand = `<div class="dt-callout is-error">${escapeHtml(lastCheck.applyError)}</div>`;
    } else if (lastCheck?.error) {
      statusBadge = `<span class="dt-pill dt-pill-muted">${zh ? "未获取到清单" : "Unavailable"}</span>`;
      updateExpand = `<div class="dt-callout">${escapeHtml(lastCheck.error)}</div>`;
    } else if (lastCheck?.hasUpdate) {
      const notes = (lastCheck.changelog || []).map((line) => {
        const item = classifyChangelogEntry(line, zh);
        return `<li><span class="dt-chg-tag" data-kind="${item.key}">${escapeHtml(item.label)}</span><span>${escapeHtml(item.text)}</span></li>`;
      }).join("");
      const isContentDiff = lastCheck.updateKind === "content-diff";
      const metaBits = [formatBytes(lastCheck.deltaBytes)];
      if (lastCheck.changedCount) metaBits.unshift(zh ? `${lastCheck.changedCount} 个文件差异` : `${lastCheck.changedCount} changed`);
      if (sourcesText) metaBits.push(sourcesText);
      statusBadge = `<span class="dt-pill dt-pill-warn">${isContentDiff
        ? (zh ? `内容差异 · ${lastCheck.changedCount || 0} 文件` : `${lastCheck.changedCount || 0} files differ`)
        : (zh ? `v${escapeHtml(lastCheck.remoteVersion)} 可更新` : `v${escapeHtml(lastCheck.remoteVersion)} available`)}</span>`;
      const actionLabel = isContentDiff ? (zh ? "更新 / 修复" : "Repair / Update") : (zh ? "立即更新" : "Update");
      updateExpand = `
        <div class="dt-update-card">
          <div class="dt-update-top">
            <div>
              <strong>v${escapeHtml(lastCheck.remoteVersion)}</strong>
              <span>${escapeHtml(metaBits.join(" · "))}</span>
            </div>
            ${lastCheck.shellUpdateRequired
              ? `<span class="dt-pill dt-pill-err">${zh ? `需安装包 v${escapeHtml(lastCheck.minShellVersion)}` : `Installer v${escapeHtml(lastCheck.minShellVersion)}`}</span>`
              : `<button type="button" class="dt-btn dt-btn-accent" id="desktop-apply-update">${actionLabel}</button>`}
          </div>
          ${notes ? `<ul class="dt-update-notes">${notes}</ul>` : ""}
        </div>`;
    } else if (lastCheck) {
      const okLabel = lastCheck.updateKind === "dev-local"
        ? (zh ? "本地调试" : "Local dev")
        : lastCheck.contentMatch
          ? (zh ? "校验一致" : "Verified")
          : (zh ? "已是最新" : "Up to date");
      statusBadge = `<span class="dt-pill dt-pill-ok">${okLabel}</span>`;
    }

    const heroMeta = lastCheck && sourcesText
      ? (zh ? `来源：${sourcesText}` : `Source: ${sourcesText}`)
      : (zh ? `当前版本 v${info.version}` : `Version v${info.version}`);

    return `
      <div class="dt-hero">
        <div class="dt-hero-main">
          <div class="dt-hero-ver">
            <strong>v${escapeHtml(info.version)}</strong>
            ${statusBadge}
          </div>
          <div class="dt-hero-meta">${escapeHtml(heroMeta)}</div>
        </div>
        <div class="dt-hero-actions">
          ${info.canRollback ? `<button type="button" class="dt-btn" id="desktop-rollback">${zh ? "回退版本" : "Rollback"}</button>` : ""}
          <button type="button" class="dt-btn dt-btn-accent" id="desktop-check-update" ${checking || applying ? "disabled" : ""}>${checking ? (zh ? "检查中…" : "Checking…") : (zh ? "检查更新" : "Check Updates")}</button>
        </div>
      </div>
      ${updateExpand}

      <div class="dt-group">
        <div class="dt-row">
          <div class="dt-row-text">
            <strong>${zh ? "启动时检查更新" : "Check on startup"}</strong>
            <span>${zh ? "后台静默检查新版本" : "Check quietly when launched"}</span>
          </div>
          <button type="button" role="switch" id="desktop-auto-check" class="dt-switch" aria-checked="${s.autoCheckUpdates ? "true" : "false"}">
            <span class="dt-switch-thumb"></span>
          </button>
        </div>
        <div class="dt-row">
          <div class="dt-row-text">
            <strong>${zh ? "更新来源" : "Update mirror"}</strong>
            <span>${zh ? "自动选择较快节点" : "Auto-pick fastest source"}</span>
          </div>
          ${pickerMarkup({
            id: "desktop-update-mirror",
            label: "",
            compact: true,
            value: s.updateMirror || "auto",
            options: [
              { value: "auto", label: zh ? `自动（${regionLabel}）` : `Auto (${regionLabel})` },
              { value: "gitee", label: "Gitee" },
              { value: "hf-mirror", label: "HF-Mirror" },
              { value: "huggingface", label: "Hugging Face" },
              { value: "github", label: "GitHub" },
            ],
          })}
        </div>
      </div>

      <div class="dt-group">
        <div class="dt-row dt-row-stack">
          <div class="dt-row-head">
            <div class="dt-row-text">
              <strong>${zh ? "数据目录" : "Data folder"}</strong>
              <span>${zh ? "工程、记录与模型缓存位置，更新时保留" : "Projects, history & cached models"}</span>
            </div>
            <div class="dt-btn-pair">
              <button type="button" class="dt-btn" id="desktop-copy-data">${pathCopied ? (zh ? "已复制" : "Copied") : (zh ? "复制" : "Copy")}</button>
              <button type="button" class="dt-btn" id="desktop-open-data">${zh ? "打开" : "Open"}</button>
            </div>
          </div>
          <code class="dt-path-code" title="${escapeAttr(info.dataDir)}">${escapeHtml(info.dataDir)}</code>
        </div>
      </div>
    `;
  }

  function renderModelsTab(zh, s) {
    const regionLabel = info.detectedRegion === "cn"
      ? (zh ? "魔搭优先" : "ModelScope CN")
      : (zh ? "HF 优先" : "HF Global");

    const modelList = Object.values(modelsMap);
    const cachedModels = modelList.filter((m) => m.source === "cached" || m.source === "bundled");
    const totalCachedBytes = modelList.reduce((sum, m) => sum + (m.source === "cached" ? (m.localBytes || m.size || 0) : 0), 0);
    const hasCustomMirror = Boolean((s.cnbRepo || "").trim() || (s.customModelBaseUrl || "").trim() || ((s.modelscopeRepo || "").trim() && s.modelscopeRepo !== "LShyP666/Killfield-TAS-models") || s.modelMirror === "custom");

    const rowsHtml = modelList.map((m) => {
      const isDownloading = m.state === "downloading" || m.state === "verifying";
      const pct = isDownloading
        ? Math.min(100, Math.round(((m.downloadedBytes || 0) / Math.max(m.totalBytes || m.size || 1, 1)) * 100))
        : 0;
      let dotClass = "is-idle";
      let statusLabel = zh ? `按需 · ${formatBytes(m.size)}` : `On-demand · ${formatBytes(m.size)}`;
      let actionHtml = `<button type="button" class="dt-btn dt-btn-sm" data-dl-model="${escapeHtml(m.id)}">${zh ? "下载" : "Download"}</button>`;

      if (m.source === "bundled") {
        dotClass = "is-ready";
        statusLabel = zh ? `已内置 · ${formatBytes(m.localBytes || m.size)}` : `Bundled · ${formatBytes(m.localBytes || m.size)}`;
        actionHtml = `<span class="dt-tag-muted">${zh ? "内置" : "Built-in"}</span>`;
      } else if (m.source === "cached") {
        dotClass = "is-ready";
        statusLabel = zh ? `已缓存 · ${formatBytes(m.localBytes || m.size)}` : `Cached · ${formatBytes(m.localBytes || m.size)}`;
        actionHtml = m.deletable
          ? `<button type="button" class="dt-btn dt-btn-sm dt-btn-ghost" data-del-cache="${escapeHtml(m.id)}">${zh ? "清理" : "Remove"}</button>`
          : "";
      } else if (isDownloading) {
        dotClass = "is-busy";
        const spd = formatSpeed(m.speedBps);
        statusLabel = m.state === "verifying"
          ? (zh ? "正在校验 SHA-256…" : "Verifying SHA-256…")
          : `${pct}%${spd ? ` · ${spd}` : ""}${m.mirror ? ` · ${m.mirror}` : ""}`;
        actionHtml = `<button type="button" class="dt-btn dt-btn-sm dt-btn-ghost" data-cancel-dl="${escapeHtml(m.id)}">${zh ? "取消" : "Cancel"}</button>`;
      } else if (m.state === "error") {
        dotClass = "is-err";
        statusLabel = zh ? "下载失败，可重试" : "Download failed";
        actionHtml = `<button type="button" class="dt-btn dt-btn-sm" data-dl-model="${escapeHtml(m.id)}">${zh ? "重试" : "Retry"}</button>`;
      }

      return `
        <div class="dt-model-row">
          <div class="dt-model-left">
            <span class="dt-status-dot ${dotClass}" aria-hidden="true"></span>
            <div class="dt-model-info">
              <strong>${escapeHtml(m.name)}</strong>
              <span>${escapeHtml(statusLabel)}</span>
            </div>
          </div>
          <div class="dt-model-right">${actionHtml}</div>
          ${isDownloading ? `<div class="dt-model-prog"><i style="width:${pct}%"></i></div>` : ""}
        </div>`;
    }).join("");

    return `
      <div class="dt-group">
        <div class="dt-row">
          <div class="dt-row-text">
            <strong>${zh ? "大模型下载源" : "Model download mirror"}</strong>
            <span>${zh ? "国内默认优先魔搭 ModelScope，自动断线续传" : "Auto-picks fastest CDN with resumable downloads"}</span>
          </div>
          ${pickerMarkup({
            id: "desktop-model-mirror",
            label: "",
            compact: true,
            value: s.modelMirror || "auto",
            options: [
              { value: "auto", label: zh ? `自动（${regionLabel}）` : `Auto (${regionLabel})` },
              { value: "modelscope", label: zh ? "魔搭 ModelScope" : "ModelScope" },
              { value: "hf-mirror", label: "hf-mirror.com" },
              { value: "cnb", label: "CNB (cnb.cool)" },
              { value: "huggingface", label: "Hugging Face" },
              { value: "custom", label: zh ? "自定义直链" : "Custom URL" },
            ],
          })}
        </div>
        <div class="dt-row">
          <div class="dt-row-text">
            <strong>${zh ? "国内镜像直连（绕过代理）" : "Bypass proxy for China mirrors"}</strong>
            <span>${zh ? "避免开启海外代理时拖慢魔搭、Gitee 与 hf-mirror" : "Direct connection for ModelScope, Gitee, and hf-mirror"}</span>
          </div>
          <button type="button" role="switch" id="desktop-bypass-proxy" class="dt-switch" aria-checked="${s.bypassProxyForDomestic !== false ? "true" : "false"}">
            <span class="dt-switch-thumb"></span>
          </button>
        </div>
      </div>

      <div class="dt-models-box">
        <div class="dt-models-head">
          <strong>${zh ? "按需大模型缓存" : "On-demand model cache"}</strong>
          <span>${zh ? `就绪 ${cachedModels.length} / ${modelList.length}${totalCachedBytes > 0 ? ` · 占用 ${formatBytes(totalCachedBytes)}` : ""}` : `${cachedModels.length} / ${modelList.length} ready${totalCachedBytes > 0 ? ` · ${formatBytes(totalCachedBytes)}` : ""}`}</span>
        </div>
        <div class="dt-model-list">${rowsHtml}</div>
      </div>

      <div class="dt-adv">
        <button type="button" class="dt-adv-toggle" id="desktop-adv-toggle" aria-expanded="${advancedOpen ? "true" : "false"}">
          <span>${zh ? "高级自定义仓库与直链" : "Advanced custom mirror endpoints"}</span>
          ${hasCustomMirror ? `<span class="dt-pill dt-pill-accent">${zh ? "已自定义" : "Custom"}</span>` : ""}
          <svg class="dt-adv-chevron" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <div class="dt-adv-panel" id="desktop-adv-panel" ${advancedOpen ? "" : "hidden"}>
          <div class="dt-adv-grid">
            <label class="dt-input-field">
              <span>${zh ? "魔搭仓库 ID" : "ModelScope Repo"}</span>
              <input type="text" id="desktop-ms-repo" value="${escapeAttr(s.modelscopeRepo || "")}" placeholder="LShyP666/Killfield-TAS-models">
            </label>
            <label class="dt-input-field">
              <span>${zh ? "CNB 仓库路径（可选）" : "CNB Repo (optional)"}</span>
              <input type="text" id="desktop-cnb-repo" value="${escapeAttr(s.cnbRepo || "")}" placeholder="L_Shy_P/killfield-tas">
            </label>
            <label class="dt-input-field dt-input-wide">
              <span>${zh ? "自定义直链基址（可选）" : "Custom Base URL (optional)"}</span>
              <input type="text" id="desktop-custom-model-url" value="${escapeAttr(s.customModelBaseUrl || "")}" placeholder="https://example.com/killfield">
            </label>
          </div>
          <div class="dt-adv-foot">
            <button type="button" class="dt-btn dt-btn-primary dt-btn-sm" id="desktop-save-custom">${zh ? "保存自定义源" : "Save custom endpoints"}</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderPathsTab(zh, s) {
    const resolved = info.paths || {};
    const items = [
      { key: "videosDir", cat: "videos", title: zh ? "渲染视频导出目录" : "Rendered videos folder", desc: zh ? "渲染完成的 .webm 视频直接保存于此，并提示打开所在位置" : "Rendered .webm videos are saved directly here" },
      { key: "projectsDir", cat: "projects", title: zh ? "工程导出目录" : "Project exports folder", desc: zh ? "下载的 TAS 工程 JSON 文件保存位置" : "Where downloaded TAS project files are saved" },
      { key: "mapsDir", cat: "maps", title: zh ? "地图导出目录" : "Map exports folder", desc: zh ? "导出的自定义地图库文件保存位置" : "Where exported custom map libraries are saved" },
      { key: "draftsDir", cat: "drafts", title: zh ? "草稿与自动保存目录" : "Drafts & autosave folder", desc: zh ? "更改后重启应用生效（现有草稿不会丢失）" : "Takes effect after restart (existing drafts stay safe)" },
      { key: "modelsDir", cat: "models", title: zh ? "按需模型缓存目录" : "On-demand model cache folder", desc: zh ? "存放 T1.0 / T0.5 / R2.1 等大权重文件，立即生效" : "Stores downloaded AI model weights (takes effect immediately)" },
    ];
    return `
      <div class="dt-group">
        ${items.map((item) => {
          const customVal = (s[item.key] || "").trim();
          const curPath = resolved[item.cat] || customVal || info.dataDir || "";
          return `
            <div class="dt-row dt-row-stack">
              <div class="dt-row-head">
                <div class="dt-row-text">
                  <strong>${escapeHtml(item.title)}</strong>
                  <span>${escapeHtml(item.desc)}</span>
                </div>
                <div class="dt-path-actions">
                  ${customVal ? `<button type="button" class="dt-btn dt-btn-sm dt-btn-ghost" data-path-reset="${item.key}">${zh ? "默认" : "Default"}</button>` : ""}
                  <button type="button" class="dt-btn dt-btn-sm" data-path-pick="${item.key}" data-path-cat="${item.cat}" data-path-title="${escapeAttr(item.title)}">${zh ? "选择…" : "Browse…"}</button>
                  <button type="button" class="dt-btn dt-btn-sm" data-path-open="${item.cat}">${zh ? "打开" : "Open"}</button>
                </div>
              </div>
              <input type="text" class="dt-path-input" data-path-input="${item.key}" value="${escapeAttr(curPath)}" placeholder="${escapeAttr(resolved[item.cat] || "")}" spellcheck="false" autocomplete="off">
            </div>`;
        }).join("")}
      </div>
    `;
  }

  function buildFeedbackMarkdown(zh) {
    const kinds = {
      bug: zh ? "Bug 报告" : "Bug report",
      feat: zh ? "功能建议" : "Feature request",
      ux: zh ? "体验问题" : "UX issue",
      other: zh ? "其他" : "Other",
    };
    const kindLabel = kinds[feedbackDraft.kind] || kinds.bug;
    const prefix = `[${feedbackDraft.kind.toUpperCase()}] `;
    const title = `${prefix}${(feedbackDraft.title || "").trim() || (zh ? "问题反馈" : "Feedback")}`;
    const desc = (feedbackDraft.body || "").trim() || (zh ? "（请补充复现步骤或期望效果）" : "(Add repro steps or expected behavior)");
    const sections = [`### ${kindLabel}\n\n${desc}`];
    if (feedbackDraft.includeEnv) {
      const ctx = getFeedbackContext?.() || {};
      const ver = info?.version ? `v${info.version}` : "web";
      const env = info?.desktop ? "Desktop (Tauri)" : "Local / Web";
      const screen = typeof window !== "undefined" ? `${window.innerWidth}×${window.innerHeight}` : "-";
      const ua = typeof navigator !== "undefined" ? navigator.userAgent : "-";
      const envLines = [
        `- Version: \`${ver}\` (${env})`,
        `- Mode: \`${ctx.mode || "-"}\` · Theme: \`${ctx.theme || "-"}\``,
        ctx.controllers?.length ? `- Controllers: \`${ctx.controllers.join(" vs ")}\`` : "",
        ctx.seed != null ? `- Seed: \`${ctx.seed}\`` : "",
        `- Viewport: \`${screen}\``,
        `- UA: \`${ua}\``,
      ].filter(Boolean);
      sections.push(`### Environment\n\n${envLines.join("\n")}`);
    }
    return { title, body: sections.join("\n\n") };
  }

  function renderFeedbackTab(zh) {
    const kinds = [
      { id: "bug", label: zh ? "Bug 报告" : "Bug" },
      { id: "feat", label: zh ? "功能建议" : "Feature" },
      { id: "ux", label: zh ? "体验问题" : "UX" },
      { id: "other", label: zh ? "其他" : "Other" },
    ];
    const envPreview = buildFeedbackMarkdown(zh).body;
    const bodyLen = (feedbackDraft.body || "").length;
    return `
      <div class="dt-group">
        <div class="dt-row dt-row-stack">
          <div class="dt-row-head">
            <div class="dt-row-text">
              <strong>${zh ? "问题类型" : "Category"}</strong>
            </div>
            <button type="button" class="dt-btn dt-btn-sm dt-btn-ghost" id="desktop-fb-clear">${zh ? "清空草稿" : "Clear"}</button>
          </div>
          <div class="dt-fb-kinds" role="group">
            ${kinds.map((k) => `<button type="button" class="dt-btn dt-btn-sm dt-fb-kind" data-fb-kind="${k.id}" aria-pressed="${feedbackDraft.kind === k.id ? "true" : "false"}">${escapeHtml(k.label)}</button>`).join("")}
          </div>
        </div>
        <div class="dt-row dt-row-stack">
          <label class="dt-input-field">
            <span>${zh ? "标题" : "Title"}</span>
            <input type="text" id="desktop-fb-title" maxlength="100" value="${escapeAttr(feedbackDraft.title)}" placeholder="${zh ? "简述问题或建议…" : "Short summary…"}">
          </label>
          <label class="dt-input-field">
            <span class="dt-fb-head"><span>${zh ? "详细描述" : "Description"}</span><span class="dt-fb-counter" id="desktop-fb-counter">${bodyLen} / 2000</span></span>
            <textarea id="desktop-fb-body" class="dt-fb-textarea" rows="4" maxlength="2000" placeholder="${zh ? "复现步骤、实际现象或期望改进…" : "Steps to reproduce, actual vs expected…"}">${escapeHtml(feedbackDraft.body)}</textarea>
          </label>
        </div>
        <div class="dt-row">
          <div class="dt-row-text">
            <strong>${zh ? "附带环境信息" : "Attach environment info"}</strong>
            <span>${zh ? "自动包含版本、模式、当前 AI、窗口尺寸与系统信息" : "Version, mode, active AIs, viewport & OS"}</span>
          </div>
          <button type="button" role="switch" id="desktop-fb-env" class="dt-switch" aria-checked="${feedbackDraft.includeEnv ? "true" : "false"}">
            <span class="dt-switch-thumb"></span>
          </button>
        </div>
        <details class="dt-fb-preview">
          <summary>${zh ? "预览提交的 Markdown 内容" : "Preview generated Markdown"}</summary>
          <pre id="desktop-fb-preview-code">${escapeHtml(envPreview)}</pre>
        </details>
      </div>
      <div class="dt-callout">${zh
        ? "GitHub / Gitee 官方接口不允许完全免账号直发 Issue（客户端内嵌令牌存在安全风险）。点击下方按钮会在系统默认浏览器中预填内容并打开提交页；若内容较长会自动复制到剪贴板防截断。"
        : "GitHub / Gitee do not allow anonymous API issue creation without a server token. Buttons open your browser with a pre-filled Issue (long text is auto-copied to clipboard to prevent URL truncation)."}</div>
      <div class="dt-fb-actions">
        <button type="button" class="dt-btn" id="desktop-fb-copy">${zh ? "复制 Markdown" : "Copy Markdown"}</button>
        <div class="dt-btn-pair">
          <button type="button" class="dt-btn dt-btn-accent" id="desktop-fb-gitee">${zh ? "前往 Gitee 提交" : "Open Gitee Issue"}</button>
          <button type="button" class="dt-btn dt-btn-accent" id="desktop-fb-github">${zh ? "前往 GitHub 提交" : "Open GitHub Issue"}</button>
        </div>
      </div>
    `;
  }

  function renderDialog({ background = false } = {}) {
    const dlg = buildDialog();
    const zh = isZh();
    const webFeedbackOnly = !info;
    if (webFeedbackOnly) activeTab = "feedback";

    dlg.querySelector("#desktop-app-title").textContent = webFeedbackOnly
      ? (zh ? "问题反馈" : "Feedback")
      : (zh ? "更新与设置" : "Updates & Settings");

    const closeBtn = dlg.querySelector(".desktop-dialog-head form button");
    if (closeBtn) closeBtn.setAttribute("aria-label", zh ? "关闭" : "Close");

    const subEl = dlg.querySelector("#desktop-app-subtitle");
    if (subEl) {
      subEl.textContent = info
        ? (info.desktop ? (zh ? "桌面版" : "Desktop") : (zh ? "本地版" : "Local"))
        : (zh ? "网页版" : "Web");
    }

    const tabs = dlg.querySelectorAll(".desktop-tab");
    if (tabs[0]) {
      tabs[0].hidden = webFeedbackOnly;
      tabs[0].textContent = zh ? "更新" : "Updates";
      tabs[0].setAttribute("aria-selected", activeTab === "overview" ? "true" : "false");
    }
    if (tabs[1]) {
      tabs[1].hidden = webFeedbackOnly;
      tabs[1].textContent = zh ? "下载源" : "Sources";
      tabs[1].setAttribute("aria-selected", activeTab === "models" ? "true" : "false");
    }
    if (tabs[2]) {
      tabs[2].hidden = webFeedbackOnly;
      tabs[2].textContent = zh ? "文件路径" : "Paths";
      tabs[2].setAttribute("aria-selected", activeTab === "paths" ? "true" : "false");
    }
    if (tabs[3]) {
      tabs[3].hidden = false;
      tabs[3].textContent = zh ? "反馈" : "Feedback";
      tabs[3].setAttribute("aria-selected", activeTab === "feedback" ? "true" : "false");
    }
    const tabsWrap = dlg.querySelector("#desktop-tabs");
    if (tabsWrap) tabsWrap.hidden = webFeedbackOnly;

    syncToastEl();
    // Never clobber body.innerHTML while the user is typing / composing IME inside Feedback, Paths, or custom mirrors!
    if (background && isDialogEditingProtected()) return;

    const body = dlg.querySelector("#desktop-app-body");
    const s = info?.settings || {};
    body.innerHTML = activeTab === "models" && info
      ? renderModelsTab(zh, s)
      : activeTab === "paths" && info
        ? renderPathsTab(zh, s)
        : activeTab === "feedback"
          ? renderFeedbackTab(zh)
          : (info ? renderOverviewTab(zh, s) : renderFeedbackTab(zh));
    mountPickers(body);
    syncToastEl();

    if (activeTab === "overview") {
      body.querySelector("#desktop-check-update")?.addEventListener("click", () => { checkUpdates({ silent: false }); });
      body.querySelector("#desktop-apply-update")?.addEventListener("click", (ev) => {
        const btn = ev.currentTarget;
        if (!isArmed("apply-update")) {
          armConfirm("apply-update", () => {
            btn.classList.remove("dt-btn-confirm-arm");
            btn.textContent = zh ? "立即更新" : "Update Now";
          });
          btn.classList.add("dt-btn-confirm-arm");
          btn.textContent = zh ? "确认更新并刷新" : "Confirm Update & Reload";
          setToast(zh ? "更新完成后将自动刷新页面，再次点击确认" : "App will reload after updating; click again to confirm", "ok");
          return;
        }
        clearArmedConfirm();
        applyUpdate().catch(() => {});
      });
      body.querySelector("#desktop-rollback")?.addEventListener("click", (ev) => {
        const btn = ev.currentTarget;
        if (!isArmed("rollback")) {
          armConfirm("rollback", () => {
            btn.classList.remove("dt-btn-confirm-arm");
            btn.textContent = zh ? "回退版本" : "Rollback";
          });
          btn.classList.add("dt-btn-confirm-arm");
          btn.textContent = zh ? "确认回退并刷新" : "Confirm Rollback";
          setToast(zh ? "回退版本将刷新页面，再次点击确认" : "Rolling back will reload the app; click again to confirm", "ok");
          return;
        }
        clearArmedConfirm();
        rollbackUpdate().catch(() => {});
      });
      body.querySelector("#desktop-open-data")?.addEventListener("click", () => { openDataDir().catch(() => {}); });
      body.querySelector("#desktop-copy-data")?.addEventListener("click", (ev) => {
        if (!info?.dataDir) return;
        const btn = ev.currentTarget;
        navigator.clipboard?.writeText?.(info.dataDir).then(() => {
          pathCopied = true;
          btn.textContent = zh ? "已复制" : "Copied";
          clearTimeout(pathCopyTimer);
          pathCopyTimer = setTimeout(() => {
            pathCopied = false;
            const curBtn = dialog?.querySelector("#desktop-copy-data");
            if (curBtn) curBtn.textContent = isZh() ? "复制路径" : "Copy Path";
          }, 1800);
        }).catch(() => {});
      });
      body.querySelector("#desktop-auto-check")?.addEventListener("click", (ev) => {
        const cur = ev.currentTarget.getAttribute("aria-checked") === "true";
        saveSettings({ autoCheckUpdates: !cur }).catch((e) => setToast(e?.message || String(e), "err"));
      });
      body.querySelector("#desktop-update-mirror")?.addEventListener("change", (ev) => {
        saveSettings({ updateMirror: ev.currentTarget.value || "auto" }).catch((e) => setToast(e?.message || String(e), "err"));
      });
    } else if (activeTab === "paths") {
      for (const btn of body.querySelectorAll("[data-path-open]")) {
        btn.addEventListener("click", () => {
          openFolder(btn.dataset.pathOpen).catch((e) => setToast(e?.message || String(e), "err"));
        });
      }
      for (const btn of body.querySelectorAll("[data-path-reset]")) {
        btn.addEventListener("click", () => {
          const key = btn.dataset.pathReset;
          saveSettings({ [key]: "" })
            .then(() => refreshInfo())
            .then(() => { setToast(zh ? "已恢复默认目录" : "Restored default folder", "ok"); })
            .catch((e) => setToast(e?.message || String(e), "err"));
        });
      }
      for (const btn of body.querySelectorAll("[data-path-pick]")) {
        btn.addEventListener("click", () => {
          const key = btn.dataset.pathPick;
          const cat = btn.dataset.pathCat;
          const title = btn.dataset.pathTitle || (zh ? "选择文件夹" : "Choose folder");
          pickFolder(cat, title)
            .then((res) => {
              if (!res?.ok || !res.path) return;
              return saveSettings({ [key]: res.path })
                .then(() => refreshInfo())
                .then(() => setToast(zh ? `已设为：${res.path}` : `Updated: ${res.path}`, "ok"));
            })
            .catch((e) => setToast(e?.message || String(e), "err"));
        });
      }
      for (const input of body.querySelectorAll("[data-path-input]")) {
        input.addEventListener("change", () => {
          const key = input.dataset.pathInput;
          const next = input.value.trim();
          const prev = input.defaultValue;
          saveSettings({ [key]: next })
            .then(() => refreshInfo())
            .then(() => {
              input.defaultValue = next;
              setToast(zh ? "目录设置已保存" : "Folder path saved", "ok");
            })
            .catch((e) => {
              input.value = prev;
              setToast(e?.message || String(e), "err");
            });
        });
      }
    } else if (activeTab === "feedback") {
      const updatePreview = () => {
        const pre = body.querySelector("#desktop-fb-preview-code");
        if (pre) pre.textContent = buildFeedbackMarkdown(zh).body;
        const counter = body.querySelector("#desktop-fb-counter");
        if (counter) counter.textContent = `${(feedbackDraft.body || "").length} / 2000`;
      };
      const openIssueFor = async (platform) => {
        if (!(feedbackDraft.title || "").trim() && !(feedbackDraft.body || "").trim()) {
          setToast(zh ? "请先填写问题标题或详细描述" : "Please enter a title or description first", "err");
          body.querySelector("#desktop-fb-title")?.focus();
          return;
        }
        const { title, body: mdBody } = buildFeedbackMarkdown(zh);
        const fullMd = `# ${title}\n\n${mdBody}`;
        let urlBody = mdBody;
        let autoCopied = false;
        if (encodeURIComponent(mdBody).length > MAX_FEEDBACK_URL_BODY_ENCODED) {
          try {
            await navigator.clipboard?.writeText?.(fullMd);
            autoCopied = true;
          } catch { /* ignore */ }
          urlBody = zh
            ? `（内容较长，完整 Markdown 报告${autoCopied ? "已自动复制到剪贴板，请直接 Ctrl+V 粘贴覆盖此处" : "请先点击“复制 Markdown”后粘贴到此处"}）\n\n${mdBody.slice(0, 140)}…`
            : `(Long report: full Markdown ${autoCopied ? "was copied to your clipboard — press Ctrl+V to paste here" : "exceeded URL limit — use Copy Markdown and paste here"})\n\n${mdBody.slice(0, 180)}…`;
        }
        const url = platform === "gitee"
          ? `${GITEE_ISSUES_NEW}?issue[title]=${encodeURIComponent(title)}&issue[description]=${encodeURIComponent(urlBody)}`
          : `${GITHUB_ISSUES_NEW}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(urlBody)}`;
        await openExternalUrl(url);
        setToast(autoCopied
          ? (zh ? "内容较长已自动复制完整 Markdown，已在浏览器打开提交页" : "Full Markdown copied (long URL); opened browser Issue page")
          : (zh ? "已在浏览器打开预填提交页" : "Opened pre-filled Issue page in browser"), "ok");
      };
      for (const btn of body.querySelectorAll("[data-fb-kind]")) {
        btn.addEventListener("click", () => {
          feedbackDraft.kind = btn.dataset.fbKind || "bug";
          persistFeedbackDraft(feedbackDraft);
          for (const other of body.querySelectorAll("[data-fb-kind]")) {
            other.setAttribute("aria-pressed", String(other === btn));
          }
          updatePreview();
        });
      }
      body.querySelector("#desktop-fb-title")?.addEventListener("input", (ev) => {
        feedbackDraft.title = ev.target.value;
        persistFeedbackDraft(feedbackDraft);
      });
      body.querySelector("#desktop-fb-body")?.addEventListener("input", (ev) => {
        feedbackDraft.body = ev.target.value;
        persistFeedbackDraft(feedbackDraft);
        updatePreview();
      });
      body.querySelector("#desktop-fb-env")?.addEventListener("click", (ev) => {
        feedbackDraft.includeEnv = !feedbackDraft.includeEnv;
        persistFeedbackDraft(feedbackDraft);
        ev.currentTarget.setAttribute("aria-checked", String(feedbackDraft.includeEnv));
        updatePreview();
      });
      body.querySelector("#desktop-fb-clear")?.addEventListener("click", () => {
        feedbackDraft = { kind: "bug", title: "", body: "", includeEnv: true };
        persistFeedbackDraft(feedbackDraft);
        renderDialog();
        setToast(zh ? "已清空反馈草稿" : "Draft cleared", "ok");
      });
      body.querySelector("#desktop-fb-copy")?.addEventListener("click", () => {
        const { title, body: mdBody } = buildFeedbackMarkdown(zh);
        navigator.clipboard?.writeText?.(`# ${title}\n\n${mdBody}`).then(() => {
          setToast(zh ? "已复制 Markdown 报告" : "Markdown copied", "ok");
        }).catch(() => {
          setToast(zh ? "复制失败，请手动选中" : "Copy failed", "err");
        });
      });
      body.querySelector("#desktop-fb-github")?.addEventListener("click", () => { openIssueFor("github"); });
      body.querySelector("#desktop-fb-gitee")?.addEventListener("click", () => { openIssueFor("gitee"); });
    } else {
      body.querySelector("#desktop-model-mirror")?.addEventListener("change", (ev) => {
        const val = ev.currentTarget.value || "auto";
        if (val === "custom") advancedOpen = true;
        saveSettings({ modelMirror: val }).catch((e) => setToast(e?.message || String(e), "err"));
      });
      body.querySelector("#desktop-bypass-proxy")?.addEventListener("click", (ev) => {
        const cur = ev.currentTarget.getAttribute("aria-checked") === "true";
        saveSettings({ bypassProxyForDomestic: !cur }).catch((e) => setToast(e?.message || String(e), "err"));
      });
      body.querySelector("#desktop-adv-toggle")?.addEventListener("click", () => {
        advancedOpen = !advancedOpen;
        renderDialog();
      });
      body.querySelector("#desktop-save-custom")?.addEventListener("click", () => {
        saveSettings({
          modelscopeRepo: body.querySelector("#desktop-ms-repo")?.value || "",
          cnbRepo: body.querySelector("#desktop-cnb-repo")?.value || "",
          customModelBaseUrl: body.querySelector("#desktop-custom-model-url")?.value || "",
        }).catch((e) => setToast(e?.message || String(e), "err"));
      });
      for (const delBtn of body.querySelectorAll("[data-del-cache]")) {
        delBtn.addEventListener("click", () => {
          const mid = delBtn.dataset.delCache;
          const armKey = `del-cache:${mid}`;
          if (!isArmed(armKey)) {
            armConfirm(armKey, () => {
              delBtn.classList.remove("dt-btn-confirm-arm");
              delBtn.textContent = zh ? "清理" : "Remove";
            });
            delBtn.classList.add("dt-btn-confirm-arm");
            delBtn.textContent = zh ? "确认清理" : "Confirm";
            setToast(zh ? "清理后再次使用需重新下载，再次点击确认" : "Will require re-downloading; click again to confirm", "ok");
            return;
          }
          clearArmedConfirm();
          deleteCachedModel(mid).catch((e) => setToast(e?.message || String(e), "err"));
        });
      }
      for (const dlBtn of body.querySelectorAll("[data-dl-model]")) {
        dlBtn.addEventListener("click", () => {
          ensureRemoteModelDownloaded(dlBtn.dataset.dlModel).catch((e) => {
            if (e?.name !== "AbortError") setToast(e?.message || String(e), "err");
          });
        });
      }
      for (const cancelBtn of body.querySelectorAll("[data-cancel-dl]")) {
        cancelBtn.addEventListener("click", () => {
          cancelRemoteModelDownload(cancelBtn.dataset.cancelDl).catch(() => {});
        });
      }
    }
  }

  function openDialog() {
    if (!available) return;
    const dlg = buildDialog();
    renderDialog();
    if (!dlg.open) dlg.showModal();
    refreshInfo().catch(() => {});
  }

  function mountDesktopTitlebarChrome() {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const getWin = window.__TAURI__?.window?.getCurrentWindow;
    if (typeof getWin !== "function") return;
    if (document.getElementById("desktop-win-controls")) return;
    const appWin = getWin();
    if (!appWin) return;

    document.documentElement.classList.add("is-desktop-shell");

    const utilities = document.getElementById("viewer-utilities");
    const toolbar = document.querySelector(".viewer-toolbar");
    if (!utilities || !toolbar) return;

    // Enable both native WebView2 app-region (CSS) and Tauri v2 drag-region attribute.
    toolbar.setAttribute("data-tauri-drag-region", "deep");

    // Prepend crisp app icon next to Killfield title in desktop shell mode.
    const brandH1 = toolbar.querySelector("h1");
    if (brandH1 && !brandH1.querySelector(".desktop-brand-icon")) {
      const icon = document.createElement("img");
      icon.className = "desktop-brand-icon";
      icon.src = "assets/brand/favicon-48.png";
      icon.alt = "";
      icon.width = 18;
      icon.height = 18;
      icon.draggable = false;
      brandH1.prepend(icon);
    }

    const controls = document.createElement("div");
    controls.id = "desktop-win-controls";
    controls.className = "desktop-win-controls";
    controls.setAttribute("data-tauri-drag-region", "false");
    controls.innerHTML = `
      <span class="desktop-win-sep" aria-hidden="true"></span>
      <button type="button" class="desktop-win-btn" id="desktop-win-min" aria-label="Minimize" title="最小化">
        <span class="desktop-win-pill"><svg width="10.5" height="10.5" viewBox="0 0 12 12"><line x1="2" y1="6.5" x2="10" y2="6.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg></span>
      </button>
      <button type="button" class="desktop-win-btn" id="desktop-win-max" aria-label="Maximize" title="最大化">
        <span class="desktop-win-pill"><svg width="10" height="10" viewBox="0 0 12 12"><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/></svg></span>
      </button>
      <button type="button" class="desktop-win-btn is-close" id="desktop-win-close" aria-label="Close" title="关闭">
        <span class="desktop-win-pill"><svg width="10" height="10" viewBox="0 0 12 12"><path d="M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></span>
      </button>
    `;
    utilities.append(controls);

    const maxBtn = controls.querySelector("#desktop-win-max");
    const applyMaxIcon = (maximized) => {
      lastMaximized = !!maximized;
      document.documentElement.classList.toggle("is-desktop-maximized", lastMaximized);
      if (!maxBtn) return;
      syncTitlebarLabels();
      maxBtn.innerHTML = lastMaximized
        ? `<span class="desktop-win-pill"><svg width="10" height="10" viewBox="0 0 12 12"><rect x="2.2" y="3.8" width="6" height="6" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M4.2 3.8V2.9a1.1 1.1 0 0 1 1.1-1.1h3.6A1.1 1.1 0 0 1 10 2.9v3.6a1.1 1.1 0 0 1-1.1 1.1h-.7" fill="none" stroke="currentColor" stroke-width="1.25"/></svg></span>`
        : `<span class="desktop-win-pill"><svg width="10" height="10" viewBox="0 0 12 12"><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/></svg></span>`;
    };
    syncTitlebarLabels();

    const syncMaxState = () => {
      appWin.isMaximized().then(applyMaxIcon).catch(() => {});
    };
    syncMaxState();

    const toggleMax = () => {
      appWin.toggleMaximize()
        .then(() => appWin.isMaximized())
        .then(applyMaxIcon)
        .catch(() => {});
    };

    controls.querySelector("#desktop-win-min")?.addEventListener("click", () => {
      appWin.minimize().catch(() => {});
    });
    maxBtn?.addEventListener("click", toggleMax);
    controls.querySelector("#desktop-win-close")?.addEventListener("click", () => {
      appWin.close().catch(() => {});
    });

    // Fallback drag handler in case a host environment does not intercept CSS app-region natively.
    const INTERACTIVE_SEL = 'button, a, input, select, textarea, label, [role="button"], [role="listbox"], [role="option"], .controller-picker, .mode-switch, .theme-toggle, .tas-scrub-track, .desktop-win-controls';
    toolbar.addEventListener("mousedown", (ev) => {
      if (ev.button !== 0) return;
      if (document.documentElement.classList.contains("is-stage-fullscreen")) return;
      if (ev.target?.closest?.(INTERACTIVE_SEL)) return;
      ev.preventDefault();
      if (ev.detail === 2) {
        toggleMax();
      } else {
        appWin.startDragging().catch(() => {});
      }
    });

    let resizeTimer = null;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(syncMaxState, 80);
    });
  }

  async function init() {
    mountDesktopTitlebarChrome();
    const data = await refreshInfo();
    if (!data) return null;
    if (data.desktop) mountDesktopTitlebarChrome();
    button?.addEventListener("click", openDialog);
    if (data.settings?.autoCheckUpdates) {
      setTimeout(() => { checkUpdates({ silent: true }).catch(() => {}); }, 2500);
    }
    return data;
  }

  function openFeedback() {
    activeTab = "feedback";
    const dlg = buildDialog();
    renderDialog();
    if (!dlg.open) dlg.showModal();
  }

  return {
    init,
    isAvailable: () => available,
    getInfo: () => info,
    refreshInfo,
    refreshModelsStatus,
    getRemoteModelInfo,
    ensureRemoteModelDownloaded,
    deleteCachedModel,
    openDialog,
    openFeedback,
    syncToolbarButton,
    openFolder,
    saveExportFile,
    getPaths: () => info?.paths ?? null,
  };
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeAttr(text) {
  return escapeHtml(text).replaceAll("'", "&#39;");
}
