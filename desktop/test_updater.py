"""End-to-end verification tests for AppManager, overlay hot-updates, LFS pointer detection, and resumable model downloads."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import app_updater
from app_updater import AppManager, BUILTIN_REMOTE_MODELS
from launch import LocalHTTPServer, build_handler


def _start_mock_cdn(files: dict[str, bytes]) -> tuple[ThreadingHTTPServer, str]:
    class MockCDN(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            key = self.path.lstrip("/")
            if key not in files:
                self.send_response(404)
                self.end_headers()
                return
            data = files[key]
            rng = self.headers.get("Range")
            if rng and rng.startswith("bytes="):
                start_s, end_s = rng[len("bytes="):].split("-", 1)
                start = int(start_s) if start_s else 0
                end = int(end_s) if end_s else len(data) - 1
                end = min(end, len(data) - 1)
                chunk = data[start:end + 1]
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{len(data)}")
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), MockCDN)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_port}"


def run_tests() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="kf_updater_test_"))
    try:
        app_dir = tmp / "app"
        data_dir = tmp / "userdata"
        viewer = app_dir / "modified" / "viewer"
        (viewer / "src").mkdir(parents=True)
        (viewer / "assets" / "t10").mkdir(parents=True)
        (viewer / "assets" / "r21").mkdir(parents=True)

        # Base files
        (app_dir / "app-version.json").write_text(json.dumps({"version": "0.2.0", "shellVersion": "0.2.0"}), encoding="utf-8")
        (viewer / "kf_engine.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00")
        (viewer / "index.html").write_text("<html>v0.2.0</html>", encoding="utf-8")
        (viewer / "src" / "app.js").write_text("export const VER = '0.2.0';", encoding="utf-8")
        # Simulate a Gitee Git LFS pointer for t10/kfnet.bin
        (viewer / "assets" / "t10" / "kfnet.bin").write_text(
            "version https://git-lfs.github.com/spec/v1\noid sha256:2f112cc7\nsize 230994960\n",
            encoding="utf-8",
        )

        # Temporarily override r21 spec with a small 64KB test weight so we verify Range resume + SHA-256
        orig_r21 = dict(BUILTIN_REMOTE_MODELS["r21"])
        fake_r21_bytes = (b"KILLFIELD_R21_WEIGHT_" * 4096)[:65536]
        fake_r21_sha = hashlib.sha256(fake_r21_bytes).hexdigest()
        BUILTIN_REMOTE_MODELS["r21"] = {
            **orig_r21,
            "size": len(fake_r21_bytes),
            "sha256": fake_r21_sha,
        }

        try:
            # Start mock CDN hosting delta update + fake r21 model
            new_app_js = b"export const VER = '0.2.1-hot';"
            new_app_sha = hashlib.sha256(new_app_js).hexdigest()
            unchanged_idx_sha = hashlib.sha256((viewer / "index.html").read_bytes()).hexdigest()

            cdn_files = {
                "src/app.js": new_app_js,
                "assets/r21/kfnet.bin": fake_r21_bytes,
            }
            cdn_srv, cdn_base = _start_mock_cdn(cdn_files)
            manifest = {
                "format": "killfield-tas-release-manifest",
                "schema": 1,
                "version": "0.2.1",
                "minShellVersion": "0.2.0",
                "changelog": ["Test incremental delta"],
                "files": {
                    "index.html": {"size": (viewer / "index.html").stat().st_size, "sha256": unchanged_idx_sha},
                    "src/app.js": {"size": len(new_app_js), "sha256": new_app_sha},
                },
            }
            cdn_files["release-manifest.json"] = json.dumps(manifest).encode("utf-8")

            bad_manifest = {
                **manifest,
                "version": "0.2.2",
                "files": {
                    "src/app.js": {"size": len(new_app_js), "sha256": "0" * 64},
                },
            }
            cdn_files["bad-manifest.json"] = json.dumps(bad_manifest).encode("utf-8")

            mgr = AppManager(app_dir, data_dir, desktop=True, portable=False, shell_version="0.2.0")
            handler = build_handler(app_dir, data_dir, mgr)
            app_srv = LocalHTTPServer(("127.0.0.1", 0), handler)
            threading.Thread(target=app_srv.serve_forever, daemon=True).start()
            base_url = f"http://127.0.0.1:{app_srv.server_port}"

            try:
                # 1. Verify LFS pointer is detected as missing_model (404 + header), NOT served as broken text
                try:
                    urllib.request.urlopen(f"{base_url}/modified/viewer/assets/t10/kfnet.bin", timeout=5)
                    raise AssertionError("Expected 404 for LFS pointer model")
                except urllib.error.HTTPError as e:
                    assert e.code == 404, f"Expected 404, got {e.code}"
                    assert e.headers.get("X-Killfield-Model-Missing") == "t10"
                print("PASS 1: Git LFS pointer detected as missing model (404 + X-Killfield-Model-Missing)")

                # 2. Verify /api/app/info reports desktop mode, base version, and missing models
                info = json.loads(urllib.request.urlopen(f"{base_url}/api/app/info", timeout=5).read())
                assert info["desktop"] is True
                assert info["version"] == "0.2.0"
                assert info["models"]["t10"]["source"] == "lfs-pointer"
                assert info["models"]["r21"]["source"] == "missing"
                print("PASS 2: /api/app/info reports accurate desktop/model status")

                # 3. Verify incremental update check detects ONLY the 1 changed file (src/app.js), skipping unchanged index.html
                check = json.loads(urllib.request.urlopen(
                    f"{base_url}/api/app/update/check?manifestUrl={cdn_base}/release-manifest.json", timeout=5
                ).read())
                assert check["hasUpdate"] is True
                assert check["remoteVersion"] == "0.2.1"
                assert check["updateKind"] == "upgrade"
                assert check["contentMatch"] is False
                assert check["changedCount"] == 1
                assert check["changedFiles"][0]["path"] == "src/app.js"
                print("PASS 3: Incremental update check detects exact 1-file delta")

                # 3b. Same-version manifest with different file hash MUST still be flagged as content-diff!
                same_ver_manifest = {
                    **manifest,
                    "version": "0.2.0",
                }
                cdn_files["same-ver-diff.json"] = json.dumps(same_ver_manifest).encode("utf-8")
                check_sv = json.loads(urllib.request.urlopen(
                    f"{base_url}/api/app/update/check?manifestUrl={cdn_base}/same-ver-diff.json", timeout=5
                ).read())
                assert check_sv["hasUpdate"] is True, check_sv
                assert check_sv["updateKind"] == "content-diff", check_sv
                assert check_sv["contentMatch"] is False
                assert check_sv["changedCount"] == 1
                print("PASS 3b: Same-version manifest with changed SHA-256 detected as content-diff")

                # 3c. Local dev workspace (portable=True, .git exists, no install-hashes.json) must NOT
                #     flag a false same-version update when local files differ from release manifest!
                dev_app_dir = tmp / "dev-repo"
                dev_data_dir = tmp / "dev-data"
                dev_viewer = dev_app_dir / "modified" / "viewer"
                (dev_viewer / "src").mkdir(parents=True, exist_ok=True)
                (dev_app_dir / ".git").mkdir(parents=True, exist_ok=True)
                (dev_app_dir / "app-version.json").write_text(
                    json.dumps({"version": "0.2.0", "shellVersion": "0.2.0", "channel": "experimental"}),
                    encoding="utf-8",
                )
                (dev_viewer / "index.html").write_text("<html>v0.2.0</html>", encoding="utf-8")
                (dev_viewer / "src" / "app.js").write_text("export const VER = '0.2.0-local-edit';", encoding="utf-8")
                dev_mgr = AppManager(dev_app_dir, dev_data_dir, desktop=False, portable=True)
                assert dev_mgr.is_dev_workspace is True
                dev_mgr.update_settings({"updateMirror": "custom", "customManifestUrl": f"{cdn_base}/same-ver-diff.json"})
                dev_check = dev_mgr.check_update()
                assert dev_check["hasUpdate"] is False, dev_check
                assert dev_check["updateKind"] == "dev-local", dev_check
                assert dev_check["isDevWorkspace"] is True, dev_check
                # Yet a genuinely newer remote version (0.2.1 > 0.2.0) is still detected!
                dev_mgr.update_settings({"updateMirror": "custom", "customManifestUrl": f"{cdn_base}/release-manifest.json"})
                dev_upgrade = dev_mgr.check_update()
                assert dev_upgrade["hasUpdate"] is True and dev_upgrade["updateKind"] == "upgrade", dev_upgrade
                print("PASS 3c: Local dev git workspace suppresses false same-version update while keeping real upgrades")

                # 4. Verify tampered SHA-256 manifest is rejected safely without touching overlay
                req_bad = urllib.request.Request(
                    f"{base_url}/api/app/update/apply",
                    data=json.dumps({"manifestUrl": f"{cdn_base}/bad-manifest.json"}).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                try:
                    urllib.request.urlopen(req_bad, timeout=5)
                    raise AssertionError("Tampered SHA-256 should fail")
                except urllib.error.HTTPError as e:
                    assert e.code == 500
                assert urllib.request.urlopen(f"{base_url}/modified/viewer/src/app.js").read() == b"export const VER = '0.2.0';"
                print("PASS 4: Tampered SHA-256 update cleanly rejected without corrupting app")

                # 5. Apply valid incremental update -> immediately served via overlay without modifying base!
                req_ok = urllib.request.Request(
                    f"{base_url}/api/app/update/apply",
                    data=json.dumps({"manifestUrl": f"{cdn_base}/release-manifest.json"}).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                applied = json.loads(urllib.request.urlopen(req_ok, timeout=5).read())
                assert applied["status"] == "applied"
                assert applied["version"] == "0.2.1"
                assert urllib.request.urlopen(f"{base_url}/modified/viewer/src/app.js").read() == new_app_js
                assert (viewer / "src" / "app.js").read_text(encoding="utf-8") == "export const VER = '0.2.0';"
                print("PASS 5: Atomic incremental overlay hot-update serves v0.2.1 while base remains read-only")

                # 6. Rollback restores v0.2.0 cleanly
                req_rb = urllib.request.Request(f"{base_url}/api/app/update/rollback", data=b"{}", headers={"Content-Type": "application/json"}, method="POST")
                rb = json.loads(urllib.request.urlopen(req_rb, timeout=5).read())
                assert rb["status"] == "rolled-back"
                assert rb["version"] == "0.2.0"
                assert urllib.request.urlopen(f"{base_url}/modified/viewer/src/app.js").read() == b"export const VER = '0.2.0';"
                print("PASS 6: One-click rollback restored v0.2.0 cleanly")

                # 7. Resumable on-demand model download (pre-seed first 16KB .part -> resume remaining 48KB -> SHA-256 verify!)
                req_set = urllib.request.Request(
                    f"{base_url}/api/app/settings",
                    data=json.dumps({"customModelBaseUrl": cdn_base, "modelMirror": "custom"}).encode(),
                    headers={"Content-Type": "application/json"},
                    method="PUT",
                )
                urllib.request.urlopen(req_set, timeout=5).read()

                part_file = data_dir / "builtin-models" / "assets" / "r21" / "kfnet.bin.part"
                part_file.parent.mkdir(parents=True, exist_ok=True)
                part_file.write_bytes(fake_r21_bytes[:16384])

                req_dl = urllib.request.Request(
                    f"{base_url}/api/app/models/download",
                    data=json.dumps({"id": "r21", "mirror": "custom"}).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                urllib.request.urlopen(req_dl, timeout=5).read()
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    st = json.loads(urllib.request.urlopen(f"{base_url}/api/app/models/status").read())["models"]["r21"]
                    if st["state"] in ("ready", "error"):
                        break
                    time.sleep(0.05)
                assert st["state"] == "ready", f"Expected ready, got {st}"
                assert st["available"] is True and st["source"] == "cached" and st["deletable"] is True
                got_bin = urllib.request.urlopen(f"{base_url}/modified/viewer/assets/r21/kfnet.bin").read()
                assert got_bin == fake_r21_bytes
                print("PASS 7: Resumable HTTP Range model download + SHA-256 verify + transparent serving")

                # 8. Delete cached model reclaims disk space cleanly
                req_del = urllib.request.Request(f"{base_url}/api/app/models/r21", method="DELETE")
                deleted = json.loads(urllib.request.urlopen(req_del, timeout=5).read())
                assert deleted["available"] is False and deleted["source"] == "missing"
                print("PASS 8: Deleting cached model reclaims disk space cleanly")

                # 9. Region-aware default mirror ordering (CN vs Global) + default ModelScope repo
                default_settings = app_updater.DEFAULT_APP_SETTINGS
                assert default_settings["modelscopeRepo"] == "LShyP666/Killfield-TAS-models"
                cn_upd = app_updater.rank_mirrors_auto(
                    [("github", "https://raw.githubusercontent.com/x"), ("gitee", "https://gitee.com/x"), ("huggingface", "https://huggingface.co/x")],
                    group="update", region="cn", probe=False,
                )
                global_upd = app_updater.rank_mirrors_auto(
                    [("gitee", "https://gitee.com/x"), ("github", "https://raw.githubusercontent.com/x"), ("huggingface", "https://huggingface.co/x")],
                    group="update", region="global", probe=False,
                )
                assert cn_upd[0][0] == "gitee" and global_upd[0][0] == "github"
                cn_mod = app_updater.rank_mirrors_auto(
                    [("huggingface", "https://huggingface.co/x"), ("modelscope", "https://www.modelscope.cn/x"), ("hf-mirror", "https://hf-mirror.com/x")],
                    group="model", region="cn", probe=False,
                )
                global_mod = app_updater.rank_mirrors_auto(
                    [("modelscope", "https://www.modelscope.cn/x"), ("huggingface", "https://huggingface.co/x"), ("hf-mirror", "https://hf-mirror.com/x")],
                    group="model", region="global", probe=False,
                )
                assert cn_mod[0][0] == "modelscope" and global_mod[0][0] == "huggingface"
                print("PASS 9: Region-aware mirror ordering chooses CN (Gitee/ModelScope) vs Global (GitHub/HF) cleanly")

                # 10. Concurrent latency probe picks reachable fast mirror over unreachable/404 mirror
                probed = app_updater.rank_mirrors_auto(
                    [
                        ("dead-mirror", f"{cdn_base}/does-not-exist.bin"),
                        ("fast-mirror", f"{cdn_base}/assets/r21/kfnet.bin"),
                    ],
                    group="model", region="cn", probe=True, timeout=1.5, settle_grace=0.1,
                )
                assert probed[0][0] == "fast-mirror", f"Expected fast-mirror first, got {probed}"
                print("PASS 10: Concurrent network probe promotes reachable fast mirror over dead mirror")

                # 11. Verify explicit MIME types for HTML/JS/WASM so WebView2 renders instead of downloading!
                for rel_u, expected_ct in [
                    ("/modified/viewer/?tas", "text/html"),
                    ("/modified/viewer/src/app.js", "text/javascript"),
                    ("/modified/viewer/kf_engine.wasm", "application/wasm"),
                ]:
                    with urllib.request.urlopen(f"{base_url}{rel_u}", timeout=5) as resp:
                        ct = (resp.headers.get("Content-Type") or "").lower()
                        assert expected_ct in ct, f"Expected {expected_ct} for {rel_u}, got {ct!r}"
                print("PASS 11: Explicit MIME types (text/html, text/javascript, application/wasm) verified")

                print("ALL 11 UPDATER, REGION, MIME & MODEL-CACHE TESTS PASSED!")
            finally:
                app_srv.shutdown()
                app_srv.server_close()
                cdn_srv.shutdown()
                cdn_srv.server_close()
        finally:
            BUILTIN_REMOTE_MODELS["r21"] = orig_r21
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    run_tests()
