#!/usr/bin/env python3
"""The hub owner's tool: a hub is a folder of static files anyone can host.

Usage: python3 -I scripts/hub.py <command> ...

  use URL [--submit URL]   point the extension at the hub at URL: writes
                           src/js/hub-config.js (address, submit page, public
                           key) and the manifest's connect-src
  init DIR                 start an empty hub in DIR
  add DIR SET.json [--id ID]
                           publish a set (new, or a new version of ID)
  remove DIR ID            take a set off the hub
  sign DIR                 sign DIR/index.json again (after editing it by hand)
  demo DIR [--port N]      add a demo page and a demo set to DIR
  serve DIR [--port N]     serve DIR on 127.0.0.1 for testing; its submit page
                           saves what people share into DIR/submissions/

A hub folder holds:
  index.json      the list of sets: names, authors, counts, SHA-256 of each file
  index.sig       Ed25519 signature of index.json, made with keys/hub-signing.pem
  sets/<id>.json  the set files

The extension refuses a list without a valid signature, a list older than one
it has seen, and a set file whose SHA-256 is not the one in the list. Keep
keys/hub-signing.pem private and backed up: without it the hub can't change,
and a new key means a new build of the extension.
"""
import argparse
import base64
import collections
import datetime
import hashlib
import http.server
import json
import os
import re
import socketserver
import subprocess
import sys
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEY = os.path.join(ROOT, "keys", "hub-signing.pem")
CONFIG = os.path.join(ROOT, "src", "js", "hub-config.js")
MANIFEST = os.path.join(ROOT, "src", "manifest.json")

SET_FORMAT = "scholiast/set"
HUB_FORMAT = "scholiast/hub"
# The extension's own limits (src/js/sets.js): a set over them would be refused there.
MAX_BYTES = 2 * 1024 * 1024
MAX_PAGES = 1000
MAX_PER_PAGE = 200
MAX_TOTAL = 5000
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def die(msg):
    sys.exit("hub: " + msg)


def today():
    return datetime.date.today().isoformat()


# ------------------------------------------------------------------ signing

def ensure_key():
    if os.path.isfile(KEY):
        return
    os.makedirs(os.path.dirname(KEY), exist_ok=True)
    old = os.umask(0o077)
    try:
        subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", KEY], check=True)
    finally:
        os.umask(old)
    print(f"created the hub signing key {KEY} (keep it private and backed up)")


def public_key(key=KEY):
    der = subprocess.run(["openssl", "pkey", "-in", key, "-pubout", "-outform", "DER"],
                         check=True, capture_output=True).stdout
    return base64.b64encode(der[-32:]).decode()


def sign(hub, key=KEY):
    subprocess.run(["openssl", "pkeyutl", "-sign", "-inkey", key, "-rawin",
                    "-in", os.path.join(hub, "index.json"), "-out", os.path.join(hub, "index.sig")],
                   check=True)


# ------------------------------------------------------------------ the list

def read_index(hub):
    path = os.path.join(hub, "index.json")
    if not os.path.isfile(path):
        die(f"no hub in {hub} (run: hub.py init {hub})")
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_index(hub, index):
    index["version"] = int(index.get("version", 0)) + 1
    index["updated"] = today()
    with open(os.path.join(hub, "index.json"), "w", encoding="utf-8") as f:
        json.dump(index, f, ensure_ascii=False, indent=1)
        f.write("\n")
    sign(hub)
    print(f"index.json version {index['version']}, signed")


def check_set(data):
    """Enough checking to catch a set the extension would refuse."""
    if not isinstance(data, dict) or data.get("format") != SET_FORMAT or data.get("version") != 1:
        die(f"not a set file (format {SET_FORMAT}, version 1)")
    pages = data.get("pages")
    if not isinstance(pages, list) or not pages or len(pages) > MAX_PAGES:
        die(f"a set needs 1 to {MAX_PAGES} pages")
    total = 0
    for page in pages:
        if not isinstance(page, dict) or not isinstance(page.get("highlights"), list):
            die("a page without highlights")
        url = page.get("url")
        if not isinstance(url, str) or urllib.parse.urlsplit(url).scheme not in ("http", "https"):
            die(f"not a web address: {url!r}")
        if len(page["highlights"]) > MAX_PER_PAGE:
            die(f"more than {MAX_PER_PAGE} highlights on {url}")
        total += len(page["highlights"])
    if not total or total > MAX_TOTAL:
        die(f"a set needs 1 to {MAX_TOTAL} highlights")
    return total


def entry_for(set_id, data, raw):
    pages = data["pages"]
    tags = collections.Counter(t for p in pages for h in p["highlights"] if isinstance(h, dict)
                               for t in (h.get("tags") or []) if isinstance(t, str))
    hosts = collections.Counter(urllib.parse.urlsplit(p["url"]).hostname or "" for p in pages)
    return {
        "id": set_id,
        "name": str(data.get("name") or "Untitled")[:80],
        "author": str(data.get("author") or "")[:60],
        "description": str(data.get("description") or "")[:500],
        "highlights": sum(len(p["highlights"]) for p in pages),
        "pages": len(pages),
        "tags": [t for t, _ in tags.most_common(20)],
        "domains": [h for h, _ in hosts.most_common(20) if h],
        "sha256": hashlib.sha256(raw).hexdigest(),
        "bytes": len(raw),
        "updated": today(),
    }


