"""Local, relocatable launcher for Killfield TAS (web + experimental desktop shell)."""
from __future__ import annotations

import argparse
import errno
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import threading
from urllib.parse import parse_qs, unquote, urlparse
import webbrowser

from app_updater import AppManager, BUILTIN_REMOTE_MODELS, open_folder_in_os, pick_folder_in_os
from draft_store import DraftStore, ModelStore, draft_handler
try:
    from local_bot_bridge import LocalBotBridge
except ImportError:
    LocalBotBridge = None

ROOT = Path(__file__).resolve().parent
TARGET = "modified/viewer/?tas"
APP_API = "/api/app"

EXPLICIT_MIME_TYPES: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".webm": "video/webm",
    ".txt": "text/plain; charset=utf-8",
    ".bin": "application/octet-stream",
    ".kfv7": "application/octet-stream",
}


class LocalHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _start_stdin_eof_watchdog(server: LocalHTTPServer, on_exit=None) -> None:
    """Exit cleanly the moment the desktop host closes stdin or terminates."""
    def _watch() -> None:
        try:
            while sys.stdin.buffer.read(64):
                pass
        except Exception:
            pass
        if on_exit is not None:
            try:
                on_exit()
            except Exception:
                pass
        try:
            server.shutdown()
        except Exception:
            pass
        os._exit(0)

    threading.Thread(target=_watch, daemon=True, name="stdin-eof-watchdog").start()


def _sanitize_export_filename(raw_name: str, fallback: str = "export.bin") -> str:
    base = Path(str(raw_name or "").replace("\\", "/")).name.strip()
    cleaned = "".join(ch for ch in base if ch not in '<>:"/\\|?*\x00').strip(" .")
    if not cleaned or cleaned in {".", ".."}:
        return fallback
    return cleaned[:160]


def _unique_target_path(folder: Path, filename: str) -> Path:
    candidate = folder / filename
    if not candidate.exists():
        return candidate
    stem = candidate.stem
    suffix = candidate.suffix
    for idx in range(1, 1000):
        alt = folder / f"{stem} ({idx}){suffix}"
        if not alt.exists():
            return alt
    return folder / f"{stem}-{int(time.time())}{suffix}"


