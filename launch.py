"""Local, relocatable launcher for Killfield TAS (the only build entry)."""
from __future__ import annotations

import argparse
import errno
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
import webbrowser
from draft_store import DraftStore, draft_handler

ROOT = Path(__file__).resolve().parent
TARGET = "modified/viewer/?tas"


class LocalHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> None:
    parser = argparse.ArgumentParser(description="Killfield TAS: watch, duel and frame editing")
    parser.add_argument("--port", type=int, default=8623)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("Port must be 0–65535")
    if not (ROOT / "modified" / "viewer" / "kf_engine.wasm").is_file():
        parser.error("Missing modified/viewer/kf_engine.wasm")
    handler = partial(draft_handler(SimpleHTTPRequestHandler, DraftStore(ROOT / "userdata" / "tas-drafts")), directory=str(ROOT))
    try:
        server = LocalHTTPServer(("127.0.0.1", args.port), handler)
    except OSError as error:
        if error.errno not in (errno.EADDRINUSE, 10048):
            raise
        print(f"Port {args.port} is busy. Selecting a free local port.", flush=True)
        server = LocalHTTPServer(("127.0.0.1", 0), handler)
    url = f"http://127.0.0.1:{server.server_port}/{TARGET}"
    print(f"Killfield TAS: {url}\nKeep this window open. Ctrl+C stops this server.", flush=True)
    if not args.no_browser:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nKillfield server stopped.", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