def slug(text):
    s = re.sub(r"[^a-z0-9]+", "-", str(text).lower()).strip("-")[:64].strip("-")
    return s or "set"


# ------------------------------------------------------------------ commands

def cmd_use(args):
    url = args.url if args.url.endswith("/") else args.url + "/"
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("https", "http") or not parts.hostname:
        die("the hub address must be an http(s) URL")
    if parts.scheme == "http" and parts.hostname not in ("127.0.0.1", "localhost"):
        die("a hub on the internet must use https")
    if "'" in url or ";" in url or " " in url:
        die("unexpected characters in the hub address")
    submit = args.submit or url + "submit.html"
    if urllib.parse.urlsplit(submit).scheme not in ("https", "http") or "'" in submit:
        die("the submit page must be an http(s) URL")
    ensure_key()
    with open(CONFIG, "w") as f:
        f.write("// hub-config.js -- the hub this build downloads sets from. Written by\n"
                "// scripts/hub.py (make hub-use); `make check` requires the address to be the\n"
                "// manifest's connect-src, the only place the extension may connect to.\n"
                "window.SCH_HUB = {\n"
                f"  url: '{url}',\n"
                f"  submit: '{submit}',\n"
                f"  key: '{public_key()}'\n"
                "};\n")
    with open(MANIFEST) as f:
        manifest = json.load(f)
    manifest["content_security_policy"]["extension_pages"] = (
        "script-src 'self'; object-src 'self'; connect-src " + url +
        "; require-trusted-types-for 'script'; trusted-types 'none';")
    with open(MANIFEST, "w") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    print(f"the extension now uses the hub at {url}\n  submit page: {submit}\n  rebuild: make")


def cmd_init(args):
    ensure_key()
    os.makedirs(os.path.join(args.dir, "sets"), exist_ok=True)
    if os.path.isfile(os.path.join(args.dir, "index.json")):
        print(f"{args.dir} is a hub already")
        return
    write_index(args.dir, {"format": HUB_FORMAT, "version": 0, "sets": []})


def cmd_add(args):
    with open(args.file, "rb") as f:
        raw = f.read()
    if len(raw) > MAX_BYTES:
        die("the set file is larger than 2 MB")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        die("the set file is not JSON")
    check_set(data)
    index = read_index(args.dir)
    set_id = args.id or slug(data.get("name"))
    if not ID_RE.match(set_id):
        die(f"invalid id {set_id!r} (lower-case letters, digits and hyphens)")
    taken = {s["id"] for s in index["sets"]}
    if set_id in taken and not args.id:
        die(f"a set called {set_id!r} is on the hub already: to replace it, pass --id {set_id}")
    # Written out again, so the hub serves exactly what was checked.
    out = (json.dumps(data, ensure_ascii=False, indent=1) + "\n").encode("utf-8")
    os.makedirs(os.path.join(args.dir, "sets"), exist_ok=True)
    with open(os.path.join(args.dir, "sets", set_id + ".json"), "wb") as f:
        f.write(out)
    entry = entry_for(set_id, data, out)
    index["sets"] = [s for s in index["sets"] if s["id"] != set_id] + [entry]
    write_index(args.dir, index)
    print(f"published {set_id}: {entry['highlights']} highlights on {entry['pages']} pages")


def cmd_remove(args):
    index = read_index(args.dir)
    if args.id not in {s["id"] for s in index["sets"]}:
        die(f"no set {args.id!r} on the hub")
    index["sets"] = [s for s in index["sets"] if s["id"] != args.id]
    path = os.path.join(args.dir, "sets", args.id + ".json")
    if os.path.isfile(path):
        os.remove(path)
    write_index(args.dir, index)


def cmd_sign(args):
    read_index(args.dir)
    sign(args.dir)
    print("index.json signed")


