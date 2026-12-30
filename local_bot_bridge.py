"""Generic local subprocess bridge for out-of-browser AI runtimes (e.g. PyTorch/CUDA).

Discovers optional local runtimes placed under `<models_dir>/local-bots/<id>/bridge.json`.
When no local bridge manifests exist, this module stays completely inert with zero overhead.
"""
from __future__ import annotations

import atexit
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import threading
import time

BRIDGE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,100}$")
BRIDGE_MAGIC = 0x4B464252  # "KFBR"
BRIDGE_API_PREFIX = "/api/models/bridge"
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0
MAX_RESPONSE_BYTES = 16 * 1024 * 1024
MAX_REQUEST_BYTES = 64 * 1024 * 1024


def _read_exact(stream, size: int) -> bytes:
    buf = bytearray()
    while len(buf) < size:
        chunk = stream.read(size - len(buf))
        if not chunk:
            raise EOFError("Bridge worker closed stdout unexpectedly")
        buf.extend(chunk)
    return bytes(buf)


def _write_frame(stream, payload: bytes) -> None:
    stream.write(struct.pack("<I", len(payload)))
    stream.write(payload)
    stream.flush()


def _read_frame(stream) -> bytes:
    header = _read_exact(stream, 4)
    (size,) = struct.unpack("<I", header)
    if size == 0 or size > MAX_RESPONSE_BYTES:
        raise RuntimeError(f"Invalid bridge frame size: {size}")
    return _read_exact(stream, size)


def _has_site_package_hint(exe: str, module_name: str) -> bool:
    """Fast filesystem pre-check to skip Pythons that clearly lack heavy packages like torch."""
    try:
        py_dir = Path(exe).resolve().parent
    except OSError:
        return True
    candidates = [
        py_dir / "Lib" / "site-packages" / module_name,
        py_dir / "Lib" / "site-packages" / f"{module_name}.py",
        py_dir.parent / "Lib" / "site-packages" / module_name,
    ]
    if any(p.exists() for p in candidates):
        return True
    # Only skip if Lib/site-packages exists and does not contain module_name (avoid false skips on non-standard layouts).
    if (py_dir / "Lib" / "site-packages").is_dir() or (py_dir.parent / "Lib" / "site-packages").is_dir():
        return False
    return True


