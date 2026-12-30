"""Experimental local desktop app updater and on-demand built-in model downloader.

Pure Python standard library implementation. When running under stripped embedded
Python without `_ssl` (such as `runtime/python.exe`), HTTPS requests automatically
use Windows built-in `curl.exe` (Schannel TLS + HTTP Range resume).
"""
from __future__ import annotations

import concurrent.futures
from datetime import datetime, timezone
import hashlib
import json
import locale
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

try:
    import ssl as _ssl_mod  # noqa: F401
    HAS_PYTHON_SSL = True
except Exception:
    HAS_PYTHON_SSL = False

CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0
LFS_POINTER_PREFIX = b"version https://git-lfs.github.com/spec/v1"
MAX_OVERLAY_FILE_BYTES = 64 * 1024 * 1024

BUILTIN_REMOTE_MODELS: dict[str, dict] = {
    "t10": {
        "id": "t10",
        "name": "T1.0 网络",
        "viewerPath": "assets/t10/kfnet.bin",
        "repoPath": "modified/viewer/assets/t10/kfnet.bin",
        "size": 230994960,
        "sha256": "2f112cc7ab8cdf42b77a78235a52025820bd199662d851ccc3f37b4472422ae9",
    },
    "t08r2": {
        "id": "t08r2",
        "name": "T0.8r2 网络",
        "viewerPath": "assets/t08r2/kfnet.bin",
        "repoPath": "modified/viewer/assets/t08r2/kfnet.bin",
        "size": 130569544,
        "sha256": "7b8760ae71ce4ab98880462c1379fe4bfcaff2da609dc50039134e307d9d0d9a",
    },
    "t05": {
        "id": "t05",
        "name": "T0.5 网络",
        "viewerPath": "assets/t05/kfnet.bin",
        "repoPath": "modified/viewer/assets/t05/kfnet.bin",
        "size": 116345944,
        "sha256": "2c2fe18260c170afda01ebe566146e47538f00696b212f50c0638d2826771936",
    },
    "r21": {
        "id": "r21",
        "name": "R2.1 网络",
        "viewerPath": "assets/r21/kfnet.bin",
        "repoPath": "modified/viewer/assets/r21/kfnet.bin",
        "size": 48828116,
        "sha256": "7b45cc4a86ab43f8beb5330d3679ddc722e24e59e97d53346de0b7375c242140",
    },
    "v71": {
        "id": "v71",
        "name": "V7.1 (9.25B)",
        "viewerPath": "assets/v71.kfv7",
        "repoPath": "modified/viewer/assets/v71.kfv7",
        "size": 23355248,
        "sha256": "db06cc5e056b45ce30756c45011246dae11020982c9f291441d73550888075a3",
    },
}

VIEWER_PATH_TO_MODEL_ID: dict[str, str] = {
    spec["viewerPath"]: model_id for model_id, spec in BUILTIN_REMOTE_MODELS.items()
}

DEFAULT_APP_SETTINGS: dict = {
    "autoCheckUpdates": True,
    "updateMirror": "auto",        # auto | gitee | hf-mirror | huggingface | github | custom
    "modelMirror": "auto",         # auto | modelscope | cnb | hf-mirror | huggingface | custom
    "modelscopeRepo": "LShyP666/Killfield-TAS-models",  # ModelScope China fast mirror
    "cnbRepo": "",                 # e.g. "L_Shy_P/killfield-tas"
    "cnbReleaseTag": "models-v1",
    "customModelBaseUrl": "",
    "customManifestUrl": "",
    "bypassProxyForDomestic": True,
    "videosDir": "",
    "projectsDir": "",
    "draftsDir": "",
    "mapsDir": "",
    "modelsDir": "",
}

DOMESTIC_HOSTS = (
    "gitee.com",
    "hf-mirror.com",
    "modelscope.cn",
    "www.modelscope.cn",
    "cnb.cool",
    "wisemodel.cn",
)


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _parse_semver(value: str) -> tuple[int, ...]:
    parts = []
    for token in str(value or "0.0.0").strip().lstrip("vV").split("."):
        digits = "".join(ch for ch in token if ch.isdigit())
        parts.append(int(digits) if digits else 0)
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts[:4])


def is_newer_version(remote_ver: str, local_ver: str) -> bool:
    return _parse_semver(remote_ver) > _parse_semver(local_ver)


def compute_files_content_hash(files_map: dict[str, dict | str]) -> str:
    """Deterministic SHA-256 over sorted `relPath:sha256` pairs for content identity."""
    h = hashlib.sha256()
    for rel in sorted(files_map):
        entry = files_map[rel]
        digest = str(entry.get("sha256") if isinstance(entry, dict) else entry).lower()
        h.update(f"{rel}:{digest}\n".encode("utf-8"))
    return h.hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def is_lfs_pointer(path: Path) -> bool:
    try:
        st = path.stat()
        if st.st_size == 0 or st.st_size > 512:
            return False
        with path.open("rb") as fh:
            head = fh.read(len(LFS_POINTER_PREFIX))
        return head == LFS_POINTER_PREFIX
    except OSError:
        return False


def _sanitize_viewer_rel(rel: str) -> str:
    norm = str(rel or "").replace("\\", "/").lstrip("/")
    if not norm or norm.startswith("/") or ".." in norm.split("/") or ":" in norm:
        raise ValueError(f"Unsafe relative path: {rel!r}")
    if norm.startswith("modified/viewer/"):
        norm = norm[len("modified/viewer/"):]
    if not norm or ".." in norm.split("/") or norm.startswith("tests/"):
        raise ValueError(f"Unsupported viewer path: {rel!r}")
    return norm