DEMO_PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Red foxes</title>
<style>body { font: 18px/1.7 Georgia, serif; max-width: 640px; margin: 60px auto; padding: 0 20px; }</style>
</head><body>
<h1>Red foxes</h1>
<p>The red fox is the largest of the true foxes and one of the most widely distributed members of
the order Carnivora, present across the entire Northern Hemisphere.</p>
<p>Red foxes are usually together in pairs or small groups consisting of families, such as a mated
pair and their young, or a male with several females having kinship ties.</p>
<p>The species has a long history of association with humans, having been extensively hunted as a
pest and furbearer for many centuries, as well as being represented in human folklore.</p>
</body></html>
"""


def cmd_demo(args):
    os.makedirs(os.path.join(args.dir, "demo"), exist_ok=True)
    with open(os.path.join(args.dir, "demo", "article.html"), "w") as f:
        f.write(DEMO_PAGE)
    url = f"http://127.0.0.1:{args.port}/demo/article.html"
    demo = {
        "format": SET_FORMAT, "version": 1,
        "name": "Fox facts", "author": "Hub demo",
        "description": "Three highlights on the demo page that comes with the hub.",
        "pages": [{"url": url, "title": "Red foxes", "highlights": [
            {"text": "largest of the true foxes", "note": "Bigger than the arctic fox.",
             "tags": ["foxes", "size"], "highlighter": 1, "date": today(),
             "before": "The red fox is the ", "after": " and one of the most widely", "offset": 30},
            {"text": "pairs or small groups", "note": "", "tags": ["foxes", "behaviour"],
             "highlighter": 3, "date": today(), "before": "Red foxes are usually together in ",
             "after": " consisting of families", "offset": 230},
            {"text": "represented in human folklore", "note": "Reynard, kitsune, and many more.",
             "tags": ["folklore"], "highlighter": 4, "date": today(),
             "before": "as well as being ", "after": ".", "offset": 520},
        ]}],
    }
    path = os.path.join(args.dir, "demo", "fox-facts.json")
    with open(path, "w") as f:
        json.dump(demo, f, indent=1)
    args.file, args.id = path, "fox-facts"
    cmd_add(args)
    print(f"demo page: {url}")


SUBMIT_PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Share a set</title>
<style>body { font: 15px/1.5 system-ui, sans-serif; max-width: 520px; margin: 60px auto; padding: 0 20px; }
button { font: inherit; padding: 6px 14px; }</style></head><body>
<h1>Share a set</h1>
<p>Choose the set file you saved from Scholiast. The hub owner reviews it before it appears on the hub.</p>
<p><input type="file" id="file" accept=".json,application/json"> <button id="send">Send</button></p>
<p id="done"></p>
<script>
document.getElementById('send').onclick = async function () {
  const file = document.getElementById('file').files[0];
  if (!file) { return; }
  const res = await fetch('submit', { method: 'POST', body: await file.text() });
  document.getElementById('done').textContent = res.ok ? 'Sent. Thank you.' : 'Not sent: ' + await res.text();
};
</script></body></html>
"""


class HubHandler(http.server.SimpleHTTPRequestHandler):
    """Static files with CORS (as GitHub Pages sends them), never cached, and
    a submit page that keeps what is sent for the owner to review."""

    def log_message(self, fmt, *args):
        sys.stderr.write("hub: " + (fmt % args) + "\n")

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        if self.path.split("?", 1)[0] == "/submit.html":
            body = SUBMIT_PAGE.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.split("?", 1)[0].startswith("/submissions"):
            self.send_error(404)
            return
        super().do_GET()

    def do_POST(self):
        if self.path != "/submit":
            self.send_error(404)
            return
        size = int(self.headers.get("Content-Length") or 0)
        if not 0 < size <= MAX_BYTES:
            self.send_error(413, "the file must be under 2 MB")
            return
        raw = self.rfile.read(size)
        try:
            data = json.loads(raw.decode("utf-8"))
            ok = isinstance(data, dict) and data.get("format") == SET_FORMAT
        except (UnicodeDecodeError, ValueError):
            ok = False
        if not ok:
            self.send_error(400, "not a set file")
            return
        folder = os.path.join(self.directory, "submissions")
        os.makedirs(folder, exist_ok=True)
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        with open(os.path.join(folder, stamp + ".json"), "wb") as f:
            f.write(raw)
        self.log_message("new submission submissions/%s.json", stamp)
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()


def cmd_serve(args):
    read_index(args.dir)
    handler = lambda *a, **kw: HubHandler(*a, directory=os.path.abspath(args.dir), **kw)  # noqa: E731
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.ThreadingTCPServer(("127.0.0.1", args.port), handler) as httpd:
        print(f"hub at http://127.0.0.1:{args.port}/  (Ctrl+C stops it)")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


def main(argv):
    p = argparse.ArgumentParser(prog="hub.py", description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("use")
    s.add_argument("url")
    s.add_argument("--submit")
    s.set_defaults(fn=cmd_use)
    for name, fn in (("init", cmd_init), ("sign", cmd_sign)):
        s = sub.add_parser(name)
        s.add_argument("dir")
        s.set_defaults(fn=fn)
    s = sub.add_parser("add")
    s.add_argument("dir")
    s.add_argument("file")
    s.add_argument("--id")
    s.set_defaults(fn=cmd_add)
    s = sub.add_parser("remove")
    s.add_argument("dir")
    s.add_argument("id")
    s.set_defaults(fn=cmd_remove)
    for name, fn in (("demo", cmd_demo), ("serve", cmd_serve)):
        s = sub.add_parser(name)
        s.add_argument("dir")
        s.add_argument("--port", type=int, default=8765)
        s.set_defaults(fn=fn)
    args = p.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    main(sys.argv[1:])