def build_handler(app_dir: Path, data_dir: Path, app_manager: AppManager, bridge: LocalBotBridge | None = None):
    resolved_paths = app_manager.resolve_paths()
    drafts_root = Path(resolved_paths["drafts"])
    models_root = data_dir / "models"
    model_store = ModelStore(models_root, assets_dir=app_dir / "modified" / "viewer" / "assets")
    BaseHandler = draft_handler(SimpleHTTPRequestHandler, DraftStore(drafts_root), models=model_store, bridge=bridge)

    class DesktopOverlayHandler(BaseHandler):
        def _read_small_json(self, max_len: int = 32768) -> dict:
            length = int(self.headers.get("Content-Length", "0"))
            if length == 0:
                return {}
            if not 0 < length <= max_len:
                raise ValueError(f"Expected JSON payload under {max_len} bytes")
            raw = self.rfile.read(length)
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("Expected JSON object")
            return data

        def _extract_viewer_rel(self, url_path: str) -> str | None:
            clean = unquote(urlparse(url_path).path)
            if clean == "/modified/viewer" or clean == "/modified/viewer/":
                return "index.html"
            prefix = "/modified/viewer/"
            if clean.startswith(prefix):
                rel = clean[len(prefix):]
                return rel or "index.html"
            return None

        def _serve_overlay_file(self, file_path: Path, head_only: bool = False) -> None:
            size = file_path.stat().st_size
            ext = file_path.suffix.lower()
            ctype = EXPLICIT_MIME_TYPES.get(ext) or self.guess_type(str(file_path)) or "application/octet-stream"
            try:
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(size))
                if ext in (".bin", ".wasm", ".kfv7"):
                    self.send_header("Cache-Control", "public, max-age=604800")
                else:
                    self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                if head_only:
                    return
                with file_path.open("rb") as fh:
                    self.copyfile(fh, self.wfile)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return

        def _try_serve_viewer(self, head_only: bool = False) -> bool:
            viewer_rel = self._extract_viewer_rel(self.path)
            if viewer_rel is None:
                return False
            try:
                kind, resolved = app_manager.resolve_viewer_file(viewer_rel)
            except ValueError:
                self.send_error(403)
                return True
            if kind == "file" and isinstance(resolved, Path):
                self._serve_overlay_file(resolved, head_only=head_only)
                return True
            if kind == "missing_model" and isinstance(resolved, str):
                spec = BUILTIN_REMOTE_MODELS.get(resolved, {})
                body = json.dumps({
                    "error": "Model weights not downloaded locally",
                    "code": "model_missing",
                    "modelId": resolved,
                    "size": spec.get("size", 0),
                }, ensure_ascii=False).encode("utf-8")
                self.send_response(404)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Killfield-Model-Missing", resolved)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if not head_only:
                    self.wfile.write(body)
                return True
            return False

        def do_HEAD(self):
            if self._try_serve_viewer(head_only=True):
                return
            super().do_HEAD()

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path
            if path == f"{APP_API}/info":
                if not self._allow_local():
                    return
                self._json(200, app_manager.get_info())
                return
            if path == f"{APP_API}/settings":
                if not self._allow_local():
                    return
                self._json(200, app_manager.get_settings())
                return
            if path == f"{APP_API}/models/status":
                if not self._allow_local():
                    return
                self._json(200, {"models": app_manager.list_models_status()})
                return
            if path == f"{APP_API}/update/status":
                if not self._allow_local():
                    return
                self._json(200, app_manager.get_info()["updateState"])
                return
            if path == f"{APP_API}/update/check":
                if not self._allow_local():
                    return
                qs = parse_qs(parsed.query)
                override = (qs.get("manifestUrl") or [""])[0].strip() or None
                try:
                    self._json(200, app_manager.check_update(override))
                except Exception as exc:
                    self._json(502, {"error": str(exc)})
                return
            if self._try_serve_viewer(head_only=False):
                return
            super().do_GET()

        def do_PUT(self):
            path = urlparse(self.path).path
            if path == f"{APP_API}/settings":
                if not self._allow_local():
                    return
                try:
                    payload = self._read_small_json()
                    self._json(200, app_manager.update_settings(payload))
                except ValueError as exc:
                    self._json(400, {"error": str(exc)})
                except OSError as exc:
                    self._json(500, {"error": str(exc)})
                return
            self._json(404, {"error": "Unknown endpoint"})

        def do_POST(self):
            path = urlparse(self.path).path
            if path == f"{APP_API}/models/download":
                if not self._allow_local():
                    return
                try:
                    payload = self._read_small_json()
                    model_id = str(payload.get("id") or "").strip()
                    mirror = str(payload.get("mirror") or "").strip() or None
                    self._json(200, app_manager.start_model_download(model_id, mirror))
                except ValueError as exc:
                    self._json(400, {"error": str(exc)})
                except Exception as exc:
                    self._json(500, {"error": str(exc)})
                return
            if path == f"{APP_API}/models/cancel":
                if not self._allow_local():
                    return
                try:
                    payload = self._read_small_json()
                    model_id = str(payload.get("id") or "").strip()
                    self._json(200, app_manager.cancel_model_download(model_id))
                except ValueError as exc:
                    self._json(400, {"error": str(exc)})
                return
            if path == f"{APP_API}/update/apply":
                if not self._allow_local():
                    return
                try:
                    payload = self._read_small_json()
                    override = str(payload.get("manifestUrl") or "").strip() or None
                    self._json(200, app_manager.apply_update(override))
                except Exception as exc:
                    self._json(500, {"error": str(exc)})
                return
            if path == f"{APP_API}/update/rollback":
                if not self._allow_local():
                    return
                try:
                    self._json(200, app_manager.rollback_update())
                except Exception as exc:
                    self._json(500, {"error": str(exc)})
                return
            if path == f"{APP_API}/open-data-dir":
                if not self._allow_local():
                    return
                try:
                    open_folder_in_os(data_dir)
                    self._json(200, {"ok": True, "path": str(data_dir)})
                except Exception as exc:
                    self._json(500, {"error": str(exc)})
                return
            if path == f"{APP_API}/open-url":
                if not self._allow_local():
                    return
                try:
                    payload = self._read_small_json()
                    url = str(payload.get("url") or "").strip()
                    allowed = (
                        "https://github.com/L-Shy-P/Killfield-TAS",
                        "https://gitee.com/L_Shy_P/killfield-tas",
                    )
                    if not url or not any(url.startswith(prefix) for prefix in allowed):
                        self._json(400, {"error": "Disallowed external URL"})
                        return
                    webbrowser.open(url, new=2)
                    self._json(200, {"ok": True})
                except ValueError as exc:
                    self._json(400, {"error": str(exc)})
                except Exception as exc:
                    self._json(500, {"error": str(exc)})
                return
            if path == f"{APP_API}/open-dir":
                if not self._allow_local():
                    return
                try:
                    payload = self._read_small_json()
                    file_path = str(payload.get("filePath") or "").strip()
                    category = str(payload.get("category") or "data").strip()
                    if file_path:
                        target = Path(file_path).resolve()
                        if target.is_file():
                            open_folder_in_os(target, select_file=True)
                            self._json(200, {"ok": True, "path": str(target)})
                            return
                    folder = app_manager.resolve_category_dir(category)
                    open_folder_in_os(folder)
                    self._json(200, {"ok": True, "path": str(folder)})
                except ValueError as exc:
                    self._json(400, {"error": str(exc)})
                except Exception as exc:
                    self._json(500, {"error": str(exc)})
                return
            if path == f"{APP_API}/pick-dir":
                if not self._allow_local():
                    return
                try:
                    payload = self._read_small_json()
                    category = str(payload.get("category") or "data").strip()
                    title = str(payload.get("title") or "选择文件夹").strip()[:80]
                    initial = app_manager.resolve_category_dir(category)
                    chosen = pick_folder_in_os(initial, title)
                    if not chosen:
                        self._json(200, {"ok": False, "cancelled": True})
                        return
                    self._json(200, {"ok": True, "path": chosen})
                except ValueError as exc:
                    self._json(400, {"error": str(exc)})
                except Exception as exc:
                    self._json(500, {"error": str(exc)})
                return
            if path == f"{APP_API}/save-file":
                if not self._allow_local():
                    return
                try:
                    qs = parse_qs(urlparse(self.path).query)
                    category = (qs.get("category") or ["videos"])[0].strip().lower()
                    if category not in {"videos", "projects", "maps", "drafts"}:
                        self._json(400, {"error": f"Unsupported export category: {category}"})
                        return
                    raw_name = (qs.get("filename") or [""])[0]
                    default_ext = ".webm" if category == "videos" else ".json"
                    filename = _sanitize_export_filename(raw_name, f"killfield-export{default_ext}")
                    length = int(self.headers.get("Content-Length", "-1"))
                    if length <= 0 or length > 2 * 1024 * 1024 * 1024:
                        self._json(400, {"error": "Invalid Content-Length"})
                        return
                    folder = app_manager.resolve_category_dir(category)
                    folder.mkdir(parents=True, exist_ok=True)
                    target = _unique_target_path(folder, filename)
                    tmp = target.with_name(target.name + ".part")
                    remaining = length
                    try:
                        with open(tmp, "wb") as out:
                            while remaining > 0:
                                chunk = self.rfile.read(min(262144, remaining))
                                if not chunk:
                                    raise OSError("Unexpected EOF while saving file")
                                out.write(chunk)
                                remaining -= len(chunk)
                        tmp.replace(target)
                    except Exception:
                        try:
                            if tmp.exists():
                                tmp.unlink()
                        except OSError:
                            pass
                        raise
                    self._json(200, {
                        "ok": True,
                        "path": str(target),
                        "dir": str(folder),
                        "filename": target.name,
                        "bytes": length,
                    })
                except ValueError as exc:
                    self._json(400, {"error": str(exc)})
                except Exception as exc:
                    self._json(500, {"error": str(exc)})
                return
            super().do_POST()

        def do_DELETE(self):
            path = urlparse(self.path).path
            if path.startswith(f"{APP_API}/models/"):
                if not self._allow_local():
                    return
                model_id = path.removeprefix(f"{APP_API}/models/").strip()
                try:
                    self._json(200, app_manager.delete_cached_model(model_id))
                except ValueError as exc:
                    self._json(400, {"error": str(exc)})
                except OSError as exc:
                    self._json(500, {"error": str(exc)})
                return
            super().do_DELETE()

    return partial(DesktopOverlayHandler, directory=str(app_dir))


