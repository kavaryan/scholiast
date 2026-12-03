#!/usr/bin/env python3
"""Browser tests for the highlighter (run by `make test`).

Usage: python3 -I scripts/test.py [chrome-binary]

Serves the repository on localhost, opens each page in test/ in headless
Chrome and fails (exit 1) if any check in it fails. The harnesses load the
real files from src/ with the chrome.* APIs stubbed, so what runs is what
ships; each test "page load" is a fresh iframe sharing one storage stub, which
is how a reload can be tested in a single browser run.
"""
import functools
import html
import http.server
import os
import posixpath
import re
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PAGES = ["test/highlighter.html", "test/options.html"]
RESULTS_RE = re.compile(r'<pre id="results">(.*?)</pre>', re.S)
# Virtual time each harness may use. The highlighter harness waits about 32 s
# in all (virtual: the run itself takes a few real seconds), so leave room.
BUDGET_MS = 60000


# Only these are served: the rest of the repository (keys/ holds the signing
# key) is no business of a local web server, however short-lived.
SERVED = ("/src/", "/test/")


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_head(self):
        # Judged the way translate_path will read it: decoded and normalised,
        # so neither "/src/../keys" nor "/src/%2e%2e/keys" gets out.
        path = urllib.parse.unquote(self.path.split("?", 1)[0].split("#", 1)[0])
        if not posixpath.normpath(path).startswith(SERVED):
            self.send_error(404)
            return None
        return super().send_head()


def find_chrome(argv):
    if len(argv) > 1 and argv[1]:
        return argv[1]
    for name in ("google-chrome", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    sys.exit("Chrome/Chromium not found; run: make test CHROME=/path/to/chrome")


def main(argv):
    chrome = find_chrome(argv)
    handler = functools.partial(Quiet, directory=ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", 0), handler) as httpd:
        port = httpd.server_address[1]
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        failed = False
        with tempfile.TemporaryDirectory() as profile:
            for page in PAGES:
                print(f"== {page}")
                out = subprocess.run(
                    [chrome, "--headless=new", "--disable-gpu", "--no-sandbox",
                     "--no-first-run", "--disable-extensions",
                     f"--user-data-dir={profile}", f"--virtual-time-budget={BUDGET_MS}",
                     "--dump-dom", f"http://127.0.0.1:{port}/{page}"],
                    capture_output=True, text=True, timeout=180).stdout
                found = RESULTS_RE.search(out)
                if not found:
                    print("   no results: the page did not run")
                    failed = True
                    continue
                report = html.unescape(found.group(1)).strip()
                if report == "running...":
                    print(f"   did not finish within {BUDGET_MS} ms of virtual time (raise BUDGET_MS)")
                    failed = True
                    continue
                print("\n".join("   " + line for line in report.splitlines()))
                if "FAIL" in report or "ERROR" in report or "CHECKS PASSED" not in report:
                    failed = True
        httpd.shutdown()
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main(sys.argv)
