(function () {
  "use strict";

  const isZh = (navigator.language || "zh").toLowerCase().startsWith("zh");
  const T = isZh ? {
    ver: (v, need) => `版本 ${v} · 约 ${need}`,
    upgradeVer: (cur, next, n) => n > 0 ? `已安装 ${cur} · 将更新至 ${next}（${n} 个文件变更，保留存档）` : `已安装 ${cur} · 将更新至 ${next}（保留存档与模型）`,
    sameVer: (v) => `已安装当前版本 ${v}（哈希校验一致）`,
    sameDiffVer: (v, n) => `已安装 ${v}，但有 ${n} 个文件内容与安装包不同`,
    newerVer: (cur, pkg, n) => n > 0 ? `已安装更新版本 ${cur}（安装包 ${pkg} · ${n} 个文件不同）` : `已安装更新版本 ${cur}（校验一致）`,
    installNow: "立即安装",
    upgradeNow: "更新",
    repairNow: "更新 / 修复",
    launchExisting: "直接启动",
    reinstallNow: "重新安装",
    downgradeNow: (v) => `覆盖安装 ${v}`,
    customOpen: "自定义安装",
    customClose: "收起选项",
    pathLabel: "安装路径",
    browse: "更改",
    desk: "桌面图标",
    menu: "开始菜单",
    port: "便携模式",
    free: (s) => `可用 ${s}`,
    low: (s) => `空间不足 (${s})`,
    badPath: "路径无效",
    installing: "正在安装 Killfield TAS",
    reinstalling: "正在重新安装 Killfield TAS",
    uninstalling: "正在卸载 Killfield TAS",
    stageExtract: "正在释放运行环境…",
    stageViewer: "正在写入程序文件…",
    stageFinalize: "正在创建快捷方式…",
    stageUninstall: "正在移除程序文件…",
    done: "安装完成",
    reinstallDone: "重新安装完成",
    doneSub: "Killfield TAS 已安装就绪",
    uninstDone: "卸载完成",
    uninstKept: "已保留你的工程存档与模型缓存",
    uninstRemoved: "程序与用户数据已全部移除",
    launch: "立即启动",
    finish: "完成",
    openDir: "打开安装目录",
    uninstTitle: "卸载 Killfield TAS",
    rmData: "同时删除工程存档与已下载模型",
    cancel: "取消",
    confirmUninst: "确认卸载",
    errTitle: "操作未能完成",
    close: "关闭",
    retry: "重试",
  } : {
    ver: (v, need) => `Version ${v} · ~${need}`,
    upgradeVer: (cur, next, n) => n > 0 ? `v${cur} installed · Update to ${next} (${n} files changed)` : `v${cur} installed · Update to ${next} (data kept)`,
    sameVer: (v) => `Current version ${v} is already installed (SHA-256 verified)`,
    sameDiffVer: (v, n) => `v${v} installed, but ${n} file(s) differ from this installer`,
    newerVer: (cur, pkg, n) => n > 0 ? `Newer v${cur} installed (installer: ${pkg}, ${n} files differ)` : `Newer v${cur} is installed (verified)`,
    installNow: "Install",
    upgradeNow: "Update",
    repairNow: "Update / Repair",
    launchExisting: "Launch existing",
    reinstallNow: "Reinstall",
    downgradeNow: (v) => `Install ${v} anyway`,
    customOpen: "Custom options",
    customClose: "Hide options",
    pathLabel: "Location",
    browse: "Browse",
    desk: "Desktop",
    menu: "Start Menu",
    port: "Portable",
    free: (s) => `${s} free`,
    low: (s) => `Low space (${s})`,
    badPath: "Invalid path",
    installing: "Installing Killfield TAS",
    reinstalling: "Reinstalling Killfield TAS",
    uninstalling: "Uninstalling Killfield TAS",
    stageExtract: "Extracting runtime…",
    stageViewer: "Writing app files…",
    stageFinalize: "Creating shortcuts…",
    stageUninstall: "Removing files…",
    done: "Installed",
    reinstallDone: "Reinstalled",
    doneSub: "Killfield TAS is ready to launch",
    uninstDone: "Uninstalled",
    uninstKept: "Your projects and model cache were preserved",
    uninstRemoved: "App files and user data were removed",
    launch: "Launch Now",
    finish: "Done",
    openDir: "Open install folder",
    uninstTitle: "Uninstall Killfield TAS",
    rmData: "Also delete projects and cached models",
    cancel: "Cancel",
    confirmUninst: "Uninstall",
    errTitle: "Operation Failed",
    close: "Close",
    retry: "Retry",
  };

  const tauriInvoke = window.__TAURI__?.core?.invoke;
  const tauriListen = window.__TAURI__?.event?.listen;
  const isTauri = typeof tauriInvoke === "function";

  let ctx = {
    mode: "install",
    version: "0.2.4",
    defaultInstallDir: "C:\\Users\\L_Shy_P user\\AppData\\Local\\Killfield TAS",
    defaultDataDir: "C:\\Users\\L_Shy_P user\\AppData\\Local\\Killfield TAS\\userdata",
    existingVersion: null,
    existingContentHash: null,
    packageContentHash: null,
    contentMatch: false,
    changedFilesCount: 0,
    requiredBytes: 57 * 1024 * 1024,
    freeBytes: 44.2 * 1024 ** 3,
    totalFiles: 118,
  };
  let installRelation = "fresh";
  let busy = false;
  let customOpen = false;
  let lastResult = null;
  let spaceTimer = null;

  const $ = (id) => document.getElementById(id);

  function compareVersions(a, b) {
    const norm = (v) => String(v || "").trim().replace(/^[vV]/, "");
    const sa = norm(a);
    const sb = norm(b);
    if (!sa || !sb) return 0;
    const pa = sa.split(".").map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
    const pb = sb.split(".").map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
    if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) {
      return sa === sb ? 0 : sa < sb ? -1 : 1;
    }
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const da = pa[i] ?? 0;
      const db = pb[i] ?? 0;
      if (da < db) return -1;
      if (da > db) return 1;
    }
    return 0;
  }

  function resolveInstallRelation(existingVer, pkgVer, contentMatch) {
    if (!existingVer) return "fresh";
    const cmp = compareVersions(existingVer, pkgVer);
    if (cmp < 0) return "upgrade";
    if (cmp === 0) return contentMatch ? "same" : "same-diff";
    return "newer";
  }

  function fmtBytes(n) {
    const b = Math.max(0, Number(n) || 0);
    if (b >= 1024 ** 3) return (b / (1024 ** 3)).toFixed(1) + " GB";
    if (b >= 1024 ** 2) return (b / (1024 ** 2)).toFixed(1) + " MB";
    if (b >= 1024) return (b / 1024).toFixed(0) + " KB";
    return b + " B";
  }

  function setHeight(h) {
    if (isTauri) tauriInvoke("win_set_height", { height: h }).catch(() => {});
  }

  function showScreen(id) {
    document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("is-active", s.id === id));
    if (id !== "view-config" && customOpen) {
      customOpen = false;
      $("custom-tray").inert = true;
      setHeight(310);
    }
  }

  function syncLabels() {
    document.documentElement.lang = isZh ? "zh-CN" : "en";
    $("lbl-path").textContent = T.pathLabel;
    $("btn-browse").textContent = T.browse;
    $("lbl-desk").textContent = T.desk;
    $("lbl-menu").textContent = T.menu;
    $("lbl-port").textContent = T.port;
    $("uninst-heading").textContent = T.uninstTitle;
    $("lbl-rmdata").textContent = T.rmData;
    $("btn-uninst-cancel").textContent = T.cancel;
    $("btn-uninst-go").textContent = T.confirmUninst;
    $("err-heading").textContent = T.errTitle;
    $("btn-err-close").textContent = T.close;
    $("btn-err-retry").textContent = T.retry;
    $("btn-open-install").textContent = T.openDir;
    $("btn-launch").textContent = T.launch;
    $("btn-finish-close").textContent = T.finish;
    $("custom-label").textContent = customOpen ? T.customClose : T.customOpen;
    $("custom-arrow").textContent = customOpen ? "▴" : "▾";
  }

  function syncState() {
    const need = fmtBytes(ctx.requiredBytes || 57 * 1024 * 1024);
    const pkgVer = ctx.version || "0.2.5";
    const changed = Math.max(0, Number(ctx.changedFilesCount) || 0);
    installRelation = resolveInstallRelation(ctx.existingVersion, pkgVer, Boolean(ctx.contentMatch));
    const stage = $("view-config")?.querySelector(".center-stage");
    const primaryBtn = $("btn-install");
    const reinstallBtn = $("btn-reinstall");
    stage?.classList.toggle("is-same-version", installRelation === "same");
    stage?.classList.toggle("is-newer-version", installRelation === "newer");

    if (installRelation === "upgrade") {
      $("config-sub").textContent = T.upgradeVer(ctx.existingVersion, pkgVer, changed);
      primaryBtn.textContent = T.upgradeNow;
      reinstallBtn.hidden = true;
    } else if (installRelation === "same") {
      $("config-sub").textContent = T.sameVer(ctx.existingVersion);
      primaryBtn.textContent = T.launch;
      reinstallBtn.textContent = T.reinstallNow;
      reinstallBtn.hidden = false;
    } else if (installRelation === "same-diff") {
      $("config-sub").textContent = T.sameDiffVer(ctx.existingVersion, changed);
      primaryBtn.textContent = T.repairNow;
      reinstallBtn.textContent = T.launchExisting;
      reinstallBtn.hidden = false;
    } else if (installRelation === "newer") {
      $("config-sub").textContent = T.newerVer(ctx.existingVersion, pkgVer, changed);
      primaryBtn.textContent = T.launch;
      reinstallBtn.textContent = T.downgradeNow(pkgVer);
      reinstallBtn.hidden = false;
    } else {
      $("config-sub").textContent = T.ver(pkgVer, need);
      primaryBtn.textContent = T.installNow;
      reinstallBtn.hidden = true;
    }

    const p = ($("install-path").value || "").trim();
    const disk = $("disk-meta");
    const canLaunchExisting = installRelation === "same" || installRelation === "newer";
    if (!p || p.length < 4 || !/^[a-zA-Z]:[\\/]/.test(p)) {
      disk.textContent = T.badPath;
      disk.classList.add("is-warn");
      primaryBtn.disabled = true;
      reinstallBtn.disabled = true;
    } else if (ctx.freeBytes !== null && ctx.freeBytes < (ctx.requiredBytes || 57 * 1024 * 1024) + 16 * 1024 * 1024) {
      disk.textContent = T.low(fmtBytes(ctx.freeBytes));
      disk.classList.add("is-warn");
      primaryBtn.disabled = canLaunchExisting ? busy : true;
      reinstallBtn.disabled = true;
    } else {
      disk.textContent = ctx.freeBytes !== null ? T.free(fmtBytes(ctx.freeBytes)) : "";
      disk.classList.remove("is-warn");
      primaryBtn.disabled = busy;
      reinstallBtn.disabled = busy;
    }
  }

  async function inspectPath(pathStr) {
    if (!isTauri) { syncState(); return; }
    try {
      const info = await tauriInvoke("inspect_target_dir", { path: pathStr });
      ctx.freeBytes = typeof info.freeBytes === "number" ? info.freeBytes : null;
      ctx.existingVersion = info.existingVersion || null;
      ctx.existingContentHash = info.existingContentHash || null;
      ctx.packageContentHash = info.packageContentHash || ctx.packageContentHash;
      ctx.contentMatch = Boolean(info.contentMatch);
      ctx.changedFilesCount = Number(info.changedFilesCount) || 0;
    } catch {}
    syncState();
  }

  function applyProgress(p) {
    const pct = Math.max(0, Math.min(100, Math.round(p.percent || 0)));
    $("bar-fill").style.width = pct + "%";
    $("progress-pct").textContent = pct + "%";
    if (p.stageKey && T[p.stageKey]) $("progress-stage").textContent = T[p.stageKey];
  }

  async function launchInstalledApp(installDir) {
    if (!isTauri) return;
    try {
      await tauriInvoke("launch_installed_app", { installDir });
    } catch {}
    tauriInvoke("win_close").catch(() => {});
  }

  async function runInstall(relation = installRelation) {
    if (busy) return;
    const installDir = ($("install-path").value || "").trim();
    if (!installDir) return;
    busy = true;
    const isReinstall = relation === "same";
    $("progress-heading").textContent = isReinstall ? T.reinstalling : T.installing;
    applyProgress({ percent: 2, stageKey: "stageExtract" });
    showScreen("view-progress");

    const options = {
      installDir,
      createDesktopShortcut: $("opt-desktop").checked,
      createStartMenuShortcut: $("opt-startmenu").checked,
      portableMode: $("opt-portable").checked,
    };

    try {
      let res;
      if (isTauri) {
        res = await tauriInvoke("start_install", { options });
      } else {
        for (let i = 1; i <= 20; i++) {
          await new Promise((r) => setTimeout(r, 35));
          applyProgress({ percent: i * 5, stageKey: i < 12 ? "stageExtract" : i < 18 ? "stageViewer" : "stageFinalize" });
        }
        res = { installDir };
      }
      lastResult = res;
      busy = false;
      $("done-heading").textContent = isReinstall ? T.reinstallDone : T.done;
      $("done-sub").textContent = T.doneSub;
      $("btn-launch").hidden = false;
      $("btn-finish-close").hidden = true;
      $("btn-open-install").hidden = false;
      showScreen("view-done");
    } catch (err) {
      busy = false;
      $("error-detail").textContent = String(err?.message || err || "Unknown error");
      showScreen("view-error");
    }
  }

  async function runUninstall() {
    if (busy) return;
    busy = true;
    const removeUserData = $("opt-remove-data").checked;
    $("progress-heading").textContent = T.uninstalling;
    applyProgress({ percent: 25, stageKey: "stageUninstall" });
    showScreen("view-progress");
    try {
      if (isTauri) {
        await tauriInvoke("start_uninstall", { removeUserData });
      } else {
        await new Promise((r) => setTimeout(r, 500));
        applyProgress({ percent: 100, stageKey: "stageUninstall" });
      }
      busy = false;
      $("done-heading").textContent = T.uninstDone;
      $("done-sub").textContent = removeUserData ? T.uninstRemoved : T.uninstKept;
      $("btn-launch").hidden = true;
      $("btn-finish-close").hidden = false;
      $("btn-open-install").hidden = true;
      showScreen("view-done");
    } catch (err) {
      busy = false;
      $("error-detail").textContent = String(err?.message || err || "Unknown error");
      showScreen("view-error");
    }
  }

  function wire() {
    $("btn-min").addEventListener("click", () => isTauri && tauriInvoke("win_minimize").catch(() => {}));
    $("btn-close").addEventListener("click", () => !busy && isTauri && tauriInvoke("win_close").catch(() => {}));
    $("btn-custom").addEventListener("click", () => {
      customOpen = !customOpen;
      $("custom-tray").inert = !customOpen;
      $("custom-label").textContent = customOpen ? T.customClose : T.customOpen;
      $("custom-arrow").textContent = customOpen ? "▴" : "▾";
      setHeight(customOpen ? 404 : 310);
    });
    $("btn-browse").addEventListener("click", async () => {
      if (!isTauri) return;
      try {
        const picked = await tauriInvoke("pick_install_dir", { current: ($("install-path").value || "").trim() });
        if (picked) {
          $("install-path").value = picked;
          await inspectPath(picked);
        }
      } catch {}
    });
    $("install-path").addEventListener("input", () => {
      syncState();
      clearTimeout(spaceTimer);
      spaceTimer = setTimeout(() => inspectPath(($("install-path").value || "").trim()), 200);
    });
    $("btn-install").addEventListener("click", () => {
      if (installRelation === "same" || installRelation === "newer") {
        launchInstalledApp(($("install-path").value || "").trim());
      } else {
        runInstall(installRelation);
      }
    });
    $("btn-reinstall").addEventListener("click", () => {
      if (installRelation === "same-diff") {
        launchInstalledApp(($("install-path").value || "").trim());
      } else {
        runInstall(installRelation);
      }
    });
    $("btn-uninst-go").addEventListener("click", runUninstall);
    $("btn-uninst-cancel").addEventListener("click", () => isTauri && tauriInvoke("win_close").catch(() => {}));
    $("btn-finish-close").addEventListener("click", () => isTauri && tauriInvoke("win_close").catch(() => {}));
    $("btn-launch").addEventListener("click", () => {
      launchInstalledApp(lastResult?.installDir || ($("install-path").value || "").trim());
    });
    $("btn-open-install").addEventListener("click", () => {
      if (isTauri) {
        tauriInvoke("open_folder", { path: lastResult?.installDir || ($("install-path").value || "").trim() }).catch(() => {});
      }
    });
    $("btn-err-close").addEventListener("click", () => isTauri && tauriInvoke("win_close").catch(() => {}));
    $("btn-err-retry").addEventListener("click", () => showScreen(ctx.mode === "uninstall" ? "view-uninstall" : "view-config"));

    document.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !isTauri) return;
      if (e.target.closest("button, input, label, a")) return;
      if (e.target.closest("[data-tauri-drag-region]")) {
        tauriInvoke("win_start_drag").catch(() => {});
      }
    });
  }

  async function init() {
    wire();
    if (isTauri && typeof tauriListen === "function") {
      try { await tauriListen("installer-progress", (ev) => ev?.payload && applyProgress(ev.payload)); } catch {}
    }
    if (isTauri) {
      try {
        ctx = { ...ctx, ...(await tauriInvoke("get_installer_context")) };
      } catch (err) {
        $("error-detail").textContent = String(err?.message || err);
        syncLabels();
        showScreen("view-error");
        return;
      }
    } else {
      const q = new URLSearchParams(window.location.search);
      if (q.get("preview") === "uninstall") ctx.mode = "uninstall";
      if (q.get("existing")) ctx.existingVersion = q.get("existing");
      if (q.get("custom") === "1") {
        customOpen = true;
        $("custom-tray").inert = false;
      }
    }
    $("install-path").value = ctx.defaultInstallDir || "";
    syncLabels();
    syncState();
    showScreen(ctx.mode === "uninstall" ? "view-uninstall" : "view-config");
  }

  init();
})();