def main() -> None:
    parser = argparse.ArgumentParser(description="Killfield TAS: watch, duel and frame editing")
    parser.add_argument("--port", type=int, default=8623)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--app-dir", type=str, default=str(ROOT))
    parser.add_argument("--data-dir", type=str, default="")
    parser.add_argument("--desktop", action="store_true")
    parser.add_argument("--installed", action="store_true")
    parser.add_argument("--shell-version", type=str, default="")
    parser.add_argument("--exit-on-stdin-eof", action="store_true")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("Port must be 0–65535")

    app_dir = Path(args.app_dir).resolve()
    data_dir = Path(args.data_dir).resolve() if args.data_dir else (app_dir / "userdata")
    data_dir.mkdir(parents=True, exist_ok=True)
    if not (app_dir / "modified" / "viewer" / "kf_engine.wasm").is_file():
        parser.error(f"Missing {app_dir / 'modified' / 'viewer' / 'kf_engine.wasm'}")

    app_manager = AppManager(
        app_dir,
        data_dir,
        desktop=args.desktop,
        portable=not args.installed,
        shell_version=args.shell_version or None,
    )
    models_root = data_dir / "models"
    bridge = LocalBotBridge(models_root) if LocalBotBridge is not None else None
    handler = build_handler(app_dir, data_dir, app_manager, bridge=bridge)
    try:
        server = LocalHTTPServer(("127.0.0.1", args.port), handler)
    except OSError as error:
        if error.errno not in (errno.EADDRINUSE, 10048):
            raise
        print(f"Port {args.port} is busy. Selecting a free local port.", flush=True)
        server = LocalHTTPServer(("127.0.0.1", 0), handler)
    url = f"http://127.0.0.1:{server.server_port}/{TARGET}"
    ready_payload = json.dumps({
        "url": url,
        "port": server.server_port,
        "version": app_manager.active_version,
        "dataDir": str(data_dir),
    }, ensure_ascii=False)
    print(f"KILLFIELD_READY_JSON {ready_payload}", flush=True)
    print(f"Killfield TAS: {url}\nKeep this window open. Ctrl+C stops this server.", flush=True)
    if args.exit_on_stdin_eof:
        _start_stdin_eof_watchdog(server, on_exit=(bridge.close_all if bridge is not None else None))
    if not args.no_browser:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nKillfield server stopped.", flush=True)
    finally:
        if bridge is not None:
            bridge.close_all()
        server.server_close()


if __name__ == "__main__":
    main()