def _is_domestic_url(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return any(host == dom or host.endswith("." + dom) for dom in DOMESTIC_HOSTS)


def _is_local_url(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1") or host.endswith(".local")


def detect_region_preference() -> str:
    """Detect whether the user is likely in mainland China ('cn') or overseas ('global').

    Pure stdlib (no _ssl / ctypes needed). Can be overridden via `KILLFIELD_REGION=cn|global`.
    """
    override = os.environ.get("KILLFIELD_REGION", "").strip().lower()
    if override in ("cn", "china", "zh-cn", "zh_cn", "domestic"):
        return "cn"
    if override in ("global", "intl", "overseas", "en", "us", "eu"):
        return "global"

    try:
        offset_sec = -int(time.timezone)
    except Exception:
        offset_sec = 0

    tz_parts = []
    for name in getattr(time, "tzname", ()) or ():
        if name:
            tz_parts.append(str(name).lower())
    tz_text = " ".join(tz_parts)

    lang_parts = []
    try:
        loc_lang, _ = locale.getlocale()
        if loc_lang:
            lang_parts.append(str(loc_lang).lower())
    except Exception:
        pass
    for env_key in ("LC_ALL", "LC_MESSAGES", "LANG"):
        val = os.environ.get(env_key, "")
        if val:
            lang_parts.append(val.lower())
    lang_text = " ".join(lang_parts)

    non_cn_utc8_hints = (
        "hong kong", "singapore", "taipei", "taiwan", "perth", "australia",
        "malaysia", "kuala lumpur", "manila", "philippine", "macau", "macao",
        "香港", "台北", "新加坡", "澳大利亚",
    )
    cn_tz_hints = (
        "china", "beijing", "shanghai", "chongqing", "urumqi", "中国", "北京", "上海",
    )
    cn_lang_hints = (
        "zh_cn", "zh-cn", "chinese (simplified)", "chinese_china",
        "chinese_people's republic of china", "zh_hans",
    )

    if any(hint in tz_text for hint in cn_tz_hints):
        return "cn"
    if offset_sec == 28800:
        if any(hint in tz_text for hint in non_cn_utc8_hints):
            return "global"
        if "cst" in tz_text or any(hint in lang_text for hint in cn_lang_hints):
            return "cn"
    return "global"


def _find_curl() -> str | None:
    if os.name == "nt":
        sys_curl = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "curl.exe"
        if sys_curl.is_file():
            return str(sys_curl)
    return shutil.which("curl")


def _can_use_urllib(url: str) -> bool:
    scheme = (urllib.parse.urlparse(url).scheme or "").lower()
    if scheme == "http":
        return True
    if scheme == "https":
        return HAS_PYTHON_SSL
    return False


def _looks_like_invalid_probe_body(data: bytes, *, expect_binary: bool) -> bool:
    if not data:
        return True
    head = data[:64]
    if expect_binary and head.startswith(LFS_POINTER_PREFIX):
        return True
    head_l = head.lstrip().lower()
    if head_l.startswith((b"<!doctype", b"<html", b"<?xml")):
        return True
    if expect_binary and head_l.startswith(b"{"):
        if any(tok in head_l for tok in (b'"code"', b'"error"', b'"message"', b'"success"')):
            return True
    return False


def probe_url_latency(
    url: str,
    *,
    timeout: float = 2.5,
    bypass_proxy: bool = False,
    expect_binary: bool = False,
) -> float | None:
    """Probe URL reachability & latency using a tiny 64-byte Range GET.

    Returns latency in seconds on HTTP 200/206 with valid payload header, else None.
    """
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return None
    effective_bypass = bool(bypass_proxy) or _is_local_url(url)
    t0 = time.monotonic()

    if _can_use_urllib(url):
        handlers = [urllib.request.ProxyHandler({})] if effective_bypass else []
        opener = urllib.request.build_opener(*handlers)
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Killfield-TAS-Desktop/0.2",
                "Range": "bytes=0-63",
            },
        )
        try:
            with opener.open(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                if status not in (200, 206):
                    return None
                chunk = resp.read(64)
                if _looks_like_invalid_probe_body(chunk, expect_binary=expect_binary):
                    return None
                return max(0.0001, time.monotonic() - t0)
        except Exception:
            return None

    curl = _find_curl()
    if not curl:
        return None
    t_str = f"{max(1.0, float(timeout)):.1f}"
    cmd = [
        curl,
        "-fsSL",
        "--range", "0-63",
        "--connect-timeout", t_str,
        "--max-time", t_str,
        "-A", "Killfield-TAS-Desktop/0.2",
    ]
    if os.name == "nt":
        cmd.append("--ssl-no-revoke")
    if effective_bypass:
        cmd.extend(["--noproxy", "*"])
    cmd.append(url)
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
            timeout=max(1.5, float(timeout) + 1.0),
            check=False,
        )
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    if _looks_like_invalid_probe_body(proc.stdout[:64], expect_binary=expect_binary):
        return None
    return max(0.0001, time.monotonic() - t0)


def rank_mirrors_auto(
    candidates: list[tuple[str, str]],
    *,
    group: str = "model",
    region: str | None = None,
    bypass_proxy_for_domestic: bool = True,
    probe: bool = True,
    timeout: float = 2.5,
    settle_grace: float = 0.35,
) -> list[tuple[str, str]]:
    """Order mirror candidates using region preference + optional concurrent latency probing."""
    if not candidates:
        return []
    reg = (region or detect_region_preference()).strip().lower()
    if reg not in ("cn", "global"):
        reg = "global"

    if group == "update":
        if reg == "cn":
            rank_map = {"custom": 0, "gitee": 1, "hf-mirror": 2, "huggingface": 3, "github": 4}
        else:
            rank_map = {"custom": 0, "github": 1, "huggingface": 2, "hf-mirror": 3, "gitee": 4}
    else:
        if reg == "cn":
            rank_map = {
                "custom": 0,
                "modelscope": 1,
                "modelscope-resolve": 2,
                "cnb": 3,
                "cnb-raw": 4,
                "hf-mirror": 5,
                "huggingface": 6,
            }
        else:
            rank_map = {
                "custom": 0,
                "huggingface": 1,
                "hf-mirror": 2,
                "modelscope": 3,
                "modelscope-resolve": 4,
                "cnb": 5,
                "cnb-raw": 6,
            }

    base_ordered = [
        item for _, item in sorted(
            enumerate(candidates),
            key=lambda pair: (rank_map.get(pair[1][0], 50), pair[0]),
        )
    ]
    if not probe or len(base_ordered) <= 1:
        return base_ordered

    cond = threading.Condition()
    results: dict[int, float | None] = {}
    first_hit_at: list[float | None] = [None]
    completed = [0]
    expect_binary = (group == "model")

    def _worker(idx: int, url: str) -> None:
        bypass = bool(bypass_proxy_for_domestic) and _is_domestic_url(url)
        lat = probe_url_latency(url, timeout=timeout, bypass_proxy=bypass, expect_binary=expect_binary)
        with cond:
            results[idx] = lat
            completed[0] += 1
            if lat is not None and first_hit_at[0] is None:
                first_hit_at[0] = time.monotonic()
            cond.notify_all()

    start_t = time.monotonic()
    for i, (_, url) in enumerate(base_ordered):
        threading.Thread(target=_worker, args=(i, url), daemon=True).start()

    with cond:
        while completed[0] < len(base_ordered):
            now = time.monotonic()
            if first_hit_at[0] is not None:
                remaining = (first_hit_at[0] + max(0.0, float(settle_grace))) - now
            else:
                remaining = (start_t + max(0.1, float(timeout))) - now
            if remaining <= 0:
                break
            cond.wait(timeout=remaining)
        snapshot = dict(results)

    # Sort reachable mirrors by latency (+20ms regional tie-breaker), then still-pending, then failed.
    reachable = [
        (snapshot[i] + i * 0.02, i, base_ordered[i])
        for i in range(len(base_ordered))
        if snapshot.get(i) is not None
    ]
    reachable.sort(key=lambda row: (row[0], row[1]))
    pending = [base_ordered[i] for i in range(len(base_ordered)) if i not in snapshot]
    failed = [base_ordered[i] for i in range(len(base_ordered)) if i in snapshot and snapshot[i] is None]
    return [row[2] for row in reachable] + pending + failed