def _probe_python(exe: str, modules: tuple[str, ...]) -> tuple[bool, bool]:
    """Return (has_all_modules, has_cuda) for a candidate Python executable."""
    if not exe or not Path(exe).is_file():
        return False, False
    if os.name == "nt":
        for m in modules:
            if m in ("torch", "numpy") and not _has_site_package_hint(exe, m):
                return False, False
    check = (
        "import importlib, sys\n"
        f"mods = {list(modules)!r}\n"
        "for m in mods:\n"
        "    importlib.import_module(m)\n"
        "cuda = False\n"
        "if 'torch' in mods:\n"
        "    import torch\n"
        "    cuda = bool(torch.cuda.is_available())\n"
        "print('OK', 'CUDA' if cuda else 'CPU')\n"
    )
    try:
        res = subprocess.run(
            [exe, "-B", "-c", check],
            capture_output=True,
            text=True,
            timeout=45,
            creationflags=CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return False, False
    if res.returncode != 0:
        return False, False
    out = (res.stdout or "").strip().splitlines()
    if not out or not out[-1].startswith("OK "):
        return False, False
    return True, ("CUDA" in out[-1])


def _candidate_pythons(preferred: list[str] | None = None) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []

    def add(path_str: str | None) -> None:
        if not path_str:
            return
        try:
            p = str(Path(path_str).resolve())
        except OSError:
            return
        key = p.lower() if os.name == "nt" else p
        if key not in seen and Path(p).is_file():
            seen.add(key)
            ordered.append(p)

    for item in preferred or []:
        add(item)
    add(os.environ.get("KILLFIELD_BRIDGE_PYTHON"))
    add(sys.executable)

    if os.name == "nt":
        try:
            res = subprocess.run(
                ["py", "-0p"],
                capture_output=True,
                text=True,
                timeout=5,
                creationflags=CREATE_NO_WINDOW,
            )
            if res.returncode == 0:
                for line in res.stdout.splitlines():
                    m = re.search(r"([A-Za-z]:\\[^\r\n]+?python\.exe)\b", line, re.I)
                    if m:
                        add(m.group(1).strip())
        except (OSError, subprocess.SubprocessError):
            pass
        local_app = os.environ.get("LOCALAPPDATA", "")
        if local_app:
            py_root = Path(local_app) / "Programs" / "Python"
            if py_root.is_dir():
                for sub in sorted(py_root.iterdir(), reverse=True):
                    add(str(sub / "python.exe"))
        for name in ("python", "python3"):
            add(shutil.which(name))
    else:
        for name in ("python3", "python"):
            add(shutil.which(name))
    return ordered


class _BridgeWorker:
    def __init__(self, model_id: str, manifest: dict, model_dir: Path, python_exe: str):
        self.model_id = model_id
        self.manifest = manifest
        self.model_dir = model_dir
        self.python_exe = python_exe
        self.lock = threading.Lock()
        self.proc: subprocess.Popen | None = None
        self.info: dict = {}
        self.stderr_tail: list[str] = []
        self._stderr_thread: threading.Thread | None = None

    @property
    def alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def _drain_stderr(self, pipe) -> None:
        try:
            for raw in iter(pipe.readline, b""):
                line = raw.decode("utf-8", "replace").rstrip()
                if line:
                    self.stderr_tail.append(line)
                    if len(self.stderr_tail) > 40:
                        del self.stderr_tail[:10]
        except OSError:
            pass

    def start_locked(self) -> dict:
        if self.alive and self.info.get("ready"):
            return self.info
        self.stop_locked()
        adapter_rel = str(self.manifest.get("adapter") or "adapter.py")
        adapter_path = (self.model_dir / adapter_rel).resolve()
        if not adapter_path.is_relative_to(self.model_dir) or not adapter_path.is_file():
            raise FileNotFoundError(f"Missing bridge adapter: {adapter_rel}")
        self.stderr_tail.clear()
        env = os.environ.copy()
        env.setdefault("PYTHONUNBUFFERED", "1")
        env.setdefault("PYTHONIOENCODING", "utf-8")
        proc = subprocess.Popen(
            [self.python_exe, "-B", str(adapter_path)],
            cwd=str(self.model_dir),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            creationflags=CREATE_NO_WINDOW,
        )
        self.proc = proc
        self._stderr_thread = threading.Thread(
            target=self._drain_stderr,
            args=(proc.stderr,),
            daemon=True,
            name=f"bridge-stderr-{self.model_id}",
        )
        self._stderr_thread.start()
        try:
            raw = _read_frame(proc.stdout)
            handshake = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            tail = " | ".join(self.stderr_tail[-6:])
            self.stop_locked()
            raise RuntimeError(f"Bridge startup failed ({self.model_id}): {exc}" + (f" [{tail}]" if tail else "")) from exc
        if not isinstance(handshake, dict) or not handshake.get("ready"):
            err = handshake.get("error") if isinstance(handshake, dict) else "Handshake failed"
            tail = " | ".join(self.stderr_tail[-6:])
            self.stop_locked()
            raise RuntimeError(f"{err}" + (f" [{tail}]" if tail else ""))
        self.info = handshake
        return handshake

    def step_locked(self, payload: bytes) -> dict:
        if not self.alive:
            self.start_locked()
        assert self.proc is not None and self.proc.stdin is not None and self.proc.stdout is not None
        try:
            _write_frame(self.proc.stdin, payload)
            raw = _read_frame(self.proc.stdout)
            data = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            tail = " | ".join(self.stderr_tail[-6:])
            self.stop_locked()
            raise RuntimeError(f"Bridge step failed ({self.model_id}): {exc}" + (f" [{tail}]" if tail else "")) from exc
        if not isinstance(data, dict):
            raise RuntimeError("Invalid bridge step response")
        if data.get("error"):
            raise RuntimeError(str(data["error"]))
        return data

    def stop_locked(self) -> None:
        proc = self.proc
        self.proc = None
        self.info = {}
        if proc is None:
            return
        try:
            if proc.poll() is None and proc.stdin is not None:
                try:
                    _write_frame(proc.stdin, b"QUIT")
                except OSError:
                    pass
                try:
                    proc.stdin.close()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    proc.terminate()
                    try:
                        proc.wait(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        proc.kill()
        except OSError:
            pass
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass


class LocalBotBridge:
    """Manages discovery and lifecycle of local subprocess-backed AI models."""

    def __init__(self, models_dir: Path):
        self.models_dir = Path(models_dir).resolve()
        self.root = self.models_dir / "local-bots"
        self._lock = threading.Lock()
        self._workers: dict[str, _BridgeWorker] = {}
        self._python_cache: dict[tuple[str, ...], str] = {}
        atexit.register(self.close_all)

    def _model_dir(self, model_id: str) -> Path:
        if not isinstance(model_id, str) or not BRIDGE_ID_RE.fullmatch(model_id):
            raise ValueError("Invalid local bridge model ID")
        target = (self.root / model_id).resolve()
        if not target.is_relative_to(self.root) or target == self.root:
            raise ValueError("Invalid local bridge model path")
        return target

    def _read_manifest(self, model_dir: Path) -> dict | None:
        manifest_path = model_dir / "bridge.json"
        if not manifest_path.is_file():
            return None
        try:
            raw = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(raw, dict):
            return None
        model_id = str(raw.get("id") or model_dir.name).strip()
        if not BRIDGE_ID_RE.fullmatch(model_id) or model_id != model_dir.name:
            return None
        adapter_rel = str(raw.get("adapter") or "adapter.py")
        adapter_path = (model_dir / adapter_rel).resolve()
        if not adapter_path.is_relative_to(model_dir) or not adapter_path.is_file():
            return None
        size_bytes = raw.get("bytes")
        if not isinstance(size_bytes, int) or size_bytes <= 0:
            wf = raw.get("weightFile")
            if isinstance(wf, str) and wf:
                wp = (model_dir / wf).resolve()
                if wp.is_relative_to(model_dir) and wp.is_file():
                    size_bytes = wp.stat().st_size
        return {
            "id": model_id,
            "name": str(raw.get("name") or model_id)[:60],
            "nameZh": str(raw.get("nameZh") or raw.get("name") or model_id)[:60],
            "nameEn": str(raw.get("nameEn") or raw.get("name") or model_id)[:60],
            "kind": "local-bridge",
            "storage": "local-bridge",
            "arch": str(raw.get("arch") or "Local Bridge"),
            "archEn": str(raw.get("archEn") or raw.get("arch") or "Local Bridge"),
            "bytes": int(size_bytes) if isinstance(size_bytes, int) and size_bytes > 0 else 0,
            "parameterCount": raw.get("parameterCount"),
            "parameterEstimate": raw.get("parameterEstimate"),
            "pinTop": bool(raw.get("pinTop", False)),
            "pinOrder": int(raw.get("pinOrder", 0)) if isinstance(raw.get("pinOrder"), (int, float)) else 0,
            "hasLogits": bool(raw.get("hasLogits", False)),
            "hasEval": bool(raw.get("hasEval", False)),
            "tas": raw.get("tas", True) is not False,
            "fingerprint": str(raw.get("fingerprint") or f"local-bridge-v1/{model_id}"),
            "bridgeUrl": f"{BRIDGE_API_PREFIX}/{model_id}",
            "adapter": adapter_rel,
            "python": raw.get("python"),
            "requirements": list(raw.get("requirements") or ["torch", "numpy"]),
            "createdAt": str(raw.get("createdAt") or ""),
        }

    def has_model(self, model_id: str) -> bool:
        try:
            d = self._model_dir(model_id)
        except ValueError:
            return False
        return self._read_manifest(d) is not None

    def list_models(self) -> list[dict]:
        if not self.root.is_dir():
            return []
        items: list[dict] = []
        with self._lock:
            workers = dict(self._workers)
        for entry in sorted(self.root.iterdir()):
            if not entry.is_dir() or entry.name.startswith("."):
                continue
            meta = self._read_manifest(entry)
            if not meta:
                continue
            worker = workers.get(meta["id"])
            loaded = bool(worker and worker.alive and worker.info.get("ready"))
            public_meta = {
                k: v for k, v in meta.items()
                if k not in ("adapter", "python", "requirements")
            }
            public_meta["loaded"] = loaded
            if loaded and worker:
                public_meta["device"] = worker.info.get("device")
                public_meta["slots"] = worker.info.get("slots", 4)
            items.append(public_meta)
        items.sort(key=lambda m: (0 if m.get("pinTop") else 1, m.get("pinOrder", 0), m.get("name", "")))
        return items

    def _resolve_python(self, manifest: dict) -> str:
        reqs = tuple(str(x) for x in (manifest.get("requirements") or ["torch", "numpy"]))
        preferred = []
        raw_py = manifest.get("python")
        if isinstance(raw_py, str) and raw_py.strip():
            preferred.append(raw_py.strip())
        elif isinstance(raw_py, list):
            preferred.extend(str(x).strip() for x in raw_py if str(x).strip())

        cache_key = (tuple(preferred), reqs)
        with self._lock:
            cached = self._python_cache.get(cache_key)
        if cached and Path(cached).is_file():
            return cached

        best_cpu: str | None = None
        for exe in _candidate_pythons(preferred):
            ok, has_cuda = _probe_python(exe, reqs)
            if ok:
                if has_cuda or "torch" not in reqs:
                    with self._lock:
                        self._python_cache[cache_key] = exe
                    return exe
                if best_cpu is None:
                    best_cpu = exe
        if best_cpu:
            with self._lock:
                self._python_cache[cache_key] = best_cpu
            return best_cpu
        raise RuntimeError(
            f"未找到满足依赖 ({', '.join(reqs)}) 的 Python 运行环境；"
            "请在系统安装对应依赖或设置 KILLFIELD_BRIDGE_PYTHON。"
        )

    def _get_worker(self, model_id: str) -> _BridgeWorker:
        model_dir = self._model_dir(model_id)
        manifest = self._read_manifest(model_dir)
        if manifest is None:
            raise FileNotFoundError(model_id)
        with self._lock:
            worker = self._workers.get(model_id)
            if worker is not None:
                return worker
        python_exe = self._resolve_python(manifest)
        with self._lock:
            worker = self._workers.get(model_id)
            if worker is None:
                worker = _BridgeWorker(model_id, manifest, model_dir, python_exe)
                self._workers[model_id] = worker
            return worker

    def status(self, model_id: str) -> dict:
        model_dir = self._model_dir(model_id)
        manifest = self._read_manifest(model_dir)
        if manifest is None:
            raise FileNotFoundError(model_id)
        with self._lock:
            worker = self._workers.get(model_id)
        loaded = bool(worker and worker.alive and worker.info.get("ready"))
        return {
            "id": model_id,
            "loaded": loaded,
            "device": worker.info.get("device") if loaded and worker else None,
            "slots": worker.info.get("slots", 4) if loaded and worker else None,
        }

    def load(self, model_id: str) -> dict:
        worker = self._get_worker(model_id)
        with worker.lock:
            info = worker.start_locked()
        return {
            "ok": True,
            "id": model_id,
            "device": info.get("device", "cpu"),
            "slots": int(info.get("slots", 4)),
            "hasLogits": bool(info.get("hasLogits", worker.manifest.get("hasLogits", False))),
            "hasEval": bool(info.get("hasEval", worker.manifest.get("hasEval", False))),
        }

    def step(self, model_id: str, payload: bytes) -> dict:
        if len(payload) < 24 or len(payload) > MAX_REQUEST_BYTES:
            raise ValueError("Invalid bridge step payload length")
        (magic,) = struct.unpack_from("<I", payload, 0)
        if magic != BRIDGE_MAGIC:
            raise ValueError("Invalid bridge step magic")
        worker = self._get_worker(model_id)
        with worker.lock:
            return worker.step_locked(payload)

    def unload(self, model_id: str) -> dict:
        with self._lock:
            worker = self._workers.pop(model_id, None)
        if worker is not None:
            with worker.lock:
                worker.stop_locked()
        return {"ok": True, "id": model_id, "unloaded": True}

    def delete_model(self, model_id: str) -> dict:
        model_dir = self._model_dir(model_id)
        if not model_dir.is_dir():
            raise FileNotFoundError(model_id)
        self.unload(model_id)
        shutil.rmtree(model_dir)
        return {"id": model_id, "deleted": True}

    def close_all(self) -> None:
        with self._lock:
            workers = list(self._workers.values())
            self._workers.clear()
        for worker in workers:
            try:
                with worker.lock:
                    worker.stop_locked()
            except Exception:
                pass
