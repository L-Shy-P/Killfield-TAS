"""Durable local TAS projects, drafts, and large imported AI models. No external packages needed."""
from __future__ import annotations

import base64
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from urllib.parse import unquote, urlparse

ID = re.compile(r"^[a-zA-Z0-9_-]{1,100}$")
DATE_FOLDER = re.compile(r"^\d{4}-\d{2}-\d{2}$")
BAD_FILENAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
MAX_BYTES = 32 * 1024 * 1024
MAX_MODEL_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB streaming ceiling for single-file HTML / KFR2 weights
PROJECTS_API = "/api/tas/projects"
ASSIST_SOURCES_API = "/api/tas/assist-sources"
MODELS_API = "/api/models"
BRIDGE_API = "/api/models/bridge"
ALLOWED_MODEL_ASSETS = frozenset({"kfbot.wasm", "kfnet.bin", "manifest.json", "weights.bin"})

try:
    from local_bot_bridge import LocalBotBridge as _LocalBotBridge
except ImportError:
    _LocalBotBridge = None


def _project_stem(title: str) -> str:
    """Readable file name: keep the chosen opponents and time, drop path syntax."""
    stem = BAD_FILENAME.sub("_", title.replace(":", "-")).strip().strip(".")
    stem = stem[:80].rstrip(" .")
    if stem.upper() in {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}:
        stem = f"_{stem}"
    return stem or "Killfield TAS"


def _project_counts(project):
    if not isinstance(project, dict) or project.get("format") != "killfield-tas" or project.get("version") not in (1, 2, 3, 4, 5, 6, 7):
        raise ValueError("Not a TAS project")
    maps = project.get("maps", [])
    if not isinstance(maps, list) or any(not isinstance(row, dict) or not isinstance(row.get("inputs", []), list) for row in maps):
        raise ValueError("Invalid project maps")
    if not isinstance(project.get("inputs", []), list):
        raise ValueError("Invalid project inputs")
    frames = sum(len(row.get("inputs", [])) for row in maps) if maps else len(project.get("inputs", []))
    return {"mapCount": len(maps) or 1, "frameCount": frames}


def _metadata(record: dict) -> dict:
    return {key: value for key, value in record.items() if key not in ("project", "actionCache")}