def fetch_url_bytes(url: str, *, timeout: float = 15.0, bypass_proxy: bool = False, max_bytes: int = MAX_OVERLAY_FILE_BYTES) -> bytes:
    """Fetch small/medium URL content into memory via urllib or Windows built-in curl.exe."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Unsupported URL scheme: {parsed.scheme}")
    if _can_use_urllib(url):
        handlers = [urllib.request.ProxyHandler({})] if bypass_proxy else []
        opener = urllib.request.build_opener(*handlers)
        req = urllib.request.Request(url, headers={"User-Agent": "Killfield-TAS-Desktop/0.2"})
        with opener.open(req, timeout=timeout) as resp:
            data = resp.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise ValueError(f"Response exceeds {max_bytes} bytes")
            return data

    curl = _find_curl()
    if not curl:
        raise RuntimeError("Neither Python SSL nor curl.exe is available for HTTPS")
    cmd = [
        curl,
        "-fsSL",
        "--connect-timeout", str(max(3, int(timeout))),
        "--max-time", str(max(15, int(timeout * 3))),
        "-A", "Killfield-TAS-Desktop/0.2",
    ]
    if os.name == "nt":
        cmd.append("--ssl-no-revoke")
    if bypass_proxy:
        cmd.extend(["--noproxy", "*"])
    cmd.append(url)
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=CREATE_NO_WINDOW,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip() or f"curl exit {proc.returncode}"
        raise RuntimeError(f"HTTP fetch failed ({url}): {err}")
    if len(proc.stdout) > max_bytes:
        raise ValueError(f"Response exceeds {max_bytes} bytes")
    return proc.stdout


def download_file_resumable(
    url: str,
    part_path: Path,
    *,
    expected_size: int | None = None,
    bypass_proxy: bool = False,
    cancel_event: threading.Event | None = None,
    on_progress=None,
    timeout: float = 20.0,
) -> int:
    """Stream-download URL to `part_path` with HTTP Range resume and live progress callbacks."""
    part_path.parent.mkdir(parents=True, exist_ok=True)
    existing = part_path.stat().st_size if part_path.is_file() else 0
    if expected_size and existing > expected_size:
        part_path.unlink(missing_ok=True)
        existing = 0

    if _can_use_urllib(url):
        handlers = [urllib.request.ProxyHandler({})] if bypass_proxy else []
        opener = urllib.request.build_opener(*handlers)
        headers = {"User-Agent": "Killfield-TAS-Desktop/0.2"}
        mode = "wb"
        if existing > 0:
            headers["Range"] = f"bytes={existing}-"
            mode = "ab"
        req = urllib.request.Request(url, headers=headers)
        with opener.open(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if existing > 0 and status == 200:
                # Server ignored Range; restart cleanly from 0
                mode = "wb"
                existing = 0
            total = expected_size
            cl = resp.headers.get("Content-Length")
            if not total and cl and cl.isdigit():
                total = existing + int(cl)
            written = existing
            last_t = time.monotonic()
            last_b = written
            with part_path.open(mode) as out:
                while True:
                    if cancel_event and cancel_event.is_set():
                        raise InterruptedError("Download cancelled")
                    chunk = resp.read(262144)
                    if not chunk:
                        break
                    out.write(chunk)
                    written += len(chunk)
                    now = time.monotonic()
                    if on_progress and (now - last_t >= 0.2 or (total and written >= total)):
                        dt = max(now - last_t, 0.001)
                        speed = (written - last_b) / dt
                        on_progress(written, total or written, speed)
                        last_t = now
                        last_b = written
            if on_progress:
                on_progress(written, total or written, 0.0)
            return written

    # Fallback to Windows built-in curl.exe (supports HTTPS + Range resume `-C -`)
    curl = _find_curl()
    if not curl:
        raise RuntimeError("Neither Python SSL nor curl.exe is available for HTTPS")
    cmd = [
        curl,
        "-fSL",
        "--connect-timeout", str(max(5, int(timeout))),
        "--retry", "2",
        "--retry-delay", "1",
        "-A", "Killfield-TAS-Desktop/0.2",
        "-C", "-",
        "-o", str(part_path),
    ]
    if os.name == "nt":
        cmd.append("--ssl-no-revoke")
    if bypass_proxy:
        cmd.extend(["--noproxy", "*"])
    cmd.append(url)
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        creationflags=CREATE_NO_WINDOW,
    )
    last_t = time.monotonic()
    last_b = existing
    try:
        while proc.poll() is None:
            if cancel_event and cancel_event.is_set():
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                raise InterruptedError("Download cancelled")
            cur_size = part_path.stat().st_size if part_path.is_file() else 0
            now = time.monotonic()
            if on_progress and (now - last_t >= 0.25):
                dt = max(now - last_t, 0.001)
                speed = max(0.0, (cur_size - last_b) / dt)
                on_progress(cur_size, expected_size or cur_size, speed)
                last_t = now
                last_b = cur_size
            time.sleep(0.15)
        stderr_text = proc.stderr.read().decode("utf-8", errors="replace").strip() if proc.stderr else ""
        if proc.returncode != 0:
            raise RuntimeError(f"curl download failed ({proc.returncode}): {stderr_text or url}")
        final_size = part_path.stat().st_size if part_path.is_file() else 0
        if on_progress:
            on_progress(final_size, expected_size or final_size, 0.0)
        return final_size
    finally:
        if proc.stderr:
            proc.stderr.close()


class AppManager:
    """Manages desktop app metadata, 3-layer file resolution, incremental updates, and model cache."""

    def __init__(
        self,
        app_dir: Path,
        data_dir: Path,
        *,
        desktop: bool = False,
        portable: bool = True,
        shell_version: str | None = None,
    ):
        self.app_dir = Path(app_dir).resolve()
        self.data_dir = Path(data_dir).resolve()
        self.desktop = bool(desktop)
        self.portable = bool(portable)
        self.overlay_dir = self.data_dir / "app-overlay"
        self.overlay_prev_dir = self.data_dir / "app-overlay-prev"
        self.overlay_meta_path = self.overlay_dir / "overlay-meta.json"
        self.builtin_models_dir = self.data_dir / "builtin-models"
        self.settings_path = self.data_dir / "app-settings.json"
        self.builtin_models_dir = self._resolve_dir_from_settings("modelsDir", self.data_dir / "builtin-models")
        self._lock = threading.Lock()

        base_meta = self._read_base_version_meta()
        self.base_version = str(base_meta.get("version") or "0.2.0")
        self.shell_version = str(shell_version or base_meta.get("shellVersion") or self.base_version)
        self.channel = str(base_meta.get("channel") or "experimental")
        self.detected_region = detect_region_preference()
        self._probe_cache: dict[tuple, tuple[float, list[str]]] = {}

        # If base app was upgraded past an older overlay, discard stale overlay automatically.
        self._prune_stale_overlay()

        # Runtime states for async model downloads and incremental updates.
        self._model_tasks: dict[str, dict] = {}
        self._model_cancels: dict[str, threading.Event] = {}
        self._update_state: dict = {
            "state": "idle",
            "progress": 0,
            "completedFiles": 0,
            "totalFiles": 0,
            "downloadedBytes": 0,
            "totalBytes": 0,
            "currentFile": "",
            "error": "",
            "lastCheck": None,
        }

    def _read_base_version_meta(self) -> dict:
        path = self.app_dir / "app-version.json"
        if path.is_file():
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                pass
        return {"version": "0.2.0", "shellVersion": "0.2.0", "channel": "experimental"}

    def _read_overlay_meta(self) -> dict | None:
        if self.overlay_meta_path.is_file():
            try:
                return json.loads(self.overlay_meta_path.read_text(encoding="utf-8"))
            except Exception:
                return None
        return None

    def _read_install_hashes(self) -> dict | None:
        path = self.app_dir / "install-hashes.json"
        if path.is_file():
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                return None
        return None

    def _prune_stale_overlay(self) -> None:
        meta = self._read_overlay_meta()
        if not meta:
            return
        overlay_ver = str(meta.get("version") or "0.0.0")
        if is_newer_version(self.base_version, overlay_ver):
            shutil.rmtree(self.overlay_dir, ignore_errors=True)
            return
        # Also discard redundant same-version overlay when base content hash already matches.
        if _parse_semver(self.base_version) == _parse_semver(overlay_ver):
            base_hashes = self._read_install_hashes()
            overlay_hash = str(meta.get("contentHash") or "").lower()
            base_hash = str((base_hashes or {}).get("contentHash") or "").lower()
            if overlay_hash and base_hash and overlay_hash == base_hash:
                shutil.rmtree(self.overlay_dir, ignore_errors=True)

    @property
    def is_dev_workspace(self) -> bool:
        """True when running directly from a local git source checkout (launch.py)
        rather than an installed or packaged portable release."""
        return (
            self.portable
            and not (self.app_dir / "install-hashes.json").is_file()
            and (self.app_dir / ".git").exists()
        )

    @property
    def active_version(self) -> str:
        meta = self._read_overlay_meta()
        if meta and meta.get("version"):
            return str(meta["version"])
        return self.base_version

    def get_settings(self) -> dict:
        settings = dict(DEFAULT_APP_SETTINGS)
        if self.settings_path.is_file():
            try:
                saved = json.loads(self.settings_path.read_text(encoding="utf-8"))
                if isinstance(saved, dict):
                    for key in DEFAULT_APP_SETTINGS:
                        if key in saved:
                            settings[key] = saved[key]
            except Exception:
                pass
        return settings

    def update_settings(self, patch: dict) -> dict:
        if not isinstance(patch, dict):
            raise ValueError("Settings payload must be an object")
        with self._lock:
            current = self.get_settings()
            for key, default_val in DEFAULT_APP_SETTINGS.items():
                if key not in patch:
                    continue
                val = patch[key]
                if isinstance(default_val, bool):
                    current[key] = bool(val)
                elif isinstance(default_val, str):
                    current[key] = str(val or "").strip()[:512]
            self.data_dir.mkdir(parents=True, exist_ok=True)
            tmp = self.settings_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(current, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            tmp.replace(self.settings_path)
            self.builtin_models_dir = self._resolve_dir_from_settings("modelsDir", self.data_dir / "builtin-models", current)
            self._probe_cache.clear()
            return current

    def _resolve_dir_from_settings(self, key: str, fallback: Path, settings: dict | None = None) -> Path:
        raw = str((settings if settings is not None else self.get_settings()).get(key) or "").strip()
        if not raw:
            return fallback.resolve()
        candidate = Path(raw).expanduser()
        return candidate.resolve() if candidate.is_absolute() else (self.data_dir / candidate).resolve()

    def resolve_paths(self) -> dict[str, str]:
        s = self.get_settings()
        return {
            "data": str(self.data_dir),
            "videos": str(self._resolve_dir_from_settings("videosDir", self.data_dir / "videos", s)),
            "projects": str(self._resolve_dir_from_settings("projectsDir", self.data_dir / "projects", s)),
            "drafts": str(self._resolve_dir_from_settings("draftsDir", self.data_dir / "tas-drafts", s)),
            "maps": str(self._resolve_dir_from_settings("mapsDir", self.data_dir / "maps", s)),
            "models": str(self._resolve_dir_from_settings("modelsDir", self.data_dir / "builtin-models", s)),
        }

    def resolve_category_dir(self, category: str) -> Path:
        paths = self.resolve_paths()
        key = str(category or "data").strip().lower()
        if key not in paths:
            raise ValueError(f"Unknown folder category: {key}")
        return Path(paths[key]).resolve()

    def resolve_viewer_file(self, viewer_rel: str) -> tuple[str, Path | str | None]:
        """Resolve a path relative to `modified/viewer/` across overlay -> model cache -> base."""
        norm = _sanitize_viewer_rel(viewer_rel)
        # 1. Hot-updated overlay
        overlay_candidate = (self.overlay_dir / "modified" / "viewer" / norm).resolve()
        if overlay_candidate.is_file() and str(overlay_candidate).startswith(str(self.overlay_dir.resolve())):
            return ("file", overlay_candidate)

        # 2. Downloaded built-in large model cache
        model_id = VIEWER_PATH_TO_MODEL_ID.get(norm)
        if model_id:
            cached = (self.builtin_models_dir / norm).resolve()
            if cached.is_file() and not is_lfs_pointer(cached):
                return ("file", cached)

        # 3. Base app directory
        base_candidate = (self.app_dir / "modified" / "viewer" / norm).resolve()
        if base_candidate.is_file():
            if model_id and is_lfs_pointer(base_candidate):
                return ("missing_model", model_id)
            return ("file", base_candidate)

        if model_id:
            return ("missing_model", model_id)
        return ("not_found", None)

    def get_model_status(self, model_id: str) -> dict:
        spec = BUILTIN_REMOTE_MODELS[model_id]
        norm = spec["viewerPath"]
        cached = self.builtin_models_dir / norm
        base = self.app_dir / "modified" / "viewer" / norm
        part = cached.with_suffix(cached.suffix + ".part")

        with self._lock:
            task = dict(self._model_tasks.get(model_id, {}))

        source = "missing"
        available = False
        deletable = False
        local_bytes = 0

        if cached.is_file() and not is_lfs_pointer(cached):
            source = "cached"
            available = True
            deletable = True
            local_bytes = cached.stat().st_size
        elif base.is_file() and not is_lfs_pointer(base):
            source = "bundled"
            available = True
            deletable = False
            local_bytes = base.stat().st_size
        elif base.is_file() and is_lfs_pointer(base):
            source = "lfs-pointer"
            available = False

        partial_bytes = part.stat().st_size if part.is_file() else 0
        state = task.get("state") or ("ready" if available else "missing")
        return {
            "id": model_id,
            "name": spec["name"],
            "viewerPath": norm,
            "size": spec["size"],
            "sha256": spec["sha256"],
            "available": available,
            "source": source,
            "deletable": deletable,
            "localBytes": local_bytes,
            "partialBytes": partial_bytes,
            "state": state,
            "downloadedBytes": task.get("downloadedBytes", local_bytes if available else partial_bytes),
            "totalBytes": task.get("totalBytes", spec["size"]),
            "speedBps": task.get("speedBps", 0),
            "mirror": task.get("mirror", ""),
            "error": task.get("error", ""),
        }

    def list_models_status(self) -> dict[str, dict]:
        return {mid: self.get_model_status(mid) for mid in BUILTIN_REMOTE_MODELS}

    def _apply_auto_ranking(
        self,
        group: str,
        candidates: list[tuple[str, str]],
        settings: dict,
        *,
        probe: bool = False,
    ) -> list[tuple[str, str]]:
        if not candidates:
            return []
        bypass_dom = bool(settings.get("bypassProxyForDomestic", True))
        if not probe or len(candidates) <= 1:
            return rank_mirrors_auto(
                candidates,
                group=group,
                region=self.detected_region,
                bypass_proxy_for_domestic=bypass_dom,
                probe=False,
            )

        cache_key = (group, self.detected_region, bypass_dom, tuple(name for name, _ in candidates))
        now = time.monotonic()
        with self._lock:
            cached = self._probe_cache.get(cache_key)
        if cached and (now - cached[0] < 600.0):
            order = {name: idx for idx, name in enumerate(cached[1])}
            return [
                item for _, item in sorted(
                    enumerate(candidates),
                    key=lambda pair: (order.get(pair[1][0], 999), pair[0]),
                )
            ]

        ranked = rank_mirrors_auto(
            candidates,
            group=group,
            region=self.detected_region,
            bypass_proxy_for_domestic=bypass_dom,
            probe=True,
        )
        with self._lock:
            self._probe_cache[cache_key] = (time.monotonic(), [name for name, _ in ranked])
        return ranked

    def build_model_mirror_urls(
        self,
        model_id: str,
        settings: dict,
        mirror_override: str | None = None,
        *,
        probe: bool = False,
    ) -> list[tuple[str, str]]:
        spec = BUILTIN_REMOTE_MODELS[model_id]
        vp = spec["viewerPath"]
        rp = spec["repoPath"]
        preferred = (mirror_override or settings.get("modelMirror") or "auto").strip().lower()
        candidates: list[tuple[str, str]] = []

        custom_base = str(settings.get("customModelBaseUrl") or "").strip().rstrip("/")
        if custom_base:
            candidates.append(("custom", f"{custom_base}/{vp}"))

        ms_repo = str(settings.get("modelscopeRepo") or "").strip().strip("/")
        if ms_repo:
            q = urllib.parse.quote(vp, safe="/")
            candidates.append(("modelscope", f"https://www.modelscope.cn/api/v1/models/{ms_repo}/repo?Revision=master&FilePath={q}"))
            candidates.append(("modelscope-resolve", f"https://modelscope.cn/models/{ms_repo}/resolve/master/{vp}"))

        cnb_repo = str(settings.get("cnbRepo") or "").strip().strip("/")
        cnb_tag = str(settings.get("cnbReleaseTag") or "models-v1").strip()
        if cnb_repo:
            fname = Path(vp).name
            candidates.append(("cnb", f"https://cnb.cool/{cnb_repo}/-/releases/download/{cnb_tag}/{model_id}-{fname}"))
            candidates.append(("cnb-raw", f"https://cnb.cool/{cnb_repo}/-/git/raw/main/{rp}"))

        # Zero-config built-in mirrors (already live today!)
        candidates.append(("hf-mirror", f"https://hf-mirror.com/spaces/L-Shy-P/Killfield-TAS/resolve/main/{vp}"))
        candidates.append(("huggingface", f"https://huggingface.co/spaces/L-Shy-P/Killfield-TAS/resolve/main/{vp}"))

        if preferred and preferred != "auto":
            prioritized = [item for item in candidates if item[0] == preferred or item[0].startswith(preferred)]
            rest = [item for item in candidates if item not in prioritized]
            return prioritized + self._apply_auto_ranking("model", rest, settings, probe=False)
        return self._apply_auto_ranking("model", candidates, settings, probe=probe)

    def start_model_download(self, model_id: str, mirror_override: str | None = None) -> dict:
        if model_id not in BUILTIN_REMOTE_MODELS:
            raise ValueError(f"Unknown built-in remote model: {model_id}")
        status = self.get_model_status(model_id)
        if status["available"]:
            return status

        with self._lock:
            existing_task = self._model_tasks.get(model_id)
            if existing_task and existing_task.get("state") in ("downloading", "verifying"):
                return self.get_model_status(model_id)
            cancel_ev = threading.Event()
            self._model_cancels[model_id] = cancel_ev
            spec = BUILTIN_REMOTE_MODELS[model_id]
            self._model_tasks[model_id] = {
                "state": "downloading",
                "downloadedBytes": status["partialBytes"],
                "totalBytes": spec["size"],
                "speedBps": 0,
                "mirror": "",
                "error": "",
            }

        thread = threading.Thread(
            target=self._run_model_download,
            args=(model_id, mirror_override, cancel_ev),
            daemon=True,
        )
        thread.start()
        return self.get_model_status(model_id)

    def _run_model_download(self, model_id: str, mirror_override: str | None, cancel_ev: threading.Event) -> None:
        spec = BUILTIN_REMOTE_MODELS[model_id]
        settings = self.get_settings()
        urls = self.build_model_mirror_urls(model_id, settings, mirror_override, probe=True)
        target = self.builtin_models_dir / spec["viewerPath"]
        part = target.with_suffix(target.suffix + ".part")
        last_error = "No download mirror configured"

        for mirror_name, url in urls:
            if cancel_ev.is_set():
                break
            bypass = bool(settings.get("bypassProxyForDomestic", True)) and _is_domestic_url(url)
            with self._lock:
                self._model_tasks[model_id].update({"state": "downloading", "mirror": mirror_name, "error": ""})

            def _progress(done: int, total: int, speed: float, _m=mirror_name) -> None:
                with self._lock:
                    self._model_tasks[model_id].update({
                        "state": "downloading",
                        "downloadedBytes": done,
                        "totalBytes": total or spec["size"],
                        "speedBps": int(speed),
                        "mirror": _m,
                    })

            try:
                download_file_resumable(
                    url,
                    part,
                    expected_size=spec["size"],
                    bypass_proxy=bypass,
                    cancel_event=cancel_ev,
                    on_progress=_progress,
                )
                with self._lock:
                    self._model_tasks[model_id].update({"state": "verifying", "speedBps": 0})
                digest = sha256_file(part)
                if digest.lower() != spec["sha256"].lower():
                    part.unlink(missing_ok=True)
                    raise ValueError(f"SHA-256 mismatch (got {digest[:12]}, expected {spec['sha256'][:12]})")
                target.parent.mkdir(parents=True, exist_ok=True)
                part.replace(target)
                with self._lock:
                    self._model_tasks[model_id].update({
                        "state": "ready",
                        "downloadedBytes": spec["size"],
                        "totalBytes": spec["size"],
                        "speedBps": 0,
                        "mirror": mirror_name,
                        "error": "",
                    })
                return
            except InterruptedError:
                with self._lock:
                    self._model_tasks[model_id].update({"state": "cancelled", "speedBps": 0, "error": ""})
                return
            except Exception as exc:
                last_error = f"[{mirror_name}] {exc}"
                continue

        with self._lock:
            state = "cancelled" if cancel_ev.is_set() else "error"
            self._model_tasks[model_id].update({
                "state": state,
                "speedBps": 0,
                "error": "" if state == "cancelled" else last_error,
            })

    def cancel_model_download(self, model_id: str) -> dict:
        if model_id not in BUILTIN_REMOTE_MODELS:
            raise ValueError(f"Unknown built-in remote model: {model_id}")
        with self._lock:
            ev = self._model_cancels.get(model_id)
            if ev:
                ev.set()
            if model_id in self._model_tasks and self._model_tasks[model_id].get("state") in ("downloading", "verifying"):
                self._model_tasks[model_id]["state"] = "cancelled"
                self._model_tasks[model_id]["speedBps"] = 0
        return self.get_model_status(model_id)

    def delete_cached_model(self, model_id: str) -> dict:
        if model_id not in BUILTIN_REMOTE_MODELS:
            raise ValueError(f"Unknown built-in remote model: {model_id}")
        self.cancel_model_download(model_id)
        spec = BUILTIN_REMOTE_MODELS[model_id]
        cached = self.builtin_models_dir / spec["viewerPath"]
        part = cached.with_suffix(cached.suffix + ".part")
        cached.unlink(missing_ok=True)
        part.unlink(missing_ok=True)
        with self._lock:
            self._model_tasks.pop(model_id, None)
        return self.get_model_status(model_id)

    def build_manifest_urls(
        self,
        settings: dict,
        manifest_override: str | None = None,
        *,
        probe: bool = False,
    ) -> list[tuple[str, str]]:
        if manifest_override:
            return [("custom", manifest_override.strip())]
        preferred = (settings.get("updateMirror") or "auto").strip().lower()
        candidates: list[tuple[str, str]] = []
        custom = str(settings.get("customManifestUrl") or "").strip()
        if custom:
            candidates.append(("custom", custom))
        candidates.extend([
            ("gitee", "https://gitee.com/L_Shy_P/killfield-tas/raw/main/release-manifest.json"),
            ("gitee", "https://gitee.com/L_Shy_P/killfield-tas/raw/main/desktop/release-manifest.json"),
            ("hf-mirror", "https://hf-mirror.com/spaces/L-Shy-P/Killfield-TAS/resolve/main/release-manifest.json"),
            ("huggingface", "https://huggingface.co/spaces/L-Shy-P/Killfield-TAS/resolve/main/release-manifest.json"),
            ("github", "https://raw.githubusercontent.com/L-Shy-P/Killfield-TAS/main/release-manifest.json"),
            ("github", "https://raw.githubusercontent.com/L-Shy-P/Killfield-TAS/main/desktop/release-manifest.json"),
        ])
        if preferred and preferred != "auto":
            prioritized = [item for item in candidates if item[0] == preferred]
            rest = [item for item in candidates if item not in prioritized]
            return prioritized + self._apply_auto_ranking("update", rest, settings, probe=False)
        return self._apply_auto_ranking("update", candidates, settings, probe=probe)

    def _effective_viewer_sha256(self, viewer_rel: str) -> str | None:
        kind, target = self.resolve_viewer_file(viewer_rel)
        if kind == "file" and isinstance(target, Path) and target.is_file():
            return sha256_file(target)
        return None

    def _fetch_manifest(self, manifest_override: str | None = None) -> tuple[str, str, dict]:
        settings = self.get_settings()
        urls = self.build_manifest_urls(settings, manifest_override, probe=not bool(manifest_override))
        errors = []
        for mirror_name, url in urls:
            bypass = bool(settings.get("bypassProxyForDomestic", True)) and _is_domestic_url(url)
            try:
                raw = fetch_url_bytes(url, timeout=10.0, bypass_proxy=bypass, max_bytes=4 * 1024 * 1024)
                manifest = json.loads(raw.decode("utf-8"))
                if not isinstance(manifest, dict) or not isinstance(manifest.get("files"), dict):
                    raise ValueError("Invalid release-manifest.json format")
                return mirror_name, url, manifest
            except Exception as exc:
                errors.append(f"{mirror_name}: {exc}")
        raise RuntimeError("All update mirrors failed: " + " | ".join(errors))

    def _resolve_manifest_file_url(self, mirror_name: str, manifest_url: str, manifest: dict, viewer_rel: str) -> str:
        # Allow manifest to specify explicit fileBaseUrls per mirror or derive from manifest_url parent
        bases = manifest.get("fileBaseUrls") if isinstance(manifest.get("fileBaseUrls"), dict) else {}
        if mirror_name in bases and isinstance(bases[mirror_name], str) and bases[mirror_name].strip():
            return bases[mirror_name].rstrip("/") + "/" + viewer_rel
        # Derive relative to manifest URL directory
        parsed = urllib.parse.urlparse(manifest_url)
        parent_dir = parsed.path.rsplit("/", 1)[0]
        # Repo-root manifests (Gitee/GitHub) place viewer files under modified/viewer/
        if mirror_name in ("gitee", "github") and not parent_dir.endswith("/modified/viewer"):
            prefix = f"{parsed.scheme}://{parsed.netloc}{parent_dir}/modified/viewer"
        else:
            prefix = f"{parsed.scheme}://{parsed.netloc}{parent_dir}"
        return f"{prefix.rstrip('/')}/{viewer_rel}"

    def check_update(self, manifest_override: str | None = None) -> dict:
        mirror_name, manifest_url, manifest = self._fetch_manifest(manifest_override)
        remote_version = str(manifest.get("version") or "0.0.0")
        min_shell = str(manifest.get("minShellVersion") or "0.0.0")
        shell_required = is_newer_version(min_shell, self.shell_version)

        changed_files = []
        effective_hashes: dict[str, str] = {}
        remote_hashes: dict[str, str] = {}
        total_delta_bytes = 0
        files_map = manifest.get("files", {})
        for raw_rel, entry in files_map.items():
            if not isinstance(entry, dict) or not entry.get("sha256"):
                continue
            viewer_rel = _sanitize_viewer_rel(raw_rel)
            # Never hot-overlay huge built-in model binaries; those use on-demand model downloader
            if viewer_rel in VIEWER_PATH_TO_MODEL_ID:
                continue
            expected_sha = str(entry["sha256"]).lower()
            expected_size = int(entry.get("size") or 0)
            local_sha = self._effective_viewer_sha256(viewer_rel)
            remote_hashes[viewer_rel] = expected_sha
            effective_hashes[viewer_rel] = (local_sha or "missing").lower()
            if local_sha != expected_sha:
                changed_files.append({
                    "path": viewer_rel,
                    "sha256": expected_sha,
                    "size": expected_size,
                    "url": str(entry.get("url") or self._resolve_manifest_file_url(mirror_name, manifest_url, manifest, viewer_rel)),
                })
                total_delta_bytes += expected_size

        remote_content_hash = str(manifest.get("contentHash") or compute_files_content_hash(remote_hashes)).lower()
        local_content_hash = compute_files_content_hash(effective_hashes)
        content_match = (len(changed_files) == 0)
        remote_sem = _parse_semver(remote_version)
        local_sem = _parse_semver(self.active_version)

        if shell_required:
            has_update = True
            update_kind = "shell-required"
        elif remote_sem > local_sem and len(changed_files) > 0:
            has_update = True
            update_kind = "upgrade"
        elif manifest_override and len(changed_files) > 0:
            has_update = True
            update_kind = "content-diff"
        elif remote_sem == local_sem and len(changed_files) > 0:
            if self.is_dev_workspace:
                has_update = False
                update_kind = "dev-local"
            else:
                has_update = True
                update_kind = "content-diff"
        elif remote_sem < local_sem:
            has_update = False
            update_kind = "ahead"
        else:
            has_update = False
            update_kind = "up-to-date"
        mirror_labels = {
            "gitee": "Gitee",
            "github": "GitHub",
            "huggingface": "Hugging Face",
            "hf-mirror": "HF-Mirror",
            "custom": "Custom",
        }
        sources: list[str] = [mirror_labels.get(mirror_name, mirror_name)]
        if not manifest_override:
            settings = self.get_settings()
            other_urls = [
                (m, u) for m, u in self.build_manifest_urls(settings, None, probe=False)
                if m != mirror_name
            ]
            seen_mirrors = {mirror_name}
            unique_others = []
            for m, u in other_urls:
                if m not in seen_mirrors:
                    seen_mirrors.add(m)
                    unique_others.append((m, u))
            def _probe_same_ver(item: tuple[str, str]) -> str | None:
                m, u = item
                bypass = bool(settings.get("bypassProxyForDomestic", True)) and _is_domestic_url(u)
                try:
                    raw = fetch_url_bytes(u, timeout=3.5, bypass_proxy=bypass, max_bytes=1024 * 1024)
                    data = json.loads(raw.decode("utf-8"))
                    if isinstance(data, dict) and str(data.get("version") or "") == remote_version:
                        return mirror_labels.get(m, m)
                except Exception:
                    return None
                return None
            if unique_others:
                with concurrent.futures.ThreadPoolExecutor(max_workers=len(unique_others)) as pool:
                    for label in pool.map(_probe_same_ver, unique_others):
                        if label and label not in sources:
                            sources.append(label)

        result = {
            "checkedAt": _utc_now(),
            "mirror": mirror_name,
            "mirrorLabel": mirror_labels.get(mirror_name, mirror_name),
            "sources": sources,
            "manifestUrl": manifest_url,
            "currentVersion": self.active_version,
            "baseVersion": self.base_version,
            "shellVersion": self.shell_version,
            "remoteVersion": remote_version,
            "minShellVersion": min_shell,
            "shellUpdateRequired": shell_required,
            "hasUpdate": has_update,
            "updateKind": update_kind,
            "isDevWorkspace": self.is_dev_workspace,
            "contentMatch": content_match,
            "localContentHash": local_content_hash,
            "remoteContentHash": remote_content_hash,
            "changedCount": len(changed_files),
            "deltaBytes": total_delta_bytes,
            "changedFiles": changed_files,
            "changelog": manifest.get("changelog") or [],
            "installerUrls": manifest.get("installerUrls") or {},
        }
        with self._lock:
            self._update_state["lastCheck"] = result
        return result

    def apply_update(self, manifest_override: str | None = None) -> dict:
        with self._lock:
            if self._update_state.get("state") == "updating":
                return dict(self._update_state)
            self._update_state.update({
                "state": "updating",
                "progress": 0,
                "completedFiles": 0,
                "totalFiles": 0,
                "downloadedBytes": 0,
                "totalBytes": 0,
                "currentFile": "",
                "error": "",
            })
        try:
            check = self.check_update(manifest_override)
            if check["shellUpdateRequired"]:
                raise RuntimeError(f"需要更新桌面端壳至 v{check['minShellVersion']}（当前 v{self.shell_version}）")
            changed = check["changedFiles"]
            if not changed:
                with self._lock:
                    self._update_state.update({"state": "up-to-date", "progress": 100})
                return {"status": "up-to-date", "version": self.active_version, "changedCount": 0, "deltaBytes": 0}

            total_bytes = sum(int(item["size"] or 0) for item in changed)
            with self._lock:
                self._update_state.update({
                    "totalFiles": len(changed),
                    "totalBytes": total_bytes,
                })

            staging_root = self.data_dir / f"app-overlay-staging-{uuid.uuid4().hex[:8]}"
            staging_viewer = staging_root / "modified" / "viewer"
            staging_viewer.mkdir(parents=True, exist_ok=True)
            settings = self.get_settings()

            try:
                # Copy existing overlay files first so earlier delta updates stay intact
                existing_viewer = self.overlay_dir / "modified" / "viewer"
                if existing_viewer.is_dir():
                    shutil.copytree(existing_viewer, staging_viewer, dirs_exist_ok=True)

                downloaded_bytes = 0
                for idx, item in enumerate(changed):
                    rel = _sanitize_viewer_rel(item["path"])
                    url = item["url"]
                    expected_sha = item["sha256"].lower()
                    bypass = bool(settings.get("bypassProxyForDomestic", True)) and _is_domestic_url(url)
                    with self._lock:
                        self._update_state.update({
                            "currentFile": rel,
                            "completedFiles": idx,
                            "downloadedBytes": downloaded_bytes,
                            "progress": int((idx / max(len(changed), 1)) * 90),
                        })
                    data = fetch_url_bytes(url, timeout=20.0, bypass_proxy=bypass, max_bytes=MAX_OVERLAY_FILE_BYTES)
                    actual_sha = hashlib.sha256(data).hexdigest().lower()
                    if actual_sha != expected_sha:
                        raise ValueError(f"SHA-256 mismatch for {rel}: got {actual_sha[:12]}, expected {expected_sha[:12]}")
                    dest = (staging_viewer / rel).resolve()
                    if not str(dest).startswith(str(staging_viewer.resolve())):
                        raise ValueError(f"Staging escape blocked: {rel}")
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(data)
                    downloaded_bytes += len(data)

                meta = {
                    "version": check["remoteVersion"],
                    "baseVersion": self.base_version,
                    "contentHash": check.get("remoteContentHash", ""),
                    "appliedAt": _utc_now(),
                    "mirror": check["mirror"],
                    "changedCount": len(changed),
                    "deltaBytes": downloaded_bytes,
                    "changelog": check["changelog"],
                }
                (staging_root / "overlay-meta.json").write_text(
                    json.dumps(meta, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )

                # Atomic swap with rollback backup
                with self._lock:
                    if self.overlay_prev_dir.exists():
                        shutil.rmtree(self.overlay_prev_dir, ignore_errors=True)
                    if self.overlay_dir.exists():
                        self.overlay_dir.replace(self.overlay_prev_dir)
                    staging_root.replace(self.overlay_dir)
                    self._update_state.update({
                        "state": "applied",
                        "progress": 100,
                        "completedFiles": len(changed),
                        "downloadedBytes": downloaded_bytes,
                        "currentFile": "",
                        "error": "",
                    })
                return {
                    "status": "applied",
                    "version": check["remoteVersion"],
                    "changedCount": len(changed),
                    "deltaBytes": downloaded_bytes,
                    "reloadRequired": True,
                }
            finally:
                if staging_root.exists():
                    shutil.rmtree(staging_root, ignore_errors=True)
        except Exception as exc:
            with self._lock:
                self._update_state.update({"state": "error", "error": str(exc), "currentFile": ""})
            raise

    def rollback_update(self) -> dict:
        with self._lock:
            had_overlay = self.overlay_dir.exists()
            had_prev = self.overlay_prev_dir.exists()
            if not had_overlay and not had_prev:
                return {"status": "noop", "version": self.active_version}
            if had_overlay:
                shutil.rmtree(self.overlay_dir, ignore_errors=True)
            if had_prev:
                self.overlay_prev_dir.replace(self.overlay_dir)
            self._update_state.update({"state": "rolled-back", "error": "", "progress": 0})
            return {"status": "rolled-back", "version": self.active_version, "reloadRequired": True}

    def get_info(self) -> dict:
        overlay_meta = self._read_overlay_meta()
        with self._lock:
            upd = dict(self._update_state)
        return {
            "desktop": self.desktop,
            "portable": self.portable,
            "isDevWorkspace": self.is_dev_workspace,
            "version": self.active_version,
            "baseVersion": self.base_version,
            "shellVersion": self.shell_version,
            "channel": self.channel,
            "appDir": str(self.app_dir),
            "dataDir": str(self.data_dir),
            "paths": self.resolve_paths(),
            "hasOverlay": bool(overlay_meta),
            "overlayMeta": overlay_meta,
            "canRollback": self.overlay_dir.exists() or self.overlay_prev_dir.exists(),
            "httpsTransport": "python-ssl" if HAS_PYTHON_SSL else ("curl" if _find_curl() else "none"),
            "detectedRegion": self.detected_region,
            "settings": self.get_settings(),
            "models": self.list_models_status(),
            "updateState": upd,
        }


def open_folder_in_os(path: Path, select_file: bool = False) -> None:
    target = Path(path).resolve()
    if select_file and target.exists() and target.is_file():
        if os.name == "nt":
            subprocess.Popen(["explorer.exe", f"/select,{target}"])
            return
        target = target.parent
    target.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        os.startfile(str(target))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(target)])
    else:
        subprocess.Popen(["xdg-open", str(target)])


def pick_folder_in_os(initial_dir: Path | None = None, title: str = "选择文件夹") -> str | None:
    if os.name != "nt":
        return None
    init_str = str(Path(initial_dir).resolve()).replace("'", "''") if initial_dir else ""
    title_str = str(title or "选择文件夹").replace("'", "''")
    script = (
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
        "Add-Type -AssemblyName System.Windows.Forms; "
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog; "
        f"$d.Description = '{title_str}'; "
        "$d.ShowNewFolderButton = $true; "
        + (f"if (Test-Path '{init_str}') {{ $d.SelectedPath = '{init_str}' }}; " if init_str else "")
        + "$res = $d.ShowDialog(); "
        "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }"
    )
    proc = subprocess.run(
        ["powershell.exe", "-NoProfile", "-STA", "-Command", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
        creationflags=CREATE_NO_WINDOW,
    )
    chosen = (proc.stdout or "").strip()
    return chosen if proc.returncode == 0 and chosen else None