def _write_record(target: Path, record: dict, label: str):
    encoded = (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    if len(encoded) > MAX_BYTES:
        raise ValueError(f"{label} exceeds 32 MiB")
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_suffix(f".{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("xb") as stream:
            stream.write(encoded)
            stream.flush()
            os.fsync(stream.fileno())
        for attempt in range(6):
            try:
                temporary.replace(target)
                break
            except PermissionError:
                if attempt == 5:
                    raise
                time.sleep(0.015 * (attempt + 1))
    finally:
        temporary.unlink(missing_ok=True)


class DraftStore:
    MAX_ARCHIVED_DRAFTS = 30

    def __init__(self, directory: Path, max_archives: int | None = None):
        self.directory = directory.resolve()
        self.lock = threading.Lock()
        self.max_archives = self.MAX_ARCHIVED_DRAFTS if max_archives is None else max_archives

    def _path(self, identifier: str) -> Path:
        if not isinstance(identifier, str) or not ID.fullmatch(identifier):
            raise ValueError("Invalid draft ID")
        target = self.directory / f"{identifier}.json"
        if target.is_reserved() or target.resolve() != target:
            raise ValueError("Invalid draft path")
        return target

    def read(self, identifier: str) -> dict:
        with self.lock:
            return json.loads(self._path(identifier).read_text(encoding="utf-8"))

    def list(self) -> list[dict]:
        result = []
        with self.lock:
            for path in self.directory.glob("*.json"):
                try:
                    record = json.loads(path.read_text(encoding="utf-8"))
                    result.append(_metadata(record))
                except (OSError, ValueError) as error:
                    result.append({"id": path.stem, "error": str(error), "label": "Unreadable draft"})
        return sorted(result, key=lambda row: row.get("updatedAt", ""), reverse=True)

    def _prune_archives_locked(self, keep_id: str | None = None):
        if self.max_archives <= 0:
            return
        archives = []
        for path in self.directory.glob("*.json"):
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if record.get("archive") is True:
                archives.append((record.get("updatedAt", ""), path.stem, path))
        if len(archives) <= self.max_archives:
            return
        archives.sort(key=lambda item: item[0], reverse=True)
        for _ts, stem, path in archives[self.max_archives:]:
            if stem != keep_id:
                path.unlink(missing_ok=True)

    def save(self, payload: dict) -> dict:
        project = payload.get("project")
        counts = _project_counts(project)
        archive = payload.get("archive", True)
        if not isinstance(archive, bool):
            raise ValueError("archive must be boolean")
        raw_project_id = payload.get("projectId")
        project_id = raw_project_id if isinstance(raw_project_id, str) and ID.fullmatch(raw_project_id) else ""
        reason = str(payload.get("reason", "autosave"))[:200]
        if archive and reason in ("undo", "redo"):
            identifier = f"history-{project_id or 'session'}"
        else:
            identifier = uuid.uuid4().hex if archive else payload.get("id", "")
        target = self._path(identifier)
        record = {
            "id": identifier, "label": str(payload.get("label", "TAS project"))[:200],
            "reason": reason,
            "archive": archive, "updatedAt": datetime.now(timezone.utc).isoformat(),
            **counts,
            "project": project,
        }
        if project_id:
            record["projectId"] = project_id
        raw_controllers = payload.get("controllers")
        if isinstance(raw_controllers, list) and len(raw_controllers) == 2 and all(isinstance(c, str) for c in raw_controllers):
            record["controllers"] = [c[:64] for c in raw_controllers]
        if isinstance(payload.get("actionCache"), dict):
            record["actionCache"] = payload["actionCache"]
        with self.lock:
            _write_record(target, record, "Draft")
            if archive:
                self._prune_archives_locked(keep_id=identifier)
        return _metadata(record)

    def delete(self, identifier: str) -> dict:
        with self.lock:
            target = self._path(identifier)
            if not target.is_file():
                raise FileNotFoundError(identifier)
            target.unlink()
        return {"id": identifier, "deleted": True}

    def clear(self, keep_id: str | None = None) -> dict:
        deleted = 0
        with self.lock:
            for path in list(self.directory.glob("*.json")):
                if keep_id and path.stem == keep_id:
                    continue
                try:
                    path.unlink()
                    deleted += 1
                except OSError:
                    continue
        return {"deleted": deleted}


class ProjectConflict(ValueError):
    pass


class ProjectStore:
    """Projects live in date folders, e.g. tas-projects/2026-11-26/Hybrid vs 你 · 14-03-21.json.

    Older flat tas-projects/*.json files stay readable. The opaque ID remains the
    API key, so a rename can safely move the file without breaking an open tab.
    """

    def __init__(self, directory: Path):
        self.directory = directory.resolve()
        self.state_path = self.directory.parent / "tas-active-project.json"
        self.lock = threading.Lock()
        self.index: dict[str, Path] | None = None

    def _read_last_project_id_locked(self) -> str:
        try:
            raw = json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return ""
        project_id = raw.get("projectId") if isinstance(raw, dict) else None
        return project_id if isinstance(project_id, str) and ID.fullmatch(project_id) else ""

    def _write_last_project_id_locked(self, identifier: str) -> dict:
        if identifier != "" and (not isinstance(identifier, str) or not ID.fullmatch(identifier)):
            raise ValueError("Invalid project ID")
        record = {"projectId": identifier, "updatedAt": datetime.now(timezone.utc).isoformat()}
        _write_record(self.state_path, record, "Active project state")
        return {"lastProjectId": identifier}

    def get_last_project_id(self) -> str:
        with self.lock:
            return self._read_last_project_id_locked()

    def set_last_project_id(self, identifier: str) -> dict:
        if identifier != "" and (not isinstance(identifier, str) or not ID.fullmatch(identifier)):
            raise ValueError("Invalid project ID")
        with self.lock:
            return self._write_last_project_id_locked(identifier)

    def _identifier(self, identifier: str) -> str:
        if not isinstance(identifier, str) or not ID.fullmatch(identifier):
            raise ValueError("Invalid project ID")
        return identifier

    def _record(self, path: Path, raw: dict | None = None) -> dict:
        if raw is None:
            raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or not isinstance(raw.get("id"), str) or not isinstance(raw.get("revision"), str):
            raise ValueError("Invalid TAS project file")
        relative = path.relative_to(self.directory)
        folder = "" if relative.parent == Path(".") else relative.parent.as_posix()
        source = raw.get("source")
        if source not in ("tas", "match"):
            source = "match" if relative.parts and relative.parts[0] == "match-history" else "tas"
        record = {
            **raw,
            "source": source,
            "favorite": bool(raw.get("favorite", False)),
            "archived": bool(raw.get("archived", False)),
            "path": str(path),
            "mode": "disk",
            "location": str(self.directory),
            "folder": folder,
        }
        return record

    def _iter_project_files(self):
        for path in sorted(self.directory.rglob("*.json")):
            rel_parts = path.relative_to(self.directory).parts
            if any(part.startswith(".") for part in rel_parts):
                continue
            yield path

    def _rebuild(self) -> dict[str, Path]:
        index = {}
        for path in self._iter_project_files():
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(raw, dict) and isinstance(raw.get("id"), str):
                index[raw["id"]] = path
        self.index = index
        return index

    def _find(self, identifier: str) -> Path:
        self._identifier(identifier)
        if self.index is None:
            self._rebuild()
        path = self.index.get(identifier)
        if path is None:
            self._rebuild()
            path = self.index.get(identifier)
        if path is None or not path.is_file():
            raise FileNotFoundError(identifier)
        return path

    def _target(self, folder: Path, title: str, current: Path | None) -> Path:
        stem = _project_stem(title)
        target = folder / f"{stem}.json"
        counter = 2
        while target.exists() and target != current:
            target = folder / f"{stem} ({counter}).json"
            counter += 1
        return target

    def read(self, identifier: str) -> dict:
        with self.lock:
            path = self._find(identifier)
            record = self._record(path)
            if record["id"] != identifier:
                raise ValueError("Invalid TAS project file")
            return record

    def list(self) -> list[dict]:
        records = []
        index = {}
        with self.lock:
            for path in self._iter_project_files():
                try:
                    raw = json.loads(path.read_text(encoding="utf-8"))
                    if not isinstance(raw, dict) or not isinstance(raw.get("id"), str) or not isinstance(raw.get("revision"), str):
                        raise ValueError("Invalid TAS project file")
                    index[raw["id"]] = path
                    records.append(_metadata(self._record(path, raw)))
                except (OSError, ValueError) as error:
                    relative = path.relative_to(self.directory).as_posix()
                    records.append({"id": relative, "title": path.stem, "path": str(path), "mode": "disk", "error": str(error)})
            self.index = index
        return sorted(records, key=lambda row: row.get("updatedAt", ""), reverse=True)

    def save(self, payload: dict) -> dict:
        title = payload.get("title")
        if not isinstance(title, str) or not 0 < len(title.strip()) <= 120:
            raise ValueError("Expected a project name of 1–120 characters")
        project = payload.get("project")
        counts = _project_counts(project)
        identifier = self._identifier(payload.get("id", uuid.uuid4().hex))
        expected = payload.get("revision")
        if expected is not None and (not isinstance(expected, str) or not ID.fullmatch(expected)):
            raise ValueError("Invalid project revision")
        name = title.strip()
        with self.lock:
            try:
                current_path = self._find(identifier)
                current = self._record(current_path)
            except FileNotFoundError:
                current_path = None
                current = None
            if (current and current["revision"] != expected) or (current is None and expected is not None):
                raise ProjectConflict("Project changed since it was opened")
            raw_source = payload.get("source")
            if raw_source in ("tas", "match"):
                source = raw_source
            elif current and current.get("source") in ("tas", "match"):
                source = current["source"]
            else:
                source = "tas"
            if current_path is None:
                date_name = datetime.now().strftime("%Y-%m-%d")
                folder = (self.directory / "match-history" / date_name) if source == "match" else (self.directory / date_name)
            else:
                folder = current_path.parent
            folder.mkdir(parents=True, exist_ok=True)
            target = self._target(folder, name, current_path)
            favorite = payload["favorite"] if isinstance(payload.get("favorite"), bool) else bool(current.get("favorite", False) if current else False)
            archived = payload["archived"] if isinstance(payload.get("archived"), bool) else bool(current.get("archived", False) if current else False)
            record = {
                "id": identifier, "title": name, "revision": uuid.uuid4().hex,
                "updatedAt": datetime.now(timezone.utc).isoformat(),
                "source": source,
                "favorite": favorite, "archived": archived,
                **counts, "project": project,
            }
            raw_match_meta = payload.get("matchMeta")
            if isinstance(raw_match_meta, dict):
                encoded_meta = json.dumps(raw_match_meta, ensure_ascii=False)
                if len(encoded_meta) <= 4096:
                    record["matchMeta"] = raw_match_meta
            elif current and isinstance(current.get("matchMeta"), dict):
                record["matchMeta"] = current["matchMeta"]
            if isinstance(payload.get("actionCache"), dict):
                record["actionCache"] = payload["actionCache"]
            _write_record(target, record, "Project")
            if current_path is not None and current_path != target:
                current_path.unlink(missing_ok=True)
            if self.index is not None:
                self.index[identifier] = target
            result = self._record(target)
        return {**_metadata(result), "path": str(target), "mode": "disk", "location": str(self.directory), "folder": result["folder"]}

    def update_meta(self, identifier: str, payload: dict) -> dict:
        self._identifier(identifier)
        if not isinstance(payload, dict):
            raise ValueError("Expected an object")
        new_title = payload.get("title")
        if new_title is not None:
            if not isinstance(new_title, str) or not 0 < len(new_title.strip()) <= 120:
                raise ValueError("Expected a project name of 1–120 characters")
            new_title = new_title.strip()
        new_favorite = payload.get("favorite")
        if new_favorite is not None and not isinstance(new_favorite, bool):
            raise ValueError("favorite must be boolean")
        new_archived = payload.get("archived")
        if new_archived is not None and not isinstance(new_archived, bool):
            raise ValueError("archived must be boolean")
        with self.lock:
            current_path = self._find(identifier)
            raw = json.loads(current_path.read_text(encoding="utf-8"))
            if not isinstance(raw, dict) or raw.get("id") != identifier:
                raise ValueError("Invalid TAS project file")
            title = new_title if new_title is not None else raw.get("title", "Killfield TAS")
            favorite = new_favorite if new_favorite is not None else bool(raw.get("favorite", False))
            archived = new_archived if new_archived is not None else bool(raw.get("archived", False))
            record = {
                **raw,
                "title": title,
                "favorite": favorite,
                "archived": archived,
                "revision": uuid.uuid4().hex,
            }
            if new_title is not None:
                record["updatedAt"] = datetime.now(timezone.utc).isoformat()
            target = self._target(current_path.parent, title, current_path)
            _write_record(target, record, "Project")
            if target != current_path:
                current_path.unlink(missing_ok=True)
            if self.index is not None:
                self.index[identifier] = target
            result = self._record(target, record)
        return {**_metadata(result), "path": str(target), "mode": "disk", "location": str(self.directory), "folder": result["folder"]}

    def delete(self, identifier: str) -> dict:
        with self.lock:
            target = self._find(identifier)
            record = self._record(target)
            if record["id"] != identifier:
                raise ValueError("Invalid TAS project file")
            target.unlink()
            if self.index is not None:
                self.index.pop(identifier, None)
            if self._read_last_project_id_locked() == identifier:
                self._write_last_project_id_locked("")
            parent = target.parent
            if parent != self.directory and DATE_FOLDER.fullmatch(parent.name):
                try:
                    parent.rmdir()
                except OSError:
                    pass
                grandparent = parent.parent
                if grandparent != self.directory and grandparent.name == "match-history":
                    try:
                        grandparent.rmdir()
                    except OSError:
                        pass
        return {"id": identifier, "deleted": True}

    def cleanup_history(
        self,
        *,
        max_count: int = 0,
        max_days: int = 0,
        keep_ids: set[str] | None = None,
    ) -> dict:
        """Prune unstarred, non-archived match-history files by count and/or age."""
        keep = {item for item in (keep_ids or set()) if isinstance(item, str)}
        max_count = max(0, int(max_count or 0))
        max_days = max(0, int(max_days or 0))
        if max_count <= 0 and max_days <= 0:
            return {"deleted": 0, "deletedIds": []}
        cutoff = time.time() - max_days * 86400 if max_days > 0 else None
        deleted_ids: list[str] = []
        with self.lock:
            candidates = []
            for path in self._iter_project_files():
                try:
                    raw = json.loads(path.read_text(encoding="utf-8"))
                    rec = self._record(path, raw)
                except (OSError, ValueError):
                    continue
                if rec.get("source") != "match":
                    continue
                if rec.get("favorite") or rec.get("archived") or rec["id"] in keep:
                    continue
                updated_str = rec.get("updatedAt") or ""
                try:
                    ts = datetime.fromisoformat(updated_str.replace("Z", "+00:00")).timestamp() if updated_str else path.stat().st_mtime
                except ValueError:
                    ts = path.stat().st_mtime
                candidates.append((ts, rec["id"], path))
            candidates.sort(key=lambda item: item[0], reverse=True)
            to_delete = []
            for idx, (ts, ident, path) in enumerate(candidates):
                over_count = max_count > 0 and idx >= max_count
                over_age = cutoff is not None and ts < cutoff
                if over_count or over_age:
                    to_delete.append((ident, path))
            for ident, path in to_delete:
                try:
                    path.unlink(missing_ok=True)
                    deleted_ids.append(ident)
                    if self.index is not None:
                        self.index.pop(ident, None)
                    parent = path.parent
                    if parent != self.directory and DATE_FOLDER.fullmatch(parent.name):
                        try:
                            parent.rmdir()
                        except OSError:
                            pass
                except OSError:
                    continue
        return {"deleted": len(deleted_ids), "deletedIds": deleted_ids}

    def reveal(self, identifier: str | None = None) -> dict:
        self.directory.mkdir(parents=True, exist_ok=True)
        target = self.directory
        is_file = False
        if identifier:
            try:
                candidate = self._find(identifier).resolve()
                if candidate.is_relative_to(self.directory) and candidate.exists():
                    target = candidate
                    is_file = candidate.is_file()
            except (FileNotFoundError, ValueError):
                target = self.directory
        if sys.platform == "win32":
            if is_file:
                subprocess.Popen(["explorer", "/select,", str(target)])
            else:
                os.startfile(str(target))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", str(target)] if is_file else ["open", str(target)])
        else:
            subprocess.Popen(["xdg-open", str(target.parent if is_file else target)])
        return {"ok": True, "path": str(target)}

    def copy_file(self, *, identifier: str | None = None, title: str | None = None, project: dict | None = None) -> dict:
        if project is not None:
            _project_counts(project)
            export_title = title.strip() if isinstance(title, str) and title.strip() else "Killfield TAS"
            export_project = project
        elif identifier:
            record = self.read(identifier)
            export_title = (title.strip() if isinstance(title, str) and title.strip() else record.get("title")) or "Killfield TAS"
            export_project = record.get("project")
            _project_counts(export_project)
        else:
            raise ValueError("Expected project data or project id")

        staging_dir = self.directory / ".clipboard"
        staging_dir.mkdir(parents=True, exist_ok=True)
        # Keep the staging folder tidy without clobbering the file we are about to place on the clipboard.
        stem = _project_stem(export_title)
        target = staging_dir / f"{stem}.json"
        _write_record(target, export_project, "Clipboard project")
        try:
            existing = sorted(staging_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
            for stale in existing[12:]:
                if stale != target:
                    stale.unlink(missing_ok=True)
        except OSError:
            pass

        copied = _copy_file_to_os_clipboard(target)
        if not copied:
            return {"ok": False, "unsupported": True, "filename": target.name, "path": str(target)}
        return {"ok": True, "filename": target.name, "path": str(target)}

    def paste_file(self) -> dict:
        found = _read_json_file_from_os_clipboard()
        if not found:
            return {"ok": False}
        return {"ok": True, **found}


def _run_hidden_powershell(script: str, env_extra: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    if env_extra:
        env.update(env_extra)
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    return subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", script],
        capture_output=True,
        env=env,
        creationflags=creationflags,
        timeout=8,
        check=False,
    )


def _copy_file_to_os_clipboard(file_path: Path) -> bool:
    """Place a single file path onto the OS clipboard as a native file object (CF_HDROP on Windows)."""
    resolved = str(file_path.resolve())
    if sys.platform == "win32":
        try:
            import ctypes
            from ctypes import wintypes

            CF_HDROP = 15
            GHND = 0x0042  # GMEM_MOVEABLE | GMEM_ZEROINIT
            user32 = ctypes.WinDLL("user32", use_last_error=True)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

            kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
            kernel32.GlobalAlloc.restype = ctypes.c_void_p
            kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
            kernel32.GlobalLock.restype = ctypes.c_void_p
            kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
            kernel32.GlobalUnlock.restype = wintypes.BOOL
            kernel32.GlobalFree.argtypes = [ctypes.c_void_p]
            kernel32.GlobalFree.restype = ctypes.c_void_p

            user32.OpenClipboard.argtypes = [wintypes.HWND]
            user32.OpenClipboard.restype = wintypes.BOOL
            user32.EmptyClipboard.argtypes = []
            user32.EmptyClipboard.restype = wintypes.BOOL
            user32.SetClipboardData.argtypes = [wintypes.UINT, ctypes.c_void_p]
            user32.SetClipboardData.restype = ctypes.c_void_p
            user32.CloseClipboard.argtypes = []
            user32.CloseClipboard.restype = wintypes.BOOL

            # DROPFILES struct (20 bytes): DWORD pFiles, LONG pt.x, LONG pt.y, BOOL fNC, BOOL fWide
            payload = struct.pack("<IiiII", 20, 0, 0, 0, 1) + (resolved + "\0\0").encode("utf-16le")
            h_mem = kernel32.GlobalAlloc(GHND, len(payload))
            if not h_mem:
                raise OSError("GlobalAlloc failed while copying file to clipboard")
            ptr = kernel32.GlobalLock(h_mem)
            if not ptr:
                kernel32.GlobalFree(h_mem)
                raise OSError("GlobalLock failed while copying file to clipboard")
            try:
                ctypes.memmove(ptr, payload, len(payload))
            finally:
                kernel32.GlobalUnlock(h_mem)

            opened = False
            for _ in range(8):
                if user32.OpenClipboard(None):
                    opened = True
                    break
                time.sleep(0.015)
            if not opened:
                kernel32.GlobalFree(h_mem)
                raise OSError("Could not open Windows clipboard")
            try:
                user32.EmptyClipboard()
                if not user32.SetClipboardData(CF_HDROP, h_mem):
                    kernel32.GlobalFree(h_mem)
                    raise OSError("SetClipboardData(CF_HDROP) failed")
                return True
            finally:
                user32.CloseClipboard()
        except (ImportError, OSError):
            # Portable embeddable Python or restricted hosts may fail _ctypes; fall back to hidden STA PowerShell.
            script = (
                "Add-Type -AssemblyName System.Windows.Forms; "
                "$c = New-Object System.Collections.Specialized.StringCollection; "
                "[void]$c.Add($env:KF_CLIP_FILE); "
                "[System.Windows.Forms.Clipboard]::SetFileDropList($c)"
            )
            try:
                res = _run_hidden_powershell(script, {"KF_CLIP_FILE": resolved})
                return res.returncode == 0
            except OSError:
                return False
    if sys.platform == "darwin":
        escaped = resolved.replace("\\", "\\\\").replace('"', '\\"')
        result = subprocess.run(
            ["osascript", "-e", f'set the clipboard to POSIX file "{escaped}"'],
            check=False, capture_output=True,
        )
        return result.returncode == 0
    return False


def _read_json_file_from_os_clipboard() -> dict | None:
    """Read the first .json file currently placed on the Windows clipboard (CF_HDROP)."""
    if sys.platform != "win32":
        return None
    chosen: Path | None = None
    try:
        import ctypes
        from ctypes import wintypes

        CF_HDROP = 15
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        shell32 = ctypes.WinDLL("shell32", use_last_error=True)

        user32.IsClipboardFormatAvailable.argtypes = [wintypes.UINT]
        user32.IsClipboardFormatAvailable.restype = wintypes.BOOL
        user32.OpenClipboard.argtypes = [wintypes.HWND]
        user32.OpenClipboard.restype = wintypes.BOOL
        user32.GetClipboardData.argtypes = [wintypes.UINT]
        user32.GetClipboardData.restype = ctypes.c_void_p
        user32.CloseClipboard.argtypes = []
        user32.CloseClipboard.restype = wintypes.BOOL

        shell32.DragQueryFileW.argtypes = [ctypes.c_void_p, wintypes.UINT, wintypes.LPWSTR, wintypes.UINT]
        shell32.DragQueryFileW.restype = wintypes.UINT

        if not user32.IsClipboardFormatAvailable(CF_HDROP):
            return None
        opened = False
        for _ in range(6):
            if user32.OpenClipboard(None):
                opened = True
                break
            time.sleep(0.015)
        if not opened:
            return None
        try:
            h_drop = user32.GetClipboardData(CF_HDROP)
            if not h_drop:
                return None
            count = shell32.DragQueryFileW(h_drop, 0xFFFFFFFF, None, 0)
            for idx in range(min(count, 16)):
                length = shell32.DragQueryFileW(h_drop, idx, None, 0)
                if length <= 0 or length > 4096:
                    continue
                buf = ctypes.create_unicode_buffer(length + 1)
                shell32.DragQueryFileW(h_drop, idx, buf, length + 1)
                candidate = Path(buf.value)
                if candidate.is_file() and candidate.suffix.lower() == ".json":
                    chosen = candidate
                    break
        finally:
            user32.CloseClipboard()
    except (ImportError, OSError):
        script = (
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
            "Add-Type -AssemblyName System.Windows.Forms; "
            "if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { "
            "  foreach ($f in [System.Windows.Forms.Clipboard]::GetFileDropList()) { [Console]::Out.WriteLine($f) } "
            "}"
        )
        try:
            res = _run_hidden_powershell(script)
        except OSError:
            return None
        if res.returncode != 0 or not res.stdout:
            return None
        for line in res.stdout.decode("utf-8", errors="replace").splitlines():
            trimmed = line.strip()
            if not trimmed:
                continue
            candidate = Path(trimmed)
            if candidate.is_file() and candidate.suffix.lower() == ".json":
                chosen = candidate
                break
    if chosen is None:
        return None
    if chosen.stat().st_size > MAX_BYTES:
        raise ValueError("Clipboard project file exceeds 32 MiB")
    text = chosen.read_text(encoding="utf-8")
    return {"filename": chosen.name, "title": chosen.stem, "text": text}


def _read_u32_leb(data: bytes, pos: int) -> tuple[int, int]:
    val = 0
    shift = 0
    while pos < len(data):
        b = data[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return val, pos
        shift += 7
        if shift > 35:
            raise ValueError("Invalid WASM LEB128 integer")
    raise ValueError("Unexpected EOF in WASM section")


def _parse_wasm_exports(wasm_bytes: bytes) -> set[str]:
    if len(wasm_bytes) < 8 or wasm_bytes[:8] != b"\x00asm\x01\x00\x00\x00":
        raise ValueError("Invalid WASM binary header")
    pos = 8
    exports: set[str] = set()
    n = len(wasm_bytes)
    while pos < n:
        sec_id = wasm_bytes[pos]
        pos += 1
        sec_size, pos = _read_u32_leb(wasm_bytes, pos)
        sec_end = pos + sec_size
        if sec_end > n:
            raise ValueError("Truncated WASM section")
        if sec_id == 7:  # Export section
            count, p = _read_u32_leb(wasm_bytes, pos)
            for _ in range(count):
                name_len, p = _read_u32_leb(wasm_bytes, p)
                name = wasm_bytes[p:p + name_len].decode("utf-8", "replace")
                p += name_len + 1  # skip kind byte
                _, p = _read_u32_leb(wasm_bytes, p)  # skip export index
                exports.add(name)
            break
        pos = sec_end
    return exports


def _kfr2_info(header: bytes) -> tuple[int, int]:
    if len(header) >= 12 and header[:4] == b"KFR2":
        ver, dtype = struct.unpack_from("<2I", header, 4)
        return ver, dtype
    return 0, 0


def _dtype_tag(kfr_ver: int, dtype: int) -> str:
    if kfr_ver >= 3 and dtype == 3:
        return "bf16"
    if kfr_ver >= 3 and dtype == 2:
        return "fp16"
    if kfr_ver >= 3 and dtype == 1:
        return "q8"
    return ""


class ModelStore:
    """Disk-backed streaming store for large imported AI models (300MB+ HTML / KFR2 / Hybrid).

    Eliminates browser IndexedDB & renderer OOM by streaming uploads directly to
    userdata/models/<id>/ and serving binaries lazily on demand over HTTP.
    """

    REQUIRED_OBSERVER_EXPORTS = frozenset({
        "kf_alloc", "kf_free", "kf_init", "kf_new_round",
        "kf_observe", "kf_decide", "kf_input", "kf_hw", "kf_vw",
    })

    def __init__(self, directory: Path, assets_dir: Path | None = None):
        self.directory = directory.resolve()
        self.assets_dir = assets_dir.resolve() if assets_dir is not None else None
        self.lock = threading.Lock()

    def _model_dir(self, identifier: str) -> Path:
        if not isinstance(identifier, str) or not ID.fullmatch(identifier):
            raise ValueError("Invalid model ID")
        target = (self.directory / identifier).resolve()
        if not target.is_relative_to(self.directory) or target == self.directory:
            raise ValueError("Invalid model path")
        return target

    def asset_path(self, identifier: str, filename: str) -> Path:
        if filename not in ALLOWED_MODEL_ASSETS:
            raise ValueError("Invalid model asset")
        path = (self._model_dir(identifier) / filename).resolve()
        if not path.is_relative_to(self.directory) or not path.is_file():
            raise FileNotFoundError(f"{identifier}/{filename}")
        return path

    def asset_spec(self, identifier: str, filename: str) -> dict:
        if filename not in ALLOWED_MODEL_ASSETS:
            raise ValueError("Invalid model asset")
        model_dir = self._model_dir(identifier)
        path = (model_dir / filename).resolve()
        if path.is_relative_to(self.directory) and path.is_file():
            return {"kind": "file", "path": path, "size": path.stat().st_size}
        meta_path = model_dir / "meta.json"
        if meta_path.is_file():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                meta = None
            ext = meta.get("externalHtml") if isinstance(meta, dict) else None
            if isinstance(ext, dict) and filename in ("kfbot.wasm", "kfnet.bin"):
                ext_path = Path(str(ext.get("path", "")))
                slot = "wasm" if filename == "kfbot.wasm" else "weights"
                rng = ext.get(slot)
                sizes = meta.get("assetSizes") if isinstance(meta.get("assetSizes"), dict) else {}
                size = sizes.get(filename)
                if (ext_path.is_file() and isinstance(rng, list) and len(rng) == 2
                        and isinstance(rng[0], int) and isinstance(rng[1], int)
                        and isinstance(size, int) and size > 0):
                    return {
                        "kind": "b64_slice",
                        "path": ext_path,
                        "start": rng[0],
                        "end": rng[1],
                        "size": size,
                    }
        raise FileNotFoundError(f"{identifier}/{filename}")

    def list(self) -> list[dict]:
        items = []
        with self.lock:
            if not self.directory.is_dir():
                return []
            for entry in sorted(self.directory.iterdir()):
                if not entry.is_dir() or entry.name.startswith("."):
                    continue
                meta_path = entry / "meta.json"
                if not meta_path.is_file():
                    continue
                try:
                    meta = json.loads(meta_path.read_text(encoding="utf-8"))
                    if isinstance(meta, dict) and isinstance(meta.get("id"), str):
                        ext = meta.get("externalHtml")
                        if isinstance(ext, dict) and ext.get("path") and not Path(str(ext["path"])).is_file():
                            continue
                        items.append(meta)
                except (OSError, ValueError):
                    continue
        return sorted(items, key=lambda row: row.get("createdAt", ""), reverse=True)

    def delete(self, identifier: str) -> dict:
        with self.lock:
            target = self._model_dir(identifier)
            if not target.is_dir():
                raise FileNotFoundError(identifier)
            shutil.rmtree(target)
        return {"id": identifier, "deleted": True}

    def _stream_b64_to_sink(self, src_fh, start: int, end: int, sink=None, *, compute_hash: bool = True) -> tuple[str, int, bytes]:
        hasher = hashlib.sha256() if compute_hash else None
        total_out = 0
        head_bytes = bytearray()
        carry = b""
        pos = start
        src_fh.seek(start)
        chunk_size = 512 * 1024
        ws = b" \t\r\n\f\v"
        while pos < end:
            to_read = min(chunk_size, end - pos)
            raw = src_fh.read(to_read)
            if not raw:
                break
            pos += len(raw)
            cleaned = raw.translate(None, ws)
            combined = carry + cleaned
            usable = len(combined) - (len(combined) % 4)
            if usable > 0:
                decoded = base64.b64decode(combined[:usable])
                if sink is not None:
                    sink(decoded)
                if hasher is not None:
                    hasher.update(decoded)
                total_out += len(decoded)
                if compute_hash and len(head_bytes) < 64:
                    head_bytes.extend(decoded[:64 - len(head_bytes)])
            carry = combined[usable:]
        if carry:
            padded = carry + b"=" * ((4 - (len(carry) % 4)) % 4)
            decoded = base64.b64decode(padded)
            if sink is not None:
                sink(decoded)
            if hasher is not None:
                hasher.update(decoded)
            total_out += len(decoded)
            if compute_hash and len(head_bytes) < 64:
                head_bytes.extend(decoded[:64 - len(head_bytes)])
        return (hasher.hexdigest() if hasher is not None else ""), total_out, bytes(head_bytes)

    def _stream_b64_to_file(self, src_fh, start: int, end: int, dst_path: Path) -> tuple[str, int, bytes]:
        with dst_path.open("wb") as out:
            return self._stream_b64_to_sink(src_fh, start, end, out.write)

    def _extract_html_labels(self, html_path: Path) -> dict[str, str]:
        with html_path.open("rb") as f:
            head = f.read(180 * 1024).decode("utf-8", "replace")
        labels: dict[str, str] = {}
        for pattern in (
            r'<option[^>]*\bvalue="([^"]+)"[^>]*>([^<]+)</option>',
            r'data-value="([^"]+)"[^>]*>([^<]+)</button>',
        ):
            for m in re.finditer(pattern, head, re.I):
                key, val = m.group(1).strip(), m.group(2).strip()
                if key and val and key not in labels:
                    labels[key] = val
        return labels

    def _scan_html_bundles(self, html_path: Path) -> tuple[list[dict], bool, bool]:
        labels = self._extract_html_labels(html_path)
        size = html_path.stat().st_size
        chunk_size = 4 * 1024 * 1024
        overlap = 256
        open_re = re.compile(rb'<script\b[^>]*\bid=["\']([a-zA-Z0-9_-]+)-(kfbot\.wasm|kfnet\.bin)["\'][^>]*>', re.I)
        search_re = re.compile(rb'KF_PAGE_SEARCH\s*=\s*(true|false)', re.I)
        matrix_re = re.compile(rb'KF_PAGE_MATRIX\s*=\s*(true|false)', re.I)
        assets: dict[str, dict] = {}
        page_search: bool | None = None
        page_matrix = False
        active: dict | None = None
        pos = 0
        with html_path.open("rb") as f:
            while pos < size:
                chunk_start = pos
                chunk_end = min(size, pos + chunk_size)
                read_end = min(size, chunk_end + overlap)
                f.seek(chunk_start)
                data = f.read(read_end - chunk_start)
                if not data:
                    break
                if active is None:
                    if b"KF_PAGE_SEARCH" in data:
                        sm = search_re.search(data)
                        if sm:
                            page_search = sm.group(1).lower() == b"true"
                    if b"KF_PAGE_MATRIX" in data:
                        mm = matrix_re.search(data)
                        if mm:
                            page_matrix = mm.group(1).lower() == b"true"
                cursor = 0
                n = len(data)
                while cursor < n:
                    if active is not None:
                        close_idx = data.find(b"</script>", cursor)
                        if close_idx < 0:
                            break
                        abs_close = chunk_start + close_idx
                        if abs_close >= active["start"]:
                            entry = assets.setdefault(active["prefix"], {})
                            entry[active["kind"]] = (active["start"], abs_close)
                        active = None
                        cursor = close_idx + 9
                        continue
                    m = open_re.search(data, cursor)
                    if not m:
                        break
                    match_start = chunk_start + m.start()
                    if match_start >= chunk_end:
                        break
                    after_tag = m.end()
                    data_idx = data.find(b"base64,", after_tag, after_tag + 112)
                    comma_idx = data.find(b",", after_tag, after_tag + 112)
                    if data_idx >= 0:
                        payload_local = data_idx + 7
                    elif comma_idx >= 0:
                        payload_local = comma_idx + 1
                    else:
                        payload_local = after_tag
                    prefix = m.group(1).decode("ascii", "replace")
                    kind = "wasm" if m.group(2).lower() == b"kfbot.wasm" else "weights"
                    active = {"prefix": prefix, "kind": kind, "start": chunk_start + payload_local}
                    cursor = payload_local
                pos = chunk_end
        bundles = []
        for prefix, pair in assets.items():
            if "wasm" in pair and "weights" in pair:
                bundles.append({
                    "prefix": prefix,
                    "label": labels.get(prefix) or prefix.upper(),
                    "wasm": pair["wasm"],
                    "weights": pair["weights"],
                })
        return bundles, (page_search is not False), page_matrix

    def _find_matching_wasm(self, kfr_ver: int, dtype: int) -> Path | None:
        # First check any already-imported disk model with matching KFR2 version/dtype (e.g. T1.0 bf16!).
        for meta in self.list():
            if meta.get("kind") == "observer" and meta.get("kfrVersion") == kfr_ver and meta.get("kfrDtype") == dtype:
                cand = self.directory / meta["id"] / "kfbot.wasm"
                if cand.is_file():
                    return cand
        if self.assets_dir is None:
            return None
        if kfr_ver == 4:
            cand = self.assets_dir / "t08r2" / "kfbot.wasm"
            if cand.is_file():
                return cand
        if kfr_ver == 3 and dtype == 1:
            cand = self.assets_dir / "t05" / "kfbot.wasm"
            if cand.is_file():
                return cand
        if kfr_ver == 1:
            cand = self.assets_dir / "r21" / "kfbot.wasm"
            if cand.is_file():
                return cand
        return None

    def _build_observer_meta_from_exports(
        self, exports: set[str], wasm_size: int, wasm_hash: str, weights_hash: str,
        weights_size: int, weights_head: bytes, name: str,
        page_search: bool = True, page_matrix: bool = False,
        extra: dict | None = None,
    ) -> dict:
        missing = self.REQUIRED_OBSERVER_EXPORTS - exports
        if missing:
            raise ValueError(f"模型 WASM 缺少必需导出 {', '.join(sorted(missing))}，暂不兼容")
        kfr_ver, kfr_dtype = _kfr2_info(weights_head)
        has_search = "kf_search_config" in exports
        has_logits = "kf_logits" in exports
        has_eval = "kf_evaluation" in exports and "kf_configure" in exports
        has_matrix = "kf_matrix_config" in exports
        combined = hashlib.sha256(f"{wasm_hash}/{weights_hash}".encode("ascii")).hexdigest()
        model_id = f"imported-obs-{combined[:12]}"
        dtype_suffix = _dtype_tag(kfr_ver, kfr_dtype)
        ver_str = f"KFR2 v{kfr_ver}" if kfr_ver else "Observer"
        if dtype_suffix:
            ver_str = f"{ver_str} {dtype_suffix}"
        arch = f"{ver_str} · 搜索+评估" if (has_search and has_eval) else (f"{ver_str} · 策略网络" if has_logits else ver_str)
        search = {"settle": page_search, "safety": page_search, "shadow": False, "safetyHorizon": 12, "settleMs": 6} if has_search else None
        meta = {
            "id": model_id,
            "name": name[:60].strip() or "Imported AI",
            "kind": "observer",
            "storage": "disk",
            "arch": arch,
            "bytes": wasm_size + weights_size,
            "createdAt": datetime.now(timezone.utc).isoformat(),
            "fingerprint": f"observer-v1/{wasm_hash}/{weights_hash}",
            "kfrVersion": kfr_ver,
            "kfrDtype": kfr_dtype,
            "hasSearch": has_search,
            "hasLogits": has_logits,
            "hasEval": has_eval,
            "hasMatrix": has_matrix,
            "search": search,
            "matrix": bool(page_matrix and has_matrix),
            "assets": {
                "wasmUrl": f"{MODELS_API}/{model_id}/kfbot.wasm",
                "weightsUrl": f"{MODELS_API}/{model_id}/kfnet.bin",
            },
        }
        if extra:
            meta.update(extra)
        return meta

    def _build_observer_meta(self, wasm_path: Path, weights_path: Path, wasm_hash: str, weights_hash: str,
                             weights_size: int, weights_head: bytes, name: str,
                             page_search: bool = True, page_matrix: bool = False) -> dict:
        wasm_bytes = wasm_path.read_bytes()
        exports = _parse_wasm_exports(wasm_bytes)
        return self._build_observer_meta_from_exports(
            exports, len(wasm_bytes), wasm_hash, weights_hash, weights_size, weights_head,
            name=name, page_search=page_search, page_matrix=page_matrix,
        )

    def link_html_file(self, html_path: Path, display_name: str = "") -> list[dict]:
        """Zero-copy local HTML registration: indexes byte offsets of embedded base64
        assets into meta.json (~1 KB on disk) and streams decoded bytes on demand."""
        resolved = html_path.resolve()
        if not resolved.is_file():
            raise FileNotFoundError(str(resolved))
        bundles, page_search, page_matrix = self._scan_html_bundles(resolved)
        if not bundles:
            raise ValueError("未在该 HTML 中检测到内嵌的 KillfieldBot 模型（缺少 *-kfbot.wasm 与 *-kfnet.bin）")
        base_stem = re.sub(r"\.html?$", "", resolved.name, flags=re.I)
        imported: list[dict] = []
        with resolved.open("rb") as fh:
            for bundle in bundles:
                wasm_buf = bytearray()
                wasm_hash, wasm_size, _ = self._stream_b64_to_sink(
                    fh, bundle["wasm"][0], bundle["wasm"][1], wasm_buf.extend,
                )
                exports = _parse_wasm_exports(bytes(wasm_buf))
                weights_hash, weights_size, weights_head = self._stream_b64_to_sink(
                    fh, bundle["weights"][0], bundle["weights"][1], None,
                )
                detected = bundle["label"] or base_stem
                if display_name.strip():
                    name = f"{display_name.strip()} · {detected}" if len(bundles) > 1 else display_name.strip()
                else:
                    name = detected
                meta = self._build_observer_meta_from_exports(
                    exports, wasm_size, wasm_hash, weights_hash, weights_size, weights_head,
                    name=name, page_search=page_search, page_matrix=page_matrix,
                    extra={
                        "externalHtml": {
                            "path": str(resolved),
                            "wasm": [bundle["wasm"][0], bundle["wasm"][1]],
                            "weights": [bundle["weights"][0], bundle["weights"][1]],
                        },
                        "assetSizes": {
                            "kfbot.wasm": wasm_size,
                            "kfnet.bin": weights_size,
                        },
                    },
                )
                with self.lock:
                    dest = self._model_dir(meta["id"])
                    dest.mkdir(parents=True, exist_ok=True)
                    _write_record(dest / "meta.json", meta, "Model metadata")
                imported.append(meta)
        return imported

    def import_html_file(self, html_path: Path, filename: str, display_name: str = "") -> list[dict]:
        bundles, page_search, page_matrix = self._scan_html_bundles(html_path)
        if not bundles:
            raise ValueError("未在该 HTML 中检测到内嵌的 KillfieldBot 模型（缺少 *-kfbot.wasm 与 *-kfnet.bin）")
        base_stem = re.sub(r"\.html?$", "", Path(filename or "ImportedBot").name, flags=re.I)
        tmp_root = self.directory / ".tmp"
        tmp_root.mkdir(parents=True, exist_ok=True)
        imported: list[dict] = []
        with html_path.open("rb") as fh:
            for bundle in bundles:
                stage_dir = tmp_root / f"stage-{uuid.uuid4().hex}"
                stage_dir.mkdir(parents=True, exist_ok=True)
                try:
                    wasm_tmp = stage_dir / "kfbot.wasm"
                    bin_tmp = stage_dir / "kfnet.bin"
                    wasm_hash, _, _ = self._stream_b64_to_file(fh, bundle["wasm"][0], bundle["wasm"][1], wasm_tmp)
                    weights_hash, weights_size, weights_head = self._stream_b64_to_file(
                        fh, bundle["weights"][0], bundle["weights"][1], bin_tmp,
                    )
                    detected = bundle["label"] or base_stem
                    if display_name.strip():
                        name = f"{display_name.strip()} · {detected}" if len(bundles) > 1 else display_name.strip()
                    else:
                        name = detected
                    meta = self._build_observer_meta(
                        wasm_tmp, bin_tmp, wasm_hash, weights_hash, weights_size, weights_head,
                        name=name, page_search=page_search, page_matrix=page_matrix,
                    )
                    with self.lock:
                        dest = self._model_dir(meta["id"])
                        if dest.exists():
                            shutil.rmtree(dest)
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        stage_dir.replace(dest)
                        _write_record(dest / "meta.json", meta, "Model metadata")
                    imported.append(meta)
                except Exception:
                    shutil.rmtree(stage_dir, ignore_errors=True)
                    raise
        return imported

    def import_kfr2_bin(self, bin_path: Path, filename: str, display_name: str = "") -> list[dict]:
        head = bin_path.read_bytes()[:64] if bin_path.stat().st_size >= 64 else b""
        kfr_ver, kfr_dtype = _kfr2_info(head)
        if not kfr_ver:
            raise ValueError("该 .bin 文件不是 KFR2 模型权重（文件头非 KFR2）；Hybrid 权重请连同 manifest .json 一起选择或拖入")
        wasm_src = self._find_matching_wasm(kfr_ver, kfr_dtype)
        if wasm_src is None:
            dtype_str = _dtype_tag(kfr_ver, kfr_dtype) or f"dtype={kfr_dtype}"
            raise ValueError(
                f"检测到 KFR2 v{kfr_ver} ({dtype_str}) 权重，但尚未找到配套的推理 WASM；"
                "请先导入一次同系列单文件 .html（例如 KillfieldBot-T1.0-*.html）以注册对应运行时"
            )
        tmp_root = self.directory / ".tmp"
        tmp_root.mkdir(parents=True, exist_ok=True)
        stage_dir = tmp_root / f"stage-{uuid.uuid4().hex}"
        stage_dir.mkdir(parents=True, exist_ok=True)
        try:
            wasm_tmp = stage_dir / "kfbot.wasm"
            bin_tmp = stage_dir / "kfnet.bin"
            shutil.copy2(wasm_src, wasm_tmp)
            bin_path.replace(bin_tmp)
            wasm_hash = hashlib.sha256(wasm_tmp.read_bytes()).hexdigest()
            h = hashlib.sha256()
            weights_size = 0
            with bin_tmp.open("rb") as f:
                while chunk := f.read(4 * 1024 * 1024):
                    h.update(chunk)
                    weights_size += len(chunk)
            weights_hash = h.hexdigest()
            stem = re.sub(r"\.bin$", "", Path(filename or "KFR2Model").name, flags=re.I)
            name = display_name.strip() or stem
            meta = self._build_observer_meta(
                wasm_tmp, bin_tmp, wasm_hash, weights_hash, weights_size, head, name=name,
            )
            with self.lock:
                dest = self._model_dir(meta["id"])
                if dest.exists():
                    shutil.rmtree(dest)
                dest.parent.mkdir(parents=True, exist_ok=True)
                stage_dir.replace(dest)
                _write_record(dest / "meta.json", meta, "Model metadata")
            return [meta]
        except Exception:
            shutil.rmtree(stage_dir, ignore_errors=True)
            raise

    def _check_free_space(self, needed_bytes: int):
        self.directory.mkdir(parents=True, exist_ok=True)
        free = shutil.disk_usage(self.directory).free
        if free < needed_bytes:
            free_mb = max(0, round(free / (1024 * 1024)))
            need_mb = max(1, round(needed_bytes / (1024 * 1024)))
            raise ValueError(
                f"磁盘可用空间不足（当前剩余约 {free_mb} MB，导入此模型需要约 {need_mb} MB），请先清理磁盘空间后再导入。"
            )

    def import_html_stream(self, rfile, content_length: int, filename: str, display_name: str = "") -> list[dict]:
        """Single-pass streaming HTML importer: decodes base64 assets directly to disk
        without writing a 300MB+ temporary HTML copy (halves peak disk space & doubles speed)."""
        # Decoded binary is at most ~75% of the HTML size (+ tiny headroom).
        self._check_free_space(int(content_length * 0.72) + 8 * 1024 * 1024)
        base_stem = re.sub(r"\.html?$", "", Path(filename or "ImportedBot").name, flags=re.I)
        tmp_root = self.directory / ".tmp"
        tmp_root.mkdir(parents=True, exist_ok=True)
        work_dir = tmp_root / f"stream-{uuid.uuid4().hex}"
        work_dir.mkdir(parents=True, exist_ok=True)

        open_re = re.compile(rb'<script\b[^>]*\bid=["\']([a-zA-Z0-9_-]+)-(kfbot\.wasm|kfnet\.bin)["\'][^>]*>', re.I)
        search_re = re.compile(rb'KF_PAGE_SEARCH\s*=\s*(true|false)', re.I)
        matrix_re = re.compile(rb'KF_PAGE_MATRIX\s*=\s*(true|false)', re.I)

        head_buf = bytearray()
        page_search: bool | None = None
        page_matrix = False
        assets: dict[str, dict] = {}
        active: dict | None = None  # { prefix, kind, path, fh, hasher, size, head, carry }
        pending = b""
        remaining = content_length

        def close_active():
            nonlocal active
            if active is None:
                return
            try:
                if active["carry"]:
                    padded = active["carry"] + b"=" * ((4 - (len(active["carry"]) % 4)) % 4)
                    dec = base64.b64decode(padded)
                    active["fh"].write(dec)
                    active["hasher"].update(dec)
                    active["size"] += len(dec)
                    if len(active["head"]) < 64:
                        active["head"].extend(dec[:64 - len(active["head"])])
            finally:
                active["fh"].close()
            assets.setdefault(active["prefix"], {})[active["kind"]] = {
                "path": active["path"],
                "hash": active["hasher"].hexdigest(),
                "size": active["size"],
                "head": bytes(active["head"]),
            }
            active = None

        def feed_active_b64(raw_bytes: bytes):
            cleaned = re.sub(rb"\s+", b"", raw_bytes)
            if not cleaned:
                return
            combined = active["carry"] + cleaned
            usable = len(combined) - (len(combined) % 4)
            if usable > 0:
                dec = base64.b64decode(combined[:usable])
                active["fh"].write(dec)
                active["hasher"].update(dec)
                active["size"] += len(dec)
                if len(active["head"]) < 64:
                    active["head"].extend(dec[:64 - len(active["head"])])
            active["carry"] = combined[usable:]

        try:
            while remaining > 0 or pending:
                if remaining > 0:
                    chunk = rfile.read(min(2 * 1024 * 1024, remaining))
                    if not chunk:
                        raise ValueError("上传被中断")
                    remaining -= len(chunk)
                    if len(head_buf) < 180 * 1024:
                        head_buf.extend(chunk[:180 * 1024 - len(head_buf)])
                    buf = pending + chunk
                else:
                    buf = pending
                pending = b""
                cursor = 0
                n = len(buf)

                while cursor < n:
                    if active is not None:
                        close_idx = buf.find(b"</script>", cursor)
                        if close_idx >= 0:
                            feed_active_b64(buf[cursor:close_idx])
                            close_active()
                            cursor = close_idx + 9
                            continue
                        if remaining > 0:
                            # Keep last 16 bytes in case '</script>' straddles chunk boundary.
                            safe_end = max(cursor, n - 16)
                            if safe_end > cursor:
                                feed_active_b64(buf[cursor:safe_end])
                            pending = buf[safe_end:]
                            break
                        feed_active_b64(buf[cursor:])
                        close_active()
                        break

                    # Outside active asset tag: check page flags & next asset opening tag.
                    m = open_re.search(buf, cursor)
                    scan_end = m.start() if m else n
                    if b"KF_PAGE_SEARCH" in buf[cursor:scan_end]:
                        sm = search_re.search(buf, cursor, scan_end)
                        if sm:
                            page_search = sm.group(1).lower() == b"true"
                    if b"KF_PAGE_MATRIX" in buf[cursor:scan_end]:
                        mm = matrix_re.search(buf, cursor, scan_end)
                        if mm:
                            page_matrix = mm.group(1).lower() == b"true"

                    if not m:
                        if remaining > 0:
                            pending = buf[max(cursor, n - 256):]
                        break
                    # Wait for up to 112 bytes after tag to locate 'data:...;base64,' cleanly.
                    if remaining > 0 and n - m.end() < 112:
                        pending = buf[m.start():]
                        break
                    after_tag = m.end()
                    data_idx = buf.find(b"base64,", after_tag, after_tag + 112)
                    comma_idx = buf.find(b",", after_tag, after_tag + 112)
                    if data_idx >= 0:
                        payload_local = data_idx + 7
                    elif comma_idx >= 0:
                        payload_local = comma_idx + 1
                    else:
                        payload_local = after_tag
                    prefix = m.group(1).decode("ascii", "replace")
                    kind = "wasm" if m.group(2).lower() == b"kfbot.wasm" else "weights"
                    out_path = work_dir / f"{prefix}-{kind}.bin"
                    active = {
                        "prefix": prefix,
                        "kind": kind,
                        "path": out_path,
                        "fh": out_path.open("wb"),
                        "hasher": hashlib.sha256(),
                        "size": 0,
                        "head": bytearray(),
                        "carry": b"",
                    }
                    cursor = payload_local
                if remaining == 0 and not pending:
                    break

            if active is not None:
                close_active()

            head_text = bytes(head_buf).decode("utf-8", "replace")
            labels: dict[str, str] = {}
            for pattern in (
                r'<option[^>]*\bvalue="([^"]+)"[^>]*>([^<]+)</option>',
                r'data-value="([^"]+)"[^>]*>([^<]+)</button>',
            ):
                for lm in re.finditer(pattern, head_text, re.I):
                    key, val = lm.group(1).strip(), lm.group(2).strip()
                    if key and val and key not in labels:
                        labels[key] = val

            complete = [(prefix, pair) for prefix, pair in assets.items() if "wasm" in pair and "weights" in pair]
            if not complete:
                raise ValueError("未在该 HTML 中检测到内嵌的 KillfieldBot 模型（缺少 *-kfbot.wasm 与 *-kfnet.bin）")

            imported: list[dict] = []
            for prefix, pair in complete:
                stage_dir = tmp_root / f"stage-{uuid.uuid4().hex}"
                stage_dir.mkdir(parents=True, exist_ok=True)
                try:
                    wasm_dst = stage_dir / "kfbot.wasm"
                    bin_dst = stage_dir / "kfnet.bin"
                    pair["wasm"]["path"].replace(wasm_dst)
                    pair["weights"]["path"].replace(bin_dst)
                    detected = labels.get(prefix) or base_stem or prefix.upper()
                    if display_name.strip():
                        name = f"{display_name.strip()} · {detected}" if len(complete) > 1 else display_name.strip()
                    else:
                        name = detected
                    meta = self._build_observer_meta(
                        wasm_dst, bin_dst, pair["wasm"]["hash"], pair["weights"]["hash"],
                        pair["weights"]["size"], pair["weights"]["head"],
                        name=name, page_search=(page_search is not False), page_matrix=page_matrix,
                    )
                    with self.lock:
                        dest = self._model_dir(meta["id"])
                        if dest.exists():
                            shutil.rmtree(dest)
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        stage_dir.replace(dest)
                        _write_record(dest / "meta.json", meta, "Model metadata")
                    imported.append(meta)
                except Exception:
                    shutil.rmtree(stage_dir, ignore_errors=True)
                    raise
            return imported
        except OSError as error:
            if getattr(error, "errno", None) == 28:
                raise ValueError("磁盘可用空间不足，无法写入该模型，请清理磁盘空间后再试。") from error
            raise
        finally:
            if active is not None:
                try:
                    active["fh"].close()
                except OSError:
                    pass
            shutil.rmtree(work_dir, ignore_errors=True)

    def import_upload(self, rfile, content_length: int, filename: str, display_name: str = "") -> list[dict]:
        lower = (filename or "").lower()
        if lower.endswith((".pt", ".pth", ".ckpt")):
            raise ValueError(
                "PyTorch 训练权重 (.pt) 为原始 FP32 + 训练器检查点（约 900MB+），浏览器 WASM 无法直接推理。"
                "请直接拖入作者打包的单文件 .html（如 KillfieldBot-T1.0-33.6B-bf16.html）或转换后的 KFR2 权重 kfnet.bin。"
            )
        if not 0 < content_length <= MAX_MODEL_UPLOAD_BYTES:
            raise ValueError("模型文件大小无效（支持最大 2 GiB）")
        if lower.endswith((".html", ".htm")):
            return self.import_html_stream(rfile, content_length, filename, display_name)
        if not lower.endswith(".bin"):
            raise ValueError("本地流式导入支持单文件 .html 或 KFR2 .bin 权重")
        self._check_free_space(content_length + 8 * 1024 * 1024)
        tmp_root = self.directory / ".tmp"
        tmp_root.mkdir(parents=True, exist_ok=True)
        tmp_upload = tmp_root / f"upload-{uuid.uuid4().hex}.bin"
        try:
            remaining = content_length
            with tmp_upload.open("wb") as out:
                while remaining > 0:
                    chunk = rfile.read(min(2 * 1024 * 1024, remaining))
                    if not chunk:
                        raise ValueError("上传被中断")
                    out.write(chunk)
                    remaining -= len(chunk)
            return self.import_kfr2_bin(tmp_upload, filename, display_name)
        except OSError as error:
            if getattr(error, "errno", None) == 28:
                raise ValueError("磁盘可用空间不足，无法写入该模型，请清理磁盘空间后再试。") from error
            raise
        finally:
            tmp_upload.unlink(missing_ok=True)


def draft_handler(base, store: DraftStore, projects: ProjectStore | None = None, models: ModelStore | None = None, bridge=None):
    projects = projects if projects is not None else ProjectStore(store.directory.parent / "tas-projects")
    models = models if models is not None else ModelStore(
        store.directory.parent / "models",
        assets_dir=store.directory.parent.parent / "modified" / "viewer" / "assets",
    )
    if bridge is None and _LocalBotBridge is not None:
        bridge = _LocalBotBridge(models.directory)

    # Preferences are separate from tapes and unrelated browser settings.
    # Per-seat atomic files also allow separate ports to update different seats.
    def assist_path(seat):
        return store.directory.parent / f"tas-assist-source-{seat}.json"

    def read_assist_source(seat):
        try:
            with assist_path(seat).open(encoding="utf-8") as stream:
                saved = json.load(stream)
            source = saved.get("source") if isinstance(saved, dict) else None
            return source if isinstance(source, str) and ID.fullmatch(source) else None
        except (FileNotFoundError, UnicodeError, ValueError):
            return None

    class Handler(base):
        extensions_map = {
            **getattr(base, "extensions_map", {}),
            ".js": "text/javascript; charset=utf-8",
            ".mjs": "text/javascript; charset=utf-8",
            ".wasm": "application/wasm",
            ".json": "application/json; charset=utf-8",
            ".webmanifest": "application/manifest+json",
        }

        def _json(self, code, value):
            body = json.dumps(value, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return

        def copyfile(self, source, outputfile):
            try:
                shutil.copyfileobj(source, outputfile, length=1024 * 1024)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return

        def end_headers(self):
            path = urlparse(self.path).path.lower()
            headers = getattr(self, "_headers_buffer", ())
            if (self.command in ("GET", "HEAD") and path.endswith((".bin", ".wasm", ".kfv7"))
                    and headers and b" 200 " in headers[0]):
                self.send_header("Cache-Control", "public, max-age=604800")
            super().end_headers()

        def send_head(self):
            target = Path(self.translate_path(self.path)).resolve()
            if (target.is_relative_to(projects.directory) or target.is_relative_to(store.directory)
                    or target.is_relative_to(models.directory)):
                self.send_error(404)
                return None
            return super().send_head()

        def _send_binary(self, file_path: Path):
            size = file_path.stat().st_size
            ctype = self.extensions_map.get(file_path.suffix.lower(), "application/octet-stream")
            try:
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "public, max-age=604800")
                self.end_headers()
                with file_path.open("rb") as stream:
                    shutil.copyfileobj(stream, self.wfile, length=1024 * 1024)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return

        def _send_model_asset(self, spec: dict, filename: str, head_only: bool = False):
            if spec["kind"] == "file":
                if head_only:
                    size = spec["path"].stat().st_size
                    ctype = self.extensions_map.get(spec["path"].suffix.lower(), "application/octet-stream")
                    self.send_response(200)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Content-Length", str(size))
                    self.send_header("Cache-Control", "public, max-age=604800")
                    self.end_headers()
                    return
                self._send_binary(spec["path"])
                return
            ext = Path(filename).suffix.lower()
            ctype = self.extensions_map.get(ext, "application/octet-stream")
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(spec["size"]))
            self.send_header("Cache-Control", "public, max-age=604800")
            self.end_headers()
            if head_only:
                return
            try:
                with spec["path"].open("rb") as fh:
                    models._stream_b64_to_sink(fh, spec["start"], spec["end"], self.wfile.write, compute_hash=False)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return

        def do_HEAD(self):
            super().do_HEAD()

        def do_GET(self):
            path = urlparse(self.path).path
            if path == ASSIST_SOURCES_API:
                if not self._allow_local():
                    return
                try:
                    self._json(200, {"sources": [read_assist_source(seat) for seat in (0, 1)]})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path == MODELS_API or path.startswith(f"{MODELS_API}/"):
                if not self._allow_local():
                    return
                try:
                    if path == MODELS_API:
                        listed = list(models.list())
                        if bridge is not None:
                            listed.extend(bridge.list_models())
                        self._json(200, {"models": listed, "location": str(models.directory), "mode": "disk"})
                        return
                    if path.startswith(f"{BRIDGE_API}/"):
                        if bridge is None:
                            self._json(404, {"error": "Local bridge unavailable"})
                            return
                        bparts = path.removeprefix(f"{BRIDGE_API}/").split("/")
                        if len(bparts) == 2 and bparts[1] == "status":
                            self._json(200, bridge.status(bparts[0]))
                            return
                        self._json(404, {"error": "Bridge endpoint not found"})
                        return
                    parts = path.removeprefix(f"{MODELS_API}/").split("/")
                    if len(parts) == 2:
                        self._send_model_asset(models.asset_spec(parts[0], parts[1]), parts[1])
                        return
                    self._json(404, {"error": "Model asset not found"})
                except FileNotFoundError:
                    self._json(404, {"error": "Model not found"})
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path == f"{PROJECTS_API}/paste-file":
                if not self._allow_local():
                    return
                try:
                    self._json(200, projects.paste_file())
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path == PROJECTS_API or path.startswith(f"{PROJECTS_API}/"):
                if not self._allow_local():
                    return
                try:
                    if path == PROJECTS_API:
                        self._json(200, {
                            "projects": projects.list(),
                            "location": str(projects.directory),
                            "mode": "disk",
                            "lastProjectId": projects.get_last_project_id(),
                        })
                    else:
                        self._json(200, projects.read(path.removeprefix(f"{PROJECTS_API}/")))
                except FileNotFoundError:
                    self._json(404, {"error": "Project not found"})
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path == "/api/tas/drafts":
                if not self._allow_local():
                    return
                self._json(200, {"drafts": store.list()})
                return
            if path.startswith("/api/tas/drafts/"):
                if not self._allow_local():
                    return
                try:
                    self._json(200, store.read(path.removeprefix("/api/tas/drafts/")))
                except FileNotFoundError:
                    self._json(404, {"error": "Draft not found"})
                except (OSError, ValueError) as error:
                    self._json(400, {"error": str(error)})
                return
            super().do_GET()

        def _allow_local(self):
            host = self.headers.get("Host", "")
            origin = self.headers.get("Origin")
            try:
                is_local = urlparse(f"//{host}").hostname in ("127.0.0.1", "localhost", "::1")
            except ValueError:
                is_local = False
            if not is_local or (origin and origin != f"http://{host}"):
                self._json(403, {"error": "Local TAS request required"})
                return False
            return True

        def do_POST(self):
            path = urlparse(self.path).path
            if path == ASSIST_SOURCES_API:
                if not self._allow_local():
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 1024 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Expected a small JSON preference")
                    payload = json.loads(self.rfile.read(length))
                    if not isinstance(payload, dict):
                        raise ValueError("Expected an object")
                    seat, source = payload.get("seat"), payload.get("source")
                    if type(seat) is not int or seat not in (0, 1) or not isinstance(source, str) or not ID.fullmatch(source):
                        raise ValueError("Invalid assist seat or source")
                    _write_record(assist_path(seat), {"source": source}, "Assist preference")
                    self._json(200, {"seat": seat, "source": source})
                except (UnicodeError, ValueError) as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path.startswith(f"{BRIDGE_API}/"):
                if not self._allow_local():
                    return
                if bridge is None:
                    self._json(404, {"error": "Local bridge unavailable"})
                    return
                try:
                    bparts = path.removeprefix(f"{BRIDGE_API}/").split("/")
                    if len(bparts) != 2:
                        self._json(404, {"error": "Bridge endpoint not found"})
                        return
                    model_id, action = bparts[0], bparts[1]
                    length = int(self.headers.get("Content-Length", "0"))
                    if action == "load":
                        if length > 0:
                            self.rfile.read(min(length, 8192))
                        self._json(200, bridge.load(model_id))
                        return
                    if action == "unload":
                        if length > 0:
                            self.rfile.read(min(length, 8192))
                        self._json(200, bridge.unload(model_id))
                        return
                    if action == "step":
                        if not 24 <= length <= 64 * 1024 * 1024:
                            raise ValueError("Invalid bridge step Content-Length")
                        payload = self.rfile.read(length)
                        if len(payload) != length:
                            raise ValueError("Truncated bridge step payload")
                        self._json(200, bridge.step(model_id, payload))
                        return
                    self._json(404, {"error": "Unknown bridge action"})
                except FileNotFoundError:
                    self._json(404, {"error": "Model not found"})
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except RuntimeError as error:
                    self._json(500, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path == f"{MODELS_API}/link-local":
                if not self._allow_local():
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 8192 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Expected small JSON payload")
                    payload = json.loads(self.rfile.read(length))
                    if not isinstance(payload, dict) or not isinstance(payload.get("path"), str):
                        raise ValueError("Expected path string")
                    imported = models.link_html_file(Path(payload["path"]), str(payload.get("name") or ""))
                    self._json(200, {"models": imported})
                except FileNotFoundError as error:
                    self._json(404, {"error": f"文件不存在：{error}"})
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path == f"{MODELS_API}/import":
                if not self._allow_local():
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    filename = unquote(self.headers.get("X-File-Name", ""))
                    display_name = unquote(self.headers.get("X-Display-Name", ""))
                    lower = filename.lower()
                    if lower.endswith((".pt", ".pth", ".ckpt")):
                        self.close_connection = True
                    imported = models.import_upload(self.rfile, length, filename, display_name)
                    self._json(200, {"models": imported})
                except ValueError as error:
                    self.close_connection = True
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self.close_connection = True
                    self._json(500, {"error": str(error)})
                return
            if path == f"{PROJECTS_API}/cleanup-history":
                if not self._allow_local():
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    payload = {}
                    if length > 0:
                        if length > 8192 or self.headers.get_content_type() != "application/json":
                            raise ValueError("Expected small JSON payload")
                        payload = json.loads(self.rfile.read(length))
                        if not isinstance(payload, dict):
                            raise ValueError("Expected an object")
                    keep_raw = payload.get("keepIds")
                    keep_ids = set(keep_raw) if isinstance(keep_raw, list) else set()
                    self._json(200, projects.cleanup_history(
                        max_count=int(payload.get("maxCount") or 0),
                        max_days=int(payload.get("maxDays") or 0),
                        keep_ids=keep_ids,
                    ))
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path == f"{PROJECTS_API}/copy-file":
                if not self._allow_local():
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= MAX_BYTES or self.headers.get_content_type() != "application/json":
                        raise ValueError("Expected JSON payload, at most 32 MiB")
                    payload = json.loads(self.rfile.read(length))
                    if not isinstance(payload, dict):
                        raise ValueError("Expected an object")
                    self._json(200, projects.copy_file(
                        identifier=payload.get("id"),
                        title=payload.get("title"),
                        project=payload.get("project"),
                    ))
                except FileNotFoundError:
                    self._json(404, {"error": "Project not found"})
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path == f"{PROJECTS_API}/active":
                if not self._allow_local():
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 1024 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Expected small JSON payload")
                    payload = json.loads(self.rfile.read(length))
                    if not isinstance(payload, dict):
                        raise ValueError("Expected an object")
                    raw_id = payload.get("id", "")
                    if not isinstance(raw_id, str):
                        raise ValueError("Invalid project ID")
                    self._json(200, projects.set_last_project_id(raw_id))
                except (UnicodeError, ValueError) as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path == f"{PROJECTS_API}/reveal":
                if not self._allow_local():
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    payload = {}
                    if length > 0:
                        if length > 4096 or self.headers.get_content_type() != "application/json":
                            raise ValueError("Expected small JSON payload")
                        payload = json.loads(self.rfile.read(length))
                        if not isinstance(payload, dict):
                            raise ValueError("Expected an object")
                    self._json(200, projects.reveal(payload.get("id")))
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path not in ("/api/tas/drafts", PROJECTS_API):
                self._json(404, {"error": "Unknown endpoint"})
                return
            if not self._allow_local():
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_BYTES or self.headers.get_content_type() != "application/json":
                    raise ValueError("Expected JSON, at most 32 MiB")
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict):
                    raise ValueError("Expected an object")
                self._json(200, (projects if path == PROJECTS_API else store).save(payload))
            except ProjectConflict as error:
                self._json(409, {"error": str(error)})
            except ValueError as error:
                self._json(400, {"error": str(error)})
            except OSError as error:
                self._json(500 if path == PROJECTS_API else 400, {"error": str(error)})

        def do_PATCH(self):
            path = urlparse(self.path).path
            if not path.startswith(f"{PROJECTS_API}/"):
                self._json(404, {"error": "Unknown endpoint"})
                return
            if not self._allow_local():
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 8192 or self.headers.get_content_type() != "application/json":
                    raise ValueError("Expected small JSON metadata patch")
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict):
                    raise ValueError("Expected an object")
                self._json(200, projects.update_meta(path.removeprefix(f"{PROJECTS_API}/"), payload))
            except FileNotFoundError:
                self._json(404, {"error": "Project not found"})
            except ValueError as error:
                self._json(400, {"error": str(error)})
            except OSError as error:
                self._json(500, {"error": str(error)})

        def do_DELETE(self):
            path = urlparse(self.path).path
            if path == "/api/tas/drafts":
                if not self._allow_local():
                    return
                try:
                    self._json(200, store.clear())
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path.startswith("/api/tas/drafts/"):
                if not self._allow_local():
                    return
                try:
                    self._json(200, store.delete(path.removeprefix("/api/tas/drafts/")))
                except FileNotFoundError:
                    self._json(404, {"error": "Draft not found"})
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if path.startswith(f"{MODELS_API}/"):
                if not self._allow_local():
                    return
                try:
                    model_id = path.removeprefix(f"{MODELS_API}/")
                    if bridge is not None and bridge.has_model(model_id):
                        self._json(200, bridge.delete_model(model_id))
                    else:
                        self._json(200, models.delete(model_id))
                except FileNotFoundError:
                    self._json(404, {"error": "Model not found"})
                except ValueError as error:
                    self._json(400, {"error": str(error)})
                except OSError as error:
                    self._json(500, {"error": str(error)})
                return
            if not path.startswith(f"{PROJECTS_API}/"):
                self._json(404, {"error": "Unknown endpoint"})
                return
            if not self._allow_local():
                return
            try:
                self._json(200, projects.delete(path.removeprefix(f"{PROJECTS_API}/")))
            except FileNotFoundError:
                self._json(404, {"error": "Project not found"})
            except ValueError as error:
                self._json(400, {"error": str(error)})
            except OSError as error:
                self._json(500, {"error": str(error)})
    return Handler
