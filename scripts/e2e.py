#!/usr/bin/env python3
"""End-to-end test of the built extension in real Chrome (run by `make e2e`).

Usage: python3 -I scripts/e2e.py <chrome-binary> <built-extension-dir>

The harnesses in test/ run src/ with the chrome.* APIs stubbed. This loads the
*built* extension into a real headless Chrome instead: real service worker,
real chrome.storage, real content-script registration, real mouse and keyboard
input. It is driven over the DevTools pipe (Extensions.loadUnpacked), because
branded Chrome ignores --load-extension. DNS resolves nothing but 127.0.0.1,
so no request can leave the machine, and every request any extension context
makes is recorded and checked.

Three runs:
  1. the build exactly as shipped: no site access, so nothing may run in pages;
  2. the build plus host access to all sites, standing in for "Bring highlights
     back automatically -> Turn on" in the settings (chrome.permissions.request
     needs a user gesture headless Chrome cannot give; Chrome reports either
     kind of grant identically through permissions.getAll(), which is what the
     extension acts on);
  3. the hub: a hub signed with a key made for the run, served on this machine
     by scripts/hub.py's own server, and the build pointed at it (the hub
     address, the content security policy and the key are the only changes).
     Sets are installed and drawn on a page; changed, forged and replayed hub
     files are refused; export, sharing, backup and restore go through files.
"""
import functools
import glob
import http.server
import json
import os
import re
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time

ARTICLE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Foxes, an article</title>
<style>body { font: 18px/1.7 Georgia, serif; margin: 0; }
main { max-width: 560px; margin: 140px 0 0 60px; }</style></head>
<body><main>
<h1>Foxes</h1>
<p id="p1">The quick brown fox jumps over the lazy dog, as every typist knows.</p>
<p id="p2">Later that day the <em>lazy dog</em> woke up and chased the fox away.</p>
</main></body></html>
"""
NOTE = "Remember the fox"

results = []


def check(name, ok, detail=""):
    ok = bool(ok)
    results.append(ok)
    print(("   PASS " if ok else "   FAIL ") + name + ("" if ok or not detail else "  (" + str(detail) + ")"))
    return ok


class CDPError(Exception):
    pass


class Chrome:
    """A headless Chrome driven over --remote-debugging-pipe."""

    def __init__(self, binary, profile):
        r1, w1 = os.pipe()          # commands:  us -> Chrome (its fd 3)
        r2, w2 = os.pipe()          # responses: Chrome -> us (its fd 4)

        def child_fds():
            os.dup2(r1, 3)
            os.dup2(w2, 4)

        self.proc = subprocess.Popen(
            [binary, "--headless=new", "--remote-debugging-pipe",
             "--enable-unsafe-extension-debugging", "--no-first-run",
             "--no-default-browser-check", "--disable-gpu", "--no-sandbox",
             "--disable-background-networking", "--disable-component-update",
             "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
             "--window-size=1280,900", f"--user-data-dir={profile}", "about:blank"],
            pass_fds=(3, 4), preexec_fn=child_fds,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.close(r1)
        os.close(w2)
        self.wfd, self.rfd = w1, r2
        self.cv = threading.Condition()
        self.replies = {}
        self.events = []
        self.next_id = 0
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        buf = bytearray()
        while True:
            try:
                chunk = os.read(self.rfd, 1 << 16)
            except OSError:
                return
            if not chunk:
                return
            buf += chunk
            while True:
                end = buf.find(b"\0")
                if end < 0:
                    break
                msg = json.loads(bytes(buf[:end]))
                del buf[:end + 1]
                with self.cv:
                    if "id" in msg:
                        self.replies[msg["id"]] = msg
                    else:
                        self.events.append(msg)
                    self.cv.notify_all()

    def send(self, method, params=None, session=None, timeout=30):
        with self.cv:
            self.next_id += 1
            mid = self.next_id
        msg = {"id": mid, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        data = json.dumps(msg).encode() + b"\0"
        while data:
            data = data[os.write(self.wfd, data):]
        with self.cv:
            if not self.cv.wait_for(lambda: mid in self.replies, timeout):
                raise CDPError(f"{method}: no reply in {timeout}s")
            reply = self.replies.pop(mid)
        if "error" in reply:
            raise CDPError(f"{method}: {reply['error'].get('message')}")
        return reply.get("result", {})

    def close(self):
        self.proc.kill()
        self.proc.wait()
        for fd in (self.wfd, self.rfd):
            try:
                os.close(fd)
            except OSError:
                pass

    # ------------------------------------------------------------ sessions

    def attach(self, target_id):
        session = self.send("Target.attachToTarget", {"targetId": target_id, "flatten": True})["sessionId"]
        for domain in ("Runtime", "Network"):
            try:
                self.send(f"{domain}.enable", session=session)
            except CDPError:
                pass
        return session

    def open_tab(self, url):
        target = self.send("Target.createTarget", {"url": url})["targetId"]
        return target, self.attach(target)

    def worker(self, ext_id, timeout=15):
        prefix = f"chrome-extension://{ext_id}/"
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for info in self.send("Target.getTargets")["targetInfos"]:
                if info["type"] == "service_worker" and info["url"].startswith(prefix):
                    return self.attach(info["targetId"])
            time.sleep(0.2)
        raise CDPError("the extension's service worker never started")

    def js(self, session, expression):
        res = self.send("Runtime.evaluate", {"expression": expression, "awaitPromise": True,
                                             "returnByValue": True}, session)
        if "exceptionDetails" in res:
            ex = res["exceptionDetails"]
            raise CDPError((ex.get("exception") or {}).get("description") or ex.get("text"))
        return res["result"].get("value")

    def content_js(self, session, ext_id, expression):
        """Evaluate in the extension's content-script world of a page (the
        newest one: a reload creates a fresh world)."""
        context = None
        with self.cv:
            events = list(self.events)
        for ev in events:
            if ev.get("sessionId") != session or ev["method"] != "Runtime.executionContextCreated":
                continue
            ctx = ev["params"]["context"]
            if (ctx.get("auxData") or {}).get("type") == "isolated" and \
                    ctx.get("origin", "").startswith(f"chrome-extension://{ext_id}"):
                context = ctx["id"]
        if context is None:
            raise CDPError("the content script's world was not found")
        res = self.send("Runtime.evaluate", {"expression": expression, "contextId": context,
                                             "awaitPromise": True, "returnByValue": True}, session)
        if "exceptionDetails" in res:
            raise CDPError(res["exceptionDetails"].get("text"))
        return res["result"].get("value")

    def poll(self, session, expression, timeout=8):
        deadline = time.monotonic() + timeout
        value = None
        while time.monotonic() < deadline:
            try:
                value = self.js(session, expression)
            except CDPError:
                value = None
            if value:
                return value
            time.sleep(0.1)
        return value

    # --------------------------------------------------------------- input

    # A move reports the left button only while it is held (a drag); a move
    # that says "left" otherwise is a drag to the page as well.
    def mouse(self, session, kind, x, y, pressed=False):
        button = "left" if pressed or kind != "mouseMoved" else "none"
        self.send("Input.dispatchMouseEvent", {
            "type": kind, "x": x, "y": y, "button": button,
            "buttons": 1 if pressed else 0, "clickCount": 1}, session)

    def click(self, session, x, y):
        self.mouse(session, "mouseMoved", x, y)
        self.mouse(session, "mousePressed", x, y, True)
        self.mouse(session, "mouseReleased", x, y)

    def drag_over(self, session, phrase):
        """Select `phrase` (its first occurrence) the way a person does: press
        before its first letter, drag, release after its last."""
        box = self.js(session, PHRASE_BOX % json.dumps(phrase))
        if not box:
            raise CDPError(f"phrase not on the page: {phrase}")
        x1, x2, y = box
        self.mouse(session, "mouseMoved", x1, y)
        self.mouse(session, "mousePressed", x1, y, True)
        for step in (0.33, 0.66, 1.0):
            self.mouse(session, "mouseMoved", x1 + (x2 - x1) * step, y, True)
        self.mouse(session, "mouseReleased", x2, y)

    def key(self, session, key, code):
        for kind in ("keyDown", "keyUp"):
            self.send("Input.dispatchKeyEvent", {"type": kind, "key": key, "code": code,
                                                 "windowsVirtualKeyCode": code_of(key)}, session)

    # Our toolbar lives in a *closed* shadow root: the page cannot reach it,
    # but DevTools can, so the test clicks its buttons like a person would.
    def ui_node(self, session, attr, value=None):
        root = self.send("DOM.getDocument", {"depth": -1, "pierce": True}, session)["root"]
        stack = [root]
        while stack:
            node = stack.pop()
            attrs = node.get("attributes") or []
            pairs = dict(zip(attrs[::2], attrs[1::2]))
            found = pairs.get(attr)
            if found is not None and (value is None or found == value or
                                      (attr == "class" and value in found.split())):
                return node, pairs
            stack.extend(node.get("children") or [])
            stack.extend(node.get("shadowRoots") or [])
        return None, None

    # Run a JS function (using `this`) on a node inside the closed shadow root.
    def ui_call(self, session, attr, value, fn):
        node, _ = self.ui_node(session, attr, value)
        if not node:
            raise CDPError(f"toolbar node [{attr}={value}] not found")
        obj = self.send("DOM.resolveNode", {"nodeId": node["nodeId"]}, session)["object"]
        res = self.send("Runtime.callFunctionOn", {"objectId": obj["objectId"], "functionDeclaration": fn,
                                                   "returnByValue": True}, session)
        return res["result"].get("value")

    def click_ui(self, session, attr, value):
        node, _ = self.ui_node(session, attr, value)
        if not node:
            raise CDPError(f"toolbar control [{attr}={value}] not found")
        quad = self.send("DOM.getBoxModel", {"nodeId": node["nodeId"]}, session)["model"]["border"]
        self.click(session, sum(quad[0::2]) / 4, sum(quad[1::2]) / 4)


def code_of(key):
    return {"Escape": 27, "Enter": 13, "ArrowUp": 38, "ArrowDown": 40}.get(key, 0)


# The hover panel, seen from inside the closed shadow root: null while hidden.
PEEK_STATE = """function () {
  if (this.hidden) return null;
  const sw = [...this.querySelectorAll('.sw')];
  return {
    bottom: this.getBoundingClientRect().bottom,
    swatches: sw.map(b => getComputedStyle(b.querySelector('i')).backgroundColor),
    pressed: sw.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.dataset.slot)
  };
}"""


# The toolbar where it shows on screen: the visual viewport's scale (a pinch
# zoom), the bar's box in screen pixels from the visible top-left, and the
# visible area's size in the same pixels.
BAR_ON_SCREEN = """function () {
  const r = this.getBoundingClientRect(), v = visualViewport, s = v.scale;
  return {scale: s, box: [(r.left - v.offsetLeft) * s, (r.top - v.offsetTop) * s,
                          (r.right - v.offsetLeft) * s, (r.bottom - v.offsetTop) * s],
          view: [v.width * s, v.height * s]};
}"""


# The note editor's width and its text box's height.
NOTE_SIZE = """function () { return [this.offsetWidth, this.querySelector('textarea').offsetHeight]; }"""


def same_box(a, b, slack=1.5):
    return all(abs(x - y) <= slack for x, y in zip(a, b))


def inside(box, view, edge=8):
    return box[0] >= edge - 0.5 and box[1] >= edge - 0.5 and \
        box[2] <= view[0] - edge + 0.5 and box[3] <= view[1] - edge + 0.5


PHRASE_BOX = """(() => {
  const want = %s;
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const at = n.data.indexOf(want);
    if (at < 0) continue;
    const r = document.createRange();
    r.setStart(n, at); r.setEnd(n, at + 1);
    const a = r.getBoundingClientRect();
    r.setStart(n, at + want.length - 1); r.setEnd(n, at + want.length);
    const b = r.getBoundingClientRect();
    return [a.left + 1, b.right - 1, (a.top + a.bottom) / 2];
  }
  return null;
})()"""

MARK_CENTER = """(() => {
  const m = [...document.querySelectorAll('mark.sch-hl')].find(m => m.textContent === %s);
  if (!m) return null;
  const r = m.getBoundingClientRect();
  return [r.left + r.width / 2, r.top + r.height / 2];
})()"""

INJECTED = "!!document.documentElement.style.getPropertyValue('--sch-hl-0')"
# What the toolbar button does in a tab without the script (js/background.js).
INJECT_AND_TOGGLE = """(async () => {
    const target = {tabId: %d};
    await chrome.scripting.insertCSS({target, files: ['css/highlights.css']});
    await chrome.scripting.executeScript({target, files: ['js/shared.js', 'js/highlighter.js']});
    return chrome.tabs.sendMessage(%d, {type: 'sch-toggle'});
})()"""
TOOLBAR = "!!document.getElementById('sch-ui')"


def serve(directory):
    handler = functools.partial(type("Quiet", (http.server.SimpleHTTPRequestHandler,),
                                     {"log_message": lambda *a: None}), directory=directory)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def requests_and_errors(chrome, sessions, origin, *also):
    """Every request made by an extension context or a page we opened, minus
    the page's own document, and every uncaught exception they raised."""
    allowed = (origin + "/", "chrome-extension://", "data:", "blob:", "about:") + tuple(o + "/" for o in also)
    foreign, errors, local = [], [], 0
    with chrome.cv:
        events = list(chrome.events)
    for ev in events:
        if ev.get("sessionId") not in sessions:
            continue
        if ev["method"] == "Network.requestWillBeSent":
            url = ev["params"]["request"]["url"]
            if not url.startswith(allowed):
                foreign.append(url)
            elif url.startswith(origin):
                local += 1
        elif ev["method"] == "Runtime.exceptionThrown":
            details = ev["params"]["exceptionDetails"]
            errors.append((details.get("exception") or {}).get("description") or details.get("text"))
        elif ev["method"] == "Runtime.consoleAPICalled" and ev["params"]["type"] in ("error", "warning"):
            errors.append(" ".join(str(a.get("value", a.get("description", ""))) for a in ev["params"]["args"]))
    # `local` proves the recorder was live: the page's own loads must show up.
    return foreign, errors, local


# Click an element of an extension page with the mouse, as a person would
# (downloads want a real click).
def click_el(chrome, session, selector):
    box = chrome.js(session, """(b => { if (!b) return null; b.scrollIntoView({block: 'center'});
        const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })
        (document.querySelector(%s))""" % json.dumps(selector))
    if not box:
        raise CDPError(f"nothing to click at {selector}")
    chrome.click(session, *box)


# Wait for a download to finish (Chrome renames it from .crdownload when done).
def wait_file(pattern, count=1, timeout=10):
    deadline = time.monotonic() + timeout
    files = []
    while time.monotonic() < deadline:
        files = sorted(glob.glob(pattern), key=os.path.getmtime)
        if len(files) >= count:
            time.sleep(0.2)
            return files
        time.sleep(0.1)
    return files


# ------------------------------------------------------------------- run 1

def run_as_shipped(binary, ext_dir, origin, work):
    print("== run 1: the build as shipped (no site access granted)")
    chrome = Chrome(binary, os.path.join(work, "profile-shipped"))
    try:
        ext_id = chrome.send("Extensions.loadUnpacked", {"path": ext_dir})["id"]
        check("1.1 Chrome loads the built extension", bool(ext_id))
        sw = chrome.worker(ext_id)
        check("1.2 service worker starts", True)

        scripts = chrome.js(sw, "chrome.scripting.getRegisteredContentScripts()")
        check("1.3 no content script registered for any site", scripts == [], scripts)
        origins = chrome.js(sw, "chrome.permissions.getAll().then(p => p.origins)")
        check("1.4 no host access held", origins == [], origins)

        tab, page = chrome.open_tab(origin + "/article.html")
        chrome.poll(page, "document.readyState === 'complete'")
        chrome.send("Page.reload", {}, page)     # a load the network recorder sees
        time.sleep(0.5)
        chrome.poll(page, "document.readyState === 'complete'")
        time.sleep(1.5)
        injected = chrome.js(page, INJECTED + " || !!document.querySelector('mark, #sch-ui')")
        check("1.5 nothing runs in a page you have not clicked the button on", injected is False)

        # Without host access the extension cannot even see a tab's URL, so the
        # article is found as the newest tab.
        tab_id = chrome.js(sw, "chrome.tabs.query({}).then(t => Math.max(...t.map(x => x.id)))")
        refused = chrome.js(sw, """chrome.scripting.executeScript({target: {tabId: %d}, func: () => 1})
            .then(() => 'ALLOWED', e => String(e && e.message))""" % tab_id)
        check("1.6 the extension cannot script a page without a click", refused != "ALLOWED", refused)
        covers = chrome.js(sw, "autoRestoreCovers(%s)" % json.dumps(origin + "/article.html"))
        check("1.7 the background knows highlights here only come back on a click", covers is False, covers)

        _, opts = chrome.open_tab(f"chrome-extension://{ext_id}/options.html")
        state = chrome.poll(opts, "(t => t.indexOf('Checking') ? t : '')(document.querySelector('#auto-state').textContent)")
        check("1.8 settings page reports auto-restore as off", (state or "").startswith("Off"), state)
        manifest = json.load(open(os.path.join(ext_dir, "manifest.json")))
        _, terms = chrome.open_tab(f"chrome-extension://{ext_id}/terms.html")
        want = "Version %s." % manifest.get("version_name", manifest["version"])
        version = chrome.poll(terms, "document.querySelector('#version').textContent")
        check("1.9 the terms page shows this build", version == want, [version, want])
        _, linked = chrome.open_tab(f"chrome-extension://{ext_id}/options.html#auto")
        target = chrome.poll(linked, "(t => t && t.id)(document.querySelector('.card:target'))")
        check("1.10 options.html#auto lands on the auto-restore setting", target == "auto", target)

        sessions = {sw, page, opts, terms, linked}
        foreign, errors, local = requests_and_errors(chrome, sessions, origin)
        check("1.11 no network request outside this machine", not foreign and local > 0, foreign or "recorder saw nothing")
        check("1.12 no errors in any extension context", not errors, errors)
    finally:
        chrome.close()


# ------------------------------------------------------------------- run 2

def stored_items(chrome, sw, key):
    return chrome.js(sw, "chrome.storage.local.get(%s).then(g => (g[%s] || {}).items || [])"
                     % (json.dumps(key), json.dumps(key)))


def wait_items(chrome, sw, key, predicate, timeout=6):
    deadline = time.monotonic() + timeout
    items = []
    while time.monotonic() < deadline:
        items = stored_items(chrome, sw, key)
        if predicate(items):
            return items
        time.sleep(0.1)
    return items


def run_with_access(binary, ext_dir, origin, work):
    print("== run 2: with site access granted (auto-restore on)")
    granted = os.path.join(work, "ext-granted")
    shutil.copytree(ext_dir, granted)
    manifest_path = os.path.join(granted, "manifest.json")
    manifest = json.load(open(manifest_path))
    manifest["host_permissions"] = ["<all_urls>"]
    json.dump(manifest, open(manifest_path, "w"), indent=2)

    downloads = os.path.join(work, "downloads")
    os.mkdir(downloads)
    chrome = Chrome(binary, os.path.join(work, "profile-granted"))
    sessions = set()
    try:
        # A tab that was already open before the extension arrived: a
        # registered content script only reaches pages loaded after it.
        _, early = chrome.open_tab(origin + "/article.html?opened=before")
        chrome.poll(early, "document.readyState === 'complete'")
        sessions.add(early)

        ext_id = chrome.send("Extensions.loadUnpacked", {"path": granted})["id"]
        sw = chrome.worker(ext_id)
        sessions.add(sw)
        scripts = chrome.poll(sw, "chrome.scripting.getRegisteredContentScripts()"
                                  ".then(s => s.length ? s : null)")
        ok = bool(scripts) and scripts[0]["id"] == "sch-auto-restore" and scripts[0]["matches"] == ["<all_urls>"]
        check("2.1 the grant registers the auto-restore script", ok, scripts)

        # The toolbar button's path: inject on demand, then toggle.
        early_id = chrome.js(sw, "chrome.tabs.query({url: '%s/article.html?opened=before'}).then(t => t[0].id)" % origin)
        chrome.js(sw, INJECT_AND_TOGGLE % (early_id, early_id))
        check("2.2 toolbar button path: injected files run and show the toolbar",
              chrome.poll(early, TOOLBAR) is True)

        url = origin + "/article.html"
        key = "page:" + url
        _, page = chrome.open_tab(url)
        sessions.add(page)
        check("2.3 auto-restore script runs as the page loads", chrome.poll(page, INJECTED) is True)
        check("2.4 no toolbar until you ask for it", chrome.js(page, TOOLBAR) is False)

        tab_id = chrome.js(sw, "chrome.tabs.query({url: '%s'}).then(t => t[0].id)" % url)
        reply = chrome.js(sw, "chrome.tabs.sendMessage(%d, {type: 'sch-toggle'})" % tab_id)
        check("2.5 the toolbar opens", chrome.poll(page, TOOLBAR) is True and reply == {"ok": True}, reply)

        chrome.drag_over(page, "quick brown fox")
        mark = chrome.poll(page, "(m => m ? [m.textContent, m.className] : null)(document.querySelector('mark.sch-hl'))")
        check("2.6 dragging over text highlights it", bool(mark) and mark[0] == "quick brown fox", mark)
        items = wait_items(chrome, sw, key, lambda it: len(it) == 1)
        check("2.7 autosaved to chrome.storage.local, no save step",
              len(items) == 1 and items[0]["text"] == "quick brown fox" and items[0]["color"] == 0, items)

        chrome.click_ui(page, "title", "Highlighter 3")
        chrome.drag_over(page, "lazy dog")
        items = wait_items(chrome, sw, key, lambda it: len(it) == 2)
        check("2.8 picking highlighter 3 then dragging uses it",
              len(items) == 2 and items[1]["text"] == "lazy dog" and items[1]["color"] == 2, items)
        time.sleep(0.7)

        x, y = chrome.js(page, MARK_CENTER % json.dumps("quick brown fox"))
        chrome.click(page, x, y)
        time.sleep(0.3)
        flag_before = chrome.js(page, "document.querySelectorAll('span.sch-note-flag').length")
        check("2.9 an empty note shows no icon", flag_before == 0, flag_before)
        chrome.send("Input.insertText", {"text": NOTE}, page)
        items = wait_items(chrome, sw, key, lambda it: it and it[0].get("note") == NOTE)
        check("2.10 typing in the note editor autosaves the note", bool(items) and items[0].get("note") == NOTE, items)
        check("2.11 a note icon appears once the note has text",
              chrome.poll(page, "document.querySelectorAll('span.sch-note-flag').length === 1") is True)
        check("2.12 the note text is not in the page's DOM",
              chrome.js(page, "document.documentElement.outerHTML.indexOf(%s) === -1" % json.dumps(NOTE)) is True)
        chrome.key(page, "Escape", "Escape")
        time.sleep(0.2)
        note, pairs = chrome.ui_node(page, "class", "note")
        check("2.13 Esc closes the note editor", bool(note) and "hidden" in pairs, pairs)

        # The note editor opens at its usual size, is resized by its edges and
        # corners (here a real drag on its bottom-right corner), and each note
        # keeps its own size; a click outside it closes it.
        x, y = chrome.js(page, MARK_CENTER % json.dumps("quick brown fox"))
        chrome.click(page, x, y)
        time.sleep(0.3)
        size0 = chrome.ui_call(page, "class", "note", NOTE_SIZE)
        check("2.14 a note opens at the usual size: 360 wide, a text box 150 high", size0 == [360, 150], size0)
        corner, _ = chrome.ui_node(page, "data-edge", "se")
        q = chrome.send("DOM.getBoxModel", {"nodeId": corner["nodeId"]}, page)["model"]["border"]
        cx, cy = sum(q[0::2]) / 4, sum(q[1::2]) / 4
        chrome.mouse(page, "mouseMoved", cx, cy)
        chrome.mouse(page, "mousePressed", cx, cy, True)
        for step in range(1, 5):
            chrome.mouse(page, "mouseMoved", cx + 15 * step, cy + 10 * step, True)
        chrome.mouse(page, "mouseReleased", cx + 60, cy + 40)
        size1 = chrome.ui_call(page, "class", "note", NOTE_SIZE)
        check("2.15 dragging the note editor's corner resizes it",
              same_box(size1, [size0[0] + 60, size0[1] + 40]), [size0, size1])
        want = {"width": size1[0], "height": size1[1]}
        items = wait_items(chrome, sw, key, lambda it: it and it[0].get("size") == want)
        check("2.16 ... and its size is stored with that highlight",
              bool(items) and items[0]["text"] == "quick brown fox" and items[0].get("size") == want, items)
        chrome.click(page, 30, 700)                         # blank page below the article
        time.sleep(0.2)
        _, pairs = chrome.ui_node(page, "class", "note")
        check("2.17 a click outside the note editor closes it", pairs is not None and "hidden" in pairs, pairs)
        chrome.click(page, x, y)
        time.sleep(0.3)
        size2 = chrome.ui_call(page, "class", "note", NOTE_SIZE)
        check("2.18 opened again, it has that size", size2 == size1, [size1, size2])
        chrome.key(page, "Escape", "Escape")
        time.sleep(0.2)
        lx, ly = chrome.js(page, MARK_CENTER % json.dumps("lazy dog"))
        chrome.click(page, lx, ly)
        time.sleep(0.3)
        other = chrome.ui_call(page, "class", "note", NOTE_SIZE)
        check("2.19 another highlight's note opens at the usual size", other == [360, 150], other)
        chrome.key(page, "Escape", "Escape")
        time.sleep(0.2)

        # The note editor and the hover panel, driven like a person would: the
        # text box stays inside its frame; the note's trash asks in a native
        # dialog (top layer) and then deletes only the note; tags are typed as
        # slugs, suggested from every page and removed with a chip's x; and the
        # hover panel's trash deletes the highlight.
        chrome.js(sw, """chrome.storage.local.set({'page:http://elsewhere.test/': {schema: 1,
            url: 'http://elsewhere.test/', title: 'Elsewhere', updated: 1, items: [{id: 'e1', color: 1,
            text: 'other', prefix: '', suffix: '', start: 0, note: '', tags: ['research-paper'], created: 1}]}})""")
        chrome.drag_over(page, "every typist")
        wait_items(chrome, sw, key, lambda it: len(it) == 3)
        time.sleep(0.7)
        x, y = chrome.js(page, MARK_CENTER % json.dumps("every typist"))
        chrome.click(page, x, y)
        time.sleep(0.3)
        fit = chrome.ui_call(page, "class", "note", """function () {
            const f = this.getBoundingClientRect(), t = this.querySelector('textarea').getBoundingClientRect();
            return [f.left, f.right, t.left, t.right]; }""")
        check("2.20 the note's text box sits inside its frame",
              bool(fit) and fit[2] >= fit[0] + 10 and fit[3] <= fit[1] - 10, fit)
        long_note = "https://example.test/" + "x" * 200
        chrome.send("Input.insertText", {"text": long_note}, page)
        time.sleep(0.2)
        wide = chrome.ui_call(page, "class", "note", """function () {
            const t = this.querySelector('textarea'); return [t.scrollWidth, t.clientWidth]; }""")
        check("2.21 ... and a long unbroken line wraps instead of scrolling sideways",
              bool(wide) and wide[0] <= wide[1], wide)
        trash = chrome.ui_call(page, "data-act", "note-delete", """function () {
            return !!this.closest('.note-head') && !!this.querySelector('svg') && !this.disabled; }""")
        check("2.22 the note's header has a trash icon, enabled once there is a note", trash is True, trash)

        def asking():
            node, pairs = chrome.ui_node(page, "class", "ask")
            if not node or "open" not in pairs:
                return None
            return chrome.ui_call(page, "class", "ask", "function () { return this.textContent; }")

        chrome.click_ui(page, "data-act", "note-delete")
        time.sleep(0.2)
        question = asking()
        check("2.23 the note's trash asks first, in a dialog above the page",
              bool(question) and question.startswith("Delete this note?"), question)
        chrome.key(page, "Escape", "Escape")
        time.sleep(0.2)
        _, pairs = chrome.ui_node(page, "class", "note")
        items = stored_items(chrome, sw, key)
        check("2.24 Esc answers the dialog only: the note and its editor stay",
              asking() is None and "hidden" not in pairs and items[2].get("note") == long_note, [pairs, items])
        chrome.click_ui(page, "data-act", "note-delete")
        time.sleep(0.2)
        chrome.click_ui(page, "data-act", "ask-yes")      # a real click, in the top layer
        items = wait_items(chrome, sw, key, lambda it: len(it) == 3 and it[2].get("note") == "")
        _, pairs = chrome.ui_node(page, "class", "note")
        flags = chrome.js(page, "document.querySelectorAll('span.sch-note-flag').length")
        check("2.25 clicking 'Delete note' deletes only the note, and closes the editor",
              len(items) == 3 and items[2]["text"] == "every typist" and items[2].get("note") == ""
              and "hidden" in pairs and flags == 1, [items, pairs, flags])

        def tags():
            items = stored_items(chrome, sw, key)
            return items[2].get("tags") if len(items) == 3 else None

        def wait_tags(want, timeout=4):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline and tags() != want:
                time.sleep(0.1)
            return tags()

        def suggested():
            return chrome.ui_call(page, "class", "suggest", """function () {
                return this.hidden ? [] : [...this.children].map(li => li.getAttribute('data-tag')); }""")

        chrome.click(page, x, y)
        time.sleep(0.3)
        chrome.click_ui(page, "class", "tag-input")
        chrome.send("Input.insertText", {"text": "Field Notes"}, page)
        chrome.key(page, "Enter", "Enter")
        got = wait_tags(["field-notes"])
        check("2.26 a typed tag becomes a slug, and Enter adds it", got == ["field-notes"], got)
        chrome.send("Input.insertText", {"text": "todo,"}, page)
        got = wait_tags(["field-notes", "todo"])
        check("2.27 a comma adds one too", got == ["field-notes", "todo"], got)
        chrome.send("Input.insertText", {"text": "rese"}, page)
        time.sleep(0.3)
        offered = suggested()
        check("2.28 a tag used on another page is suggested as you type", offered == ["research-paper"], offered)
        chrome.key(page, "ArrowDown", "ArrowDown")
        chrome.key(page, "Enter", "Enter")
        got = wait_tags(["field-notes", "todo", "research-paper"])
        check("2.29 arrow down and Enter add the suggestion", got == ["field-notes", "todo", "research-paper"], got)
        chrome.click_ui(page, "aria-label", "Remove tag todo")
        got = wait_tags(["field-notes", "research-paper"])
        check("2.30 clicking a chip's x removes that tag", got == ["field-notes", "research-paper"], got)
        chrome.send("Input.insertText", {"text": "to"}, page)
        time.sleep(0.3)
        offered = suggested()
        check("2.31 ... and a tag no longer used anywhere is no longer suggested", "todo" not in offered, offered)
        chrome.key(page, "Escape", "Escape")             # the suggestions
        chrome.key(page, "Escape", "Escape")             # the editor
        time.sleep(0.2)

        chrome.mouse(page, "mouseMoved", 5, 5)             # the pointer arrives from elsewhere
        chrome.mouse(page, "mouseMoved", x, y)
        peek = None
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and not peek:
            peek = chrome.ui_call(page, "class", "peek", PEEK_STATE)
            time.sleep(0.1)
        typist = """[...document.querySelectorAll('mark.sch-hl')].find(m => m.textContent === 'every typist')"""
        mark_top = chrome.js(page, typist + ".getBoundingClientRect().top")
        check("2.32 resting the pointer on a highlight shows a panel above it, with the five colours",
              bool(peek) and peek["bottom"] <= mark_top and len(peek["swatches"]) == 5
              and peek["swatches"][2] == "rgba(140, 210, 255, 0.95)", [peek, mark_top])
        check("2.33 ... the highlight's own colour marked", bool(peek) and peek["pressed"] == ["2"], peek)
        chrome.click_ui(page, "title", "Recolour with highlighter 5")
        items = wait_items(chrome, sw, key, lambda it: any(i["text"] == "every typist" and i["color"] == 4 for i in it))
        painted = chrome.js(page, "(m => [m.className, getComputedStyle(m).backgroundColor])(%s)" % typist)
        peek = chrome.ui_call(page, "class", "peek", PEEK_STATE)
        settings = chrome.js(sw, "chrome.storage.local.get('settings').then(r => r.settings)")
        check("2.34 clicking one recolours that highlight, in storage and on the page",
              any(i["text"] == "every typist" and i["color"] == 4 for i in items)
              and painted == ["sch-hl sch-c4", "rgba(255, 178, 112, 0.42)"], [items, painted])
        check("2.35 ... the panel stays with the new colour marked, and the highlighter in use is unchanged",
              bool(peek) and peek["pressed"] == ["4"] and settings.get("slot") == 2, [peek, settings])
        chrome.click_ui(page, "data-act", "hl-delete")
        time.sleep(0.2)
        question = asking()
        chrome.click_ui(page, "data-act", "ask-yes")
        items = wait_items(chrome, sw, key, lambda it: len(it) == 2)
        gone = chrome.js(page, """[document.querySelectorAll('mark.sch-hl').length,
            document.querySelectorAll('span.sch-note-flag').length,
            document.getElementById('p1').textContent]""")
        check("2.36 its trash asks first for a highlight with tags, then deletes it",
              bool(question) and "Its tags go with it." in question
              and [i["text"] for i in items] == ["quick brown fox", "lazy dog"], [question, items])
        check("2.37 ... from the page too, leaving its text",
              gone == [2, 1, "The quick brown fox jumps over the lazy dog, as every typist knows."], gone)

        chrome.send("Page.reload", {}, page)
        time.sleep(0.5)
        chrome.poll(page, "document.readyState === 'complete'")
        chrome.poll(page, INJECTED)
        restored = chrome.poll(page, """(() => {
            const m = [...document.querySelectorAll('mark.sch-hl')];
            return m.length >= 2 ? m.map(x => [x.textContent, x.closest('p').id, x.className]) : null;
        })()""")
        expect = [["quick brown fox", "p1"], ["lazy dog", "p1"]]
        check("2.38 after a reload both highlights come back, in the right place",
              bool(restored) and [r[:2] for r in restored] == expect, restored)
        check("2.39 ... in their own colours",
              bool(restored) and "sch-c0" in restored[0][2] and "sch-c2" in restored[1][2], restored)
        check("2.40 ... with the note icon",
              chrome.js(page, "document.querySelectorAll('span.sch-note-flag').length") == 1)
        check("2.41 ... and without opening the toolbar", chrome.js(page, TOOLBAR) is False)

        state = chrome.content_js(page, ext_id, "chrome.runtime.sendMessage({type: 'sch-auto-state'})")
        check("2.42 asked from the page, the background confirms auto-restore covers it",
              state == {"on": True}, state)

        chrome.js(sw, "chrome.tabs.sendMessage(%d, {type: 'sch-toggle'})" % tab_id)
        chrome.poll(page, TOOLBAR)
        time.sleep(0.4)
        _, pairs = chrome.ui_node(page, "class", "nudge")
        check("2.43 no 'turn on automatic restore' hint when it is already on",
              pairs is not None and "hidden" in pairs, pairs)
        chrome.click_ui(page, "data-mode", "erase")
        x, y = chrome.js(page, MARK_CENTER % json.dumps("lazy dog"))
        chrome.click(page, x, y)
        items = wait_items(chrome, sw, key, lambda it: len(it) == 1)
        check("2.44 the eraser removes a highlight from storage",
              len(items) == 1 and items[0]["text"] == "quick brown fox", items)
        check("2.45 ... and from the page, leaving its text",
              chrome.js(page, """[...document.querySelectorAll('mark.sch-hl')].length === 1 &&
                  document.getElementById('p1').textContent ===
                  'The quick brown fox jumps over the lazy dog, as every typist knows.'""") is True)

        # Pause mode: a drag only selects; picking a colour then highlights the
        # selection in it (a real press on the button must not lose it).
        chrome.click_ui(page, "data-mode", "pause")
        chrome.drag_over(page, "chased the fox")
        sel = chrome.js(page, "getSelection().toString()")
        chrome.click_ui(page, "title", "Highlighter 3")
        items = wait_items(chrome, sw, key, lambda it: len(it) == 2)
        check("2.46 in pause mode, picking a colour highlights the selected text in it",
              sel == "chased the fox" and [(i["text"], i["color"]) for i in items]
              == [("quick brown fox", 0), ("chased the fox", 2)], [sel, items])
        mark = chrome.js(page, """(m => m ? m.className : null)([...document.querySelectorAll('mark.sch-hl')]
            .find(m => m.textContent === 'chased the fox'))""")
        _, pen = chrome.ui_node(page, "title", "Highlighter 3")
        check("2.47 ... on the page, with the selection cleared and that highlighter on",
              bool(mark) and "sch-c2" in mark and chrome.js(page, "getSelection().isCollapsed") is True
              and (pen or {}).get("aria-pressed") == "true", [mark, pen])
        time.sleep(0.6)                                   # past the "just added" guard
        chrome.click_ui(page, "data-mode", "erase")
        x, y = chrome.js(page, MARK_CENTER % json.dumps("chased the fox"))
        chrome.click(page, x, y)
        wait_items(chrome, sw, key, lambda it: len(it) == 1)

        # Zoom. A pinch zoom magnifies the page under fixed elements and pans
        # across it: the toolbar must stay on screen, where it was and at its
        # own size. Browser zoom shrinks the page's viewport: the toolbar must
        # fit it. Either way it goes back to its place when the zoom ends.
        start = chrome.ui_call(page, "class", "bar", BAR_ON_SCREEN)
        chrome.click_ui(page, "title", "Highlighter 3")    # out of the eraser, which shows no hover panel
        fx, fy = chrome.js(page, MARK_CENTER % json.dumps("quick brown fox"))
        chrome.mouse(page, "mouseMoved", fx, fy)
        peek_width = None
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and not peek_width:
            peek_width = chrome.ui_call(page, "class", "peek", "function () { return this.hidden ? 0 : this.offsetWidth; }")
            time.sleep(0.1)
        chrome.mouse(page, "mouseMoved", 5, 5)
        time.sleep(0.6)
        chrome.send("Input.synthesizePinchGesture", {"x": fx, "y": fy, "scaleFactor": 2.5,
                                                     "relativeSpeed": 2000}, page)
        chrome.poll(page, "visualViewport.scale > 2.4")
        time.sleep(0.3)
        pinched = chrome.ui_call(page, "class", "bar", BAR_ON_SCREEN)
        check("2.48 pinch-zoomed in, the toolbar stays on screen where it was, at its own size",
              pinched["scale"] > 2.4 and same_box(pinched["box"], start["box"]) and
              inside(pinched["box"], pinched["view"]), [start, pinched])
        # The hover panel belongs to the text: it is magnified with it, and kept
        # on screen. (Pointer coordinates are page pixels from the visible top-left.)
        vx, vy = chrome.js(page, "[visualViewport.offsetLeft, visualViewport.offsetTop]")
        chrome.mouse(page, "mouseMoved", fx - vx - 3, fy - vy)
        chrome.mouse(page, "mouseMoved", fx - vx, fy - vy)
        peek = None
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and not peek:
            peek = chrome.ui_call(page, "class", "peek", """function () {
                if (this.hidden) return null;
                const r = this.getBoundingClientRect(), v = visualViewport, s = v.scale;
                const m = [...document.querySelectorAll('mark.sch-hl')].find(m => m.textContent === 'quick brown fox');
                return {width: r.width * s, box: [(r.left - v.offsetLeft) * s, (r.top - v.offsetTop) * s,
                        (r.right - v.offsetLeft) * s, (r.bottom - v.offsetTop) * s], view: [v.width * s, v.height * s],
                        gap: (m.getBoundingClientRect().top - r.bottom) * s};
            }""")
            time.sleep(0.1)
        check("2.49 ... while a highlight's hover panel is magnified with the page, just above it and on screen",
              bool(peek) and bool(peek_width) and abs(peek["width"] - peek_width * pinched["scale"]) < 2
              and 0 <= peek["gap"] <= 6 * pinched["scale"] and inside(peek["box"], peek["view"], edge=0),
              [peek_width, peek])
        chrome.mouse(page, "mouseMoved", 5, 5)
        time.sleep(0.6)
        chrome.click_ui(page, "data-mode", "pause")
        _, pause = chrome.ui_node(page, "data-mode", "pause")
        check("2.50 ... and a real click on it works", (pause or {}).get("aria-pressed") == "true", pause)
        grip, _ = chrome.ui_node(page, "class", "grip")
        q = chrome.send("DOM.getBoxModel", {"nodeId": grip["nodeId"]}, page)["model"]["border"]
        gx, gy = sum(q[0::2]) / 4, sum(q[1::2]) / 4
        chrome.mouse(page, "mouseMoved", gx, gy)
        chrome.mouse(page, "mousePressed", gx, gy, True)
        for step in range(1, 5):
            chrome.mouse(page, "mouseMoved", gx - 15 * step, gy + 5 * step, True)
        chrome.mouse(page, "mouseReleased", gx - 60, gy + 20)
        q = chrome.send("DOM.getBoxModel", {"nodeId": grip["nodeId"]}, page)["model"]["border"]
        moved = [sum(q[0::2]) / 4 - gx, sum(q[1::2]) / 4 - gy]
        chrome.mouse(page, "mousePressed", gx - 60, gy + 20, True)
        chrome.mouse(page, "mouseMoved", gx, gy, True)
        chrome.mouse(page, "mouseReleased", gx, gy)
        check("2.51 ... and dragged, it stays under the pointer",
              abs(moved[0] + 60) < 1.5 and abs(moved[1] - 20) < 1.5, moved)
        chrome.send("Input.synthesizePinchGesture", {"x": 400, "y": 300, "scaleFactor": 0.4,
                                                     "relativeSpeed": 2000}, page)
        chrome.poll(page, "visualViewport.scale < 1.01")
        time.sleep(0.3)
        back = chrome.ui_call(page, "class", "bar", BAR_ON_SCREEN)
        check("2.52 pinched back out, it is where it was", same_box(back["box"], start["box"]), [start, back])
        chrome.js(sw, "chrome.tabs.setZoom(%d, 4)" % tab_id)
        chrome.poll(page, "innerWidth < 400")
        time.sleep(0.3)
        zoomed = chrome.ui_call(page, "class", "bar", BAR_ON_SCREEN)
        close = chrome.ui_call(page, "data-act", "close", BAR_ON_SCREEN)
        check("2.53 at 400% browser zoom the toolbar wraps to fit the narrower page, every button on it",
              inside(zoomed["box"], zoomed["view"]) and inside(close["box"], zoomed["view"]) and
              zoomed["box"][3] - zoomed["box"][1] > start["box"][3] - start["box"][1], [zoomed, close])
        chrome.js(sw, "chrome.tabs.setZoom(%d, 1)" % tab_id)
        chrome.poll(page, "innerWidth > 1000")
        time.sleep(0.3)
        back = chrome.ui_call(page, "class", "bar", BAR_ON_SCREEN)
        check("2.54 back at 100%, it is where it was", same_box(back["box"], start["box"]), [start, back])

        _, opts = chrome.open_tab(f"chrome-extension://{ext_id}/options.html")
        sessions.add(opts)
        state = chrome.poll(opts, "(t => t.indexOf('Checking') ? t : '')(document.querySelector('#auto-state').textContent)")
        check("2.55 settings page reports auto-restore as on", (state or "").startswith("On for every site"), state)
        listed = chrome.poll(opts, "(p => p && p.textContent.indexOf(%s) !== -1)(document.querySelector('#mine-list .page'))"
                             % json.dumps(NOTE))
        check("2.56 settings page lists the page, highlight and note", listed is True)

        chrome.js(opts, """(() => { const i = document.querySelector('#swatches input');
            i.value = '#ff0000'; i.dispatchEvent(new Event('input')); })()""")
        live = chrome.poll(page, "document.documentElement.style.getPropertyValue('--sch-hl-0') === 'rgba(255,0,0,0.42)'")
        check("2.57 a colour changed in the settings repaints the open page live", live is True)

        chrome.send("Browser.setDownloadBehavior", {"behavior": "allow", "downloadPath": downloads})
        chrome.js(opts, "location.hash = 'settings'")
        click_el(chrome, opts, "#backup")
        found = wait_file(os.path.join(downloads, "scholiast-backup-*.json"))
        data = json.load(open(found[0])) if found else None
        ok = bool(data) and data.get("format") == "scholiast/backup"
        check("2.58 Back up downloads a backup file", ok, found)
        mine = [i for p in (data or {}).get("pages", []) for i in p.get("items", [])
                if i.get("text") == "quick brown fox"]
        check("2.59 the backup holds the highlight, its note, and the colours",
              len(mine) == 1 and mine[0].get("note") == NOTE and
              (data or {}).get("settings", {}).get("colors", [None])[0] == "#ff0000", [mine, (data or {}).get("settings")])

        # Auto-restore switched off (its script unregistered, as revoking the
        # grant does): highlights now come back only through the toolbar
        # button, and the toolbar must say they could come back by themselves.
        chrome.js(sw, "chrome.scripting.unregisterContentScripts({ids: ['sch-auto-restore']})")
        chrome.send("Page.reload", {}, page)
        time.sleep(0.5)
        chrome.poll(page, "document.readyState === 'complete'")
        time.sleep(1.0)
        check("2.60 with auto-restore off, a reload brings nothing back by itself",
              chrome.js(page, INJECTED + " || !!document.querySelector('mark.sch-hl')") is False)
        # Text selected (a real drag, nothing of ours on the page yet) before the
        # click: the click injects the script, which highlights the selection
        # with the last highlighter used (3, picked in 2.8) once it has loaded.
        chrome.drag_over(page, "every typist")
        sel = chrome.js(page, "getSelection().toString()")
        chrome.js(sw, INJECT_AND_TOGGLE % (tab_id, tab_id))
        check("2.61 the toolbar button brings them back",
              chrome.poll(page, "[...document.querySelectorAll('mark.sch-hl')]"
                                ".some(m => m.textContent === 'quick brown fox')") is True)
        items = wait_items(chrome, sw, key, lambda it: len(it) == 2)
        check("2.62 text selected before the click is highlighted with the last highlighter used",
              sel == "every typist" and [(i["text"], i["color"]) for i in items]
              == [("quick brown fox", 0), ("every typist", 2)], [sel, items])
        mark = chrome.js(page, """(m => m ? m.className : null)([...document.querySelectorAll('mark.sch-hl')]
            .find(m => m.textContent === 'every typist'))""")
        check("2.63 ... on the page, in that colour, with the selection cleared",
              bool(mark) and "sch-c2" in mark and chrome.js(page, "getSelection().isCollapsed") is True, mark)
        deadline = time.monotonic() + 5
        pairs = None
        while time.monotonic() < deadline:
            _, pairs = chrome.ui_node(page, "class", "nudge")
            if pairs is not None and "hidden" not in pairs:
                break
            time.sleep(0.1)
        check("2.64 ... and offers to bring them back automatically", pairs is not None and "hidden" not in pairs, pairs)
        chrome.click_ui(page, "data-act", "hint-on")      # a real click: hit-testing included
        opened = None
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not opened:
            opened = [t for t in chrome.send("Target.getTargets")["targetInfos"]
                      if t["url"] == f"chrome-extension://{ext_id}/options.html#auto"]
            time.sleep(0.1)
        _, pairs = chrome.ui_node(page, "class", "nudge")
        check("2.65 clicking 'Turn on' opens that setting and closes the hint",
              bool(opened) and pairs is not None and "hidden" in pairs, pairs)

        # Reloading the extension leaves the copy in this tab running, cut off
        # from it. It takes its toolbar away at the next event, and the toolbar
        # button then gives one toolbar and one hover panel, not two.
        chrome.send("Extensions.loadUnpacked", {"path": granted})
        time.sleep(1.5)
        sw = chrome.worker(ext_id)
        sessions.add(sw)
        x, y = chrome.js(page, MARK_CENTER % json.dumps("quick brown fox"))
        chrome.mouse(page, "mouseMoved", 5, 5)
        chrome.mouse(page, "mouseMoved", x, y)
        gone = chrome.poll(page, "document.querySelectorAll('#sch-ui').length === 0")
        check("2.66 after the extension is reloaded, the copy left in the tab removes its toolbar at the next event",
              gone is True, gone)
        chrome.js(sw, INJECT_AND_TOGGLE % (tab_id, tab_id))
        chrome.poll(page, TOOLBAR)
        chrome.mouse(page, "mouseMoved", 5, 5)
        time.sleep(0.4)
        chrome.mouse(page, "mouseMoved", x, y)
        time.sleep(0.8)
        root = chrome.send("DOM.getDocument", {"depth": -1, "pierce": True}, page)["root"]
        peeks, stack = 0, [root]
        while stack:
            node = stack.pop()
            attrs = node.get("attributes") or []
            pairs = dict(zip(attrs[::2], attrs[1::2]))
            if "peek" in pairs.get("class", "").split() and "hidden" not in pairs:
                peeks += 1
            stack.extend(node.get("children") or [])
            stack.extend(node.get("shadowRoots") or [])
        hosts = chrome.js(page, "document.querySelectorAll('#sch-ui').length")
        check("2.67 ... and the toolbar button then gives one toolbar and one hover panel",
              hosts == 1 and peeks == 1, [hosts, peeks])

        synced = chrome.js(sw, "chrome.storage.sync.get(null)")
        check("2.68 nothing is written to chrome.storage.sync", synced == {}, synced)
        foreign, errors, local = requests_and_errors(chrome, sessions, origin)
        check("2.69 no network request outside this machine", not foreign and local > 0, foreign or "recorder saw nothing")
        check("2.70 no errors in any extension context or page", not errors, errors)
    finally:
        chrome.close()


# ------------------------------------------------------------------- run 3

HUB_SETS = {
    "fox-notes": {
        "name": "Fox notes", "author": "Sam", "description": "About the fox.",
        "pages": [{"url": "{article}", "title": "Foxes", "highlights": [
            {"text": "brown fox", "note": "A red fox, really.", "tags": ["foxes"], "highlighter": 2,
             "date": "2026-11-02", "before": "The quick ", "after": " jumps over"},
            {"text": "chased the fox away", "note": "", "tags": [], "highlighter": 5,
             "date": "2026-11-02", "before": "woke up and ", "after": "."},
            # Overlaps a highlight of your own ("every typist").
            {"text": "typist knows", "note": "", "tags": ["typing"], "highlighter": 3,
             "date": "2026-11-03", "before": "as every ", "after": "."}]}]},
    "hostile": {
        "name": "<img src=x onerror=\"document.title='pwned'\">", "author": "\u202eevil",
        "description": "<script>window.pwned = 1</script>",
        "pages": [
            {"url": "javascript:document.title='pwned'", "title": "x", "highlights": [{"text": "x"}]},
            {"url": "{article}", "title": "<b>bold</b>", "highlights": [
                {"text": "lazy dog", "note": "<img src=x onerror=\"document.title='pwned'\"><script>window.pwned=1</script>"}]}]},
}
IMP_MARKS = """[...document.querySelectorAll('mark.sch-imp')].map(m => m.textContent).join('|')"""
OWN_MARKS = """[...document.querySelectorAll('mark.sch-hl')].map(m => m.textContent).join('|')"""
HUB_CARD_CLICK = """((name, label) => {
  const card = [...document.querySelectorAll('#hub-sets .set')].find(c => c.querySelector('h3').textContent === name);
  const b = card && [...card.querySelectorAll('button')].find(b => b.textContent === label);
  if (!b || b.disabled) return false;
  b.click();
  return true;
})(%s, %s)"""


def run_hub(binary, ext_dir, origin, work):
    print("== run 3: the hub (signed with a key made for this run, served on this machine)")
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import hub as hubtool

    keys = {}
    for name in ("owner", "stranger"):
        keys[name] = os.path.join(work, f"hub-{name}.pem")
        subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", keys[name]],
                       check=True, capture_output=True)
    hub_dir = os.path.join(work, "hub")
    os.makedirs(os.path.join(hub_dir, "sets"))
    article = origin + "/article.html"
    raw_sets, entries = {}, []
    for set_id, data in HUB_SETS.items():
        data = json.loads(json.dumps(data).replace("{article}", article))
        data = dict({"format": hubtool.SET_FORMAT, "version": 1}, **data)
        raw = json.dumps(data, ensure_ascii=False, indent=1).encode()
        raw_sets[set_id] = raw
        open(os.path.join(hub_dir, "sets", set_id + ".json"), "wb").write(raw)
        entries.append(hubtool.entry_for(set_id, data, raw))

    def publish(version, signer="owner", sets=entries):
        index = {"format": hubtool.HUB_FORMAT, "version": version, "updated": "2026-12-03", "sets": sets}
        open(os.path.join(hub_dir, "index.json"), "w").write(json.dumps(index, indent=1))
        hubtool.sign(hub_dir, keys[signer])

    publish(5)
    good_index = open(os.path.join(hub_dir, "index.json"), "rb").read()
    good_sig = open(os.path.join(hub_dir, "index.sig"), "rb").read()

    seen = []

    class Recorder(hubtool.HubHandler):
        def log_message(self, *args):
            pass

        def record(self):
            seen.append((self.command, self.path.split("?", 1)[0], self.headers.get("Origin") or "",
                         self.headers.get("Cookie"), self.headers.get("Referer")))

        def do_GET(self):
            self.record()
            super().do_GET()

        def do_POST(self):
            self.record()
            super().do_POST()

    socketserver.ThreadingTCPServer.daemon_threads = True
    hubd = socketserver.ThreadingTCPServer(("127.0.0.1", 0),
                                           functools.partial(Recorder, directory=hub_dir))
    threading.Thread(target=hubd.serve_forever, daemon=True).start()
    hub_origin = f"http://127.0.0.1:{hubd.server_address[1]}"
    hub_url = hub_origin + "/"

    # The build, pointed at this hub, with site access (to draw sets on pages).
    built = os.path.join(work, "ext-hub")
    shutil.copytree(ext_dir, built)
    open(os.path.join(built, "js", "hub-config.js"), "w").write(
        "window.SCH_HUB = {\n  url: '%s',\n  submit: '%ssubmit.html',\n  key: '%s'\n};\n"
        % (hub_url, hub_url, hubtool.public_key(keys["owner"])))
    manifest_path = os.path.join(built, "manifest.json")
    manifest = json.load(open(manifest_path))
    csp = manifest["content_security_policy"]["extension_pages"]
    manifest["content_security_policy"]["extension_pages"] = re.sub(r"connect-src [^;]*;", f"connect-src {hub_url};", csp)
    manifest["host_permissions"] = ["<all_urls>"]
    json.dump(manifest, open(manifest_path, "w"), indent=2)

    downloads = os.path.join(work, "downloads-hub")
    os.mkdir(downloads)
    chrome = Chrome(binary, os.path.join(work, "profile-hub"))
    sessions = set()
    try:
        ext_id = chrome.send("Extensions.loadUnpacked", {"path": built})["id"]
        sw = chrome.worker(ext_id)
        sessions.add(sw)
        chrome.poll(sw, "chrome.scripting.getRegisteredContentScripts().then(s => s.length > 0)")
        chrome.send("Browser.setDownloadBehavior", {"behavior": "allow", "downloadPath": downloads})

        # Two highlights of your own on the article first.
        _, page = chrome.open_tab(article)
        sessions.add(page)
        chrome.poll(page, INJECTED)
        tab_id = chrome.js(sw, "chrome.tabs.query({url: '%s'}).then(t => t[0].id)" % article)
        chrome.js(sw, "chrome.tabs.sendMessage(%d, {type: 'sch-toggle'})" % tab_id)
        chrome.poll(page, TOOLBAR)
        key = "page:" + article
        chrome.drag_over(page, "lazy dog")
        wait_items(chrome, sw, key, lambda it: len(it) == 1)
        chrome.drag_over(page, "every typist")
        own = wait_items(chrome, sw, key, lambda it: len(it) == 2)

        _, opts = chrome.open_tab(f"chrome-extension://{ext_id}/options.html#hub")
        sessions.add(opts)
        chrome.poll(opts, "document.readyState === 'complete' && !document.querySelector('#view-hub').hidden")
        time.sleep(1.0)
        check("3.1 nothing is asked of the hub before you click Refresh", seen == [] and len(own) == 2, [seen, own])

        chrome.js(opts, "document.querySelector('#hub-refresh').click()")
        listed = chrome.poll(opts, "document.querySelectorAll('#hub-sets .set').length === 2")
        check("3.2 Refresh downloads the signed hub list and shows its sets", listed is True,
              chrome.js(opts, "document.querySelector('#hub-status').textContent"))

        hostile = json.loads(raw_sets["hostile"])["name"]
        chrome.js(opts, HUB_CARD_CLICK % (json.dumps(hostile), json.dumps("View")))
        rows = chrome.poll(opts, "document.querySelectorAll('#hub-list .item').length")
        shown = chrome.js(opts, """({
            name: document.querySelector('#hub-set h3').textContent,
            by: document.querySelector('#hub-set .by').textContent,
            desc: document.querySelector('#hub-set .desc').textContent,
            note: document.querySelector('#hub-list .note').textContent,
            pages: [...document.querySelectorAll('#hub-list .page')].length,
            markup: document.querySelectorAll('#view-hub img, #view-hub script, #view-hub b').length,
            title: document.title, pwned: !!window.pwned })""")
        check("3.3 a set can be looked at before installing; markup in it is shown as text and nothing runs",
              rows == 1 and shown["name"] == hostile and shown["note"].startswith("<img") and
              shown["desc"].startswith("<script>") and shown["markup"] == 0 and
              shown["title"] != "pwned" and not shown["pwned"], shown)
        check("3.4 its page that is not a web page is left out, and the text-direction trick is removed",
              shown["pages"] == 1 and shown["by"] == "evil", shown)

        chrome.js(opts, "document.querySelector('#hub-back').click()")
        chrome.js(opts, HUB_CARD_CLICK % (json.dumps("Fox notes"), json.dumps("Install")))
        meta = chrome.poll(sw, "chrome.storage.local.get('set:fox-notes').then(g => g['set:fox-notes'] || null)")
        check("3.5 Install keeps the set", bool(meta) and meta["count"] == 3 and meta["source"] == "hub", meta)
        marks = chrome.poll(page, "(t => t.split('|').length === 4 ? t : '')(%s)" % IMP_MARKS)
        check("3.6 its highlights appear on the open page at once",
              marks == "brown fox|typist| knows|chased the fox away", marks)
        look = chrome.js(page, """(s => [s.textDecorationStyle, s.backgroundColor])
            (getComputedStyle(document.querySelector('mark.sch-imp')))""")
        check("3.7 ... with a dotted underline, never filled like your own", look == ["dotted", "rgba(0, 0, 0, 0)"], look)

        chrome.send("Page.reload", {}, page)
        time.sleep(0.5)
        chrome.poll(page, "document.readyState === 'complete'")
        drawn = chrome.poll(page, "(t => t.replace(/[|]/g, '').length === 40 ? [t, %s] : null)(%s)" % (OWN_MARKS, IMP_MARKS))
        check("3.8 after a reload, your highlight and the set's on overlapping words are both drawn",
              bool(drawn) and drawn[0].replace("|", "") == "brown foxtypist knowschased the fox away" and
              drawn[1].replace("|", "") == "lazy dogevery typist", drawn)
        html = chrome.js(page, "document.documentElement.outerHTML")
        check("3.9 the set's notes are not in the page, where its scripts could read them",
              "A red fox, really." not in html and "Fox notes" not in html)

        tab_id = chrome.js(sw, "chrome.tabs.query({url: '%s'}).then(t => t[0].id)" % article)
        chrome.js(sw, "chrome.tabs.sendMessage(%d, {type: 'sch-toggle'})" % tab_id)
        chrome.poll(page, TOOLBAR)
        x, y = chrome.js(page, """(r => [r.left + r.width / 2, r.top + r.height / 2])
            ([...document.querySelectorAll('mark.sch-imp')].find(m => m.textContent === 'brown fox').getBoundingClientRect())""")
        chrome.mouse(page, "mouseMoved", 5, 5)
        chrome.mouse(page, "mouseMoved", x, y)
        tip = None
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline and not tip:
            tip = chrome.ui_call(page, "class", "tip", "function () { return this.hidden ? null : this.textContent; }")
            time.sleep(0.1)
        check("3.10 resting the pointer on one shows the set's name and the note", tip == "Fox notes\n\nA red fox, really.", tip)
        chrome.mouse(page, "mouseMoved", 5, 5)

        chrome.js(opts, "location.hash = 'installed'")
        chrome.poll(opts, "document.querySelectorAll('#sets .set').length === 1")
        chrome.js(opts, "document.querySelector('#sets .set .switch input').click()")
        off = chrome.poll(page, "(%s) === '' && (%s).length > 0" % (IMP_MARKS, OWN_MARKS))
        check("3.11 Show on pages, unchecked, takes the set off the open page and leaves yours", off is True)
        chrome.js(opts, "document.querySelector('#sets .set .switch input').click()")
        on = chrome.poll(page, "(%s).split('|').length >= 4" % IMP_MARKS)
        check("3.12 checked again, it is back", on is True)

        def hub_status(view_name=None):
            if view_name:
                chrome.js(opts, "location.hash = 'hub'")
                chrome.js(opts, "document.querySelector('#hub-back').click()")
                chrome.js(opts, HUB_CARD_CLICK % (json.dumps(view_name), json.dumps("View")))
                return chrome.poll(opts, "(t => t === 'Loading...' ? '' : t)(document.querySelector('#hub-set-status').textContent)")
            chrome.js(opts, "location.hash = 'hub'")
            chrome.js(opts, "document.querySelector('#hub-back').click()")
            chrome.js(opts, "document.querySelector('#hub-refresh').click()")
            return chrome.poll(opts, "(t => t === 'Loading...' ? '' : t)(document.querySelector('#hub-status').textContent)")

        def cached_version():
            return chrome.js(sw, "chrome.storage.local.get('hub').then(g => g.hub.version)")

        open(os.path.join(hub_dir, "sets", "hostile.json"), "wb").write(raw_sets["hostile"] + b" ")
        said = hub_status(hostile)
        check("3.13 a set file changed on the hub after the owner listed it is refused",
              said == "This set does not match the hub list.", said)
        open(os.path.join(hub_dir, "sets", "hostile.json"), "wb").write(raw_sets["hostile"])

        sneaky = [dict(e, name="Fox notes (better)") if e["id"] == "fox-notes" else e for e in entries]
        publish(6, sets=sneaky)
        open(os.path.join(hub_dir, "index.sig"), "wb").write(good_sig)
        said_changed = hub_status()
        publish(6, signer="stranger", sets=sneaky)
        said_forged = hub_status()
        check("3.14 a hub list changed after signing, or signed with another key, is refused",
              said_changed == said_forged == "The hub list is not signed by the hub owner." and cached_version() == 5,
              [said_changed, said_forged])
        publish(4)
        said = hub_status()
        check("3.15 an older list, even one properly signed, is refused (no replaying old lists)",
              said == "The hub sent an older list than before." and cached_version() == 5, said)
        open(os.path.join(hub_dir, "index.json"), "wb").write(good_index)
        open(os.path.join(hub_dir, "index.sig"), "wb").write(good_sig)

        reach = """fetch(%s).then(() => 'REACHED', () => 'blocked')""" % json.dumps(article)
        check("3.16 the settings page can reach no address but the hub", chrome.js(opts, reach) == "blocked")
        check("3.17 neither can the background", chrome.js(sw, reach) == "blocked")
        tt = chrome.js(opts, """(() => { try { document.body.insertAdjacentHTML('beforeend', '<b>x</b>'); return 'ALLOWED'; }
            catch (e) { return 'blocked'; } })()""")
        check("3.18 markup cannot be put into the settings page at all (Trusted Types)", tt == "blocked", tt)

        chrome.js(opts, "location.hash = 'mine'")
        chrome.poll(opts, "document.querySelectorAll('#mine-list .item').length === 2")
        chrome.js(opts, "document.querySelector('#mine-export').click()")
        chrome.poll(opts, "document.querySelector('#export-dialog').open")
        chrome.js(opts, """(() => {
            const typist = [...document.querySelectorAll('#export-items label')].find(l => l.textContent.indexOf('every typist') !== -1);
            typist.querySelector('input').click();
            const name = document.querySelector('#export-name');
            name.value = 'My picks';
            name.dispatchEvent(new Event('input', {bubbles: true}));
        })()""")
        click_el(chrome, opts, "#export-save")
        found = wait_file(os.path.join(downloads, "my-picks*.json"))
        data = json.load(open(found[0])) if found else {}
        texts = [h["text"] for p in data.get("pages", []) for h in p["highlights"]]
        check("3.19 Export saves only the highlights left checked", data.get("name") == "My picks" and texts == ["lazy dog"],
              [found, texts])

        for f in found:
            os.remove(f)                     # headless Chrome overwrites a file of the same name
        chrome.js(opts, "document.querySelector('#mine-export').click()")
        chrome.poll(opts, "document.querySelector('#export-dialog').open")
        click_el(chrome, opts, "#export-share")
        submit = None
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline and not submit:
            submit = [t for t in chrome.send("Target.getTargets")["targetInfos"] if t["url"] == hub_url + "submit.html"]
            time.sleep(0.1)
        shared = wait_file(os.path.join(downloads, "my-picks*.json"))
        check("3.20 Share to hub saves the file and opens the hub's page for sending it, in a normal tab",
              bool(submit) and len(shared) == 1, [submit, shared])
        if submit:
            sub = chrome.attach(submit[0]["targetId"])
            sessions.add(sub)
            chrome.poll(sub, "!!document.querySelector('#file')")
            node = chrome.send("DOM.querySelector", {"nodeId": chrome.send("DOM.getDocument", {}, sub)["root"]["nodeId"],
                                                     "selector": "#file"}, sub)["nodeId"]
            chrome.send("DOM.setFileInputFiles", {"nodeId": node, "files": [shared[-1]]}, sub)
            chrome.js(sub, "document.querySelector('#send').click()")
            done = chrome.poll(sub, "document.querySelector('#done').textContent")
            got = glob.glob(os.path.join(hub_dir, "submissions", "*.json"))
            check("3.21 the hub's page takes the file in for the owner to review",
                  done == "Sent. Thank you." and len(got) == 1 and json.load(open(got[0]))["name"] == "My picks", [done, got])

        chrome.js(opts, "location.hash = 'settings'")
        click_el(chrome, opts, "#backup")
        found = wait_file(os.path.join(downloads, "scholiast-backup-*.json"))
        backup = json.load(open(found[0])) if found else {}
        check("3.22 Back up saves your highlights and your installed sets",
              len(backup.get("pages", [])) == 1 and [s["id"] for s in backup.get("sets", [])] == ["fox-notes"], found)

        chrome.js(opts, "location.hash = 'installed'")
        chrome.poll(opts, "document.querySelectorAll('#sets .set').length === 1")
        chrome.js(opts, """[...document.querySelectorAll('#sets .set button')].find(b => b.textContent === 'Remove').click()""")
        chrome.poll(opts, "document.querySelector('#confirm-dialog').open")
        chrome.js(opts, "document.querySelector('#confirm-yes').click()")
        gone = chrome.poll(page, "(%s) === ''" % IMP_MARKS)
        left = chrome.js(sw, "chrome.storage.local.get(null).then(g => Object.keys(g).filter(k => /^(set|ipage):/.test(k)))")
        check("3.23 removing a set takes it off the page and out of storage", gone is True and left == [], left)

        chrome.js(opts, "location.hash = 'settings'")
        chrome.js(opts, "document.querySelector('#delete-all').click()")
        chrome.poll(opts, "document.querySelector('#confirm-dialog').open")
        chrome.js(opts, "document.querySelector('#confirm-yes').click()")
        cleared = chrome.poll(page, "(%s) === ''" % OWN_MARKS)
        check("3.24 Delete my highlights takes yours off the page and out of storage",
              cleared is True and stored_items(chrome, sw, key) == [])

        root = chrome.send("DOM.getDocument", {}, opts)["root"]["nodeId"]
        node = chrome.send("DOM.querySelector", {"nodeId": root, "selector": "#restore-file"}, opts)["nodeId"]
        chrome.send("DOM.setFileInputFiles", {"nodeId": node, "files": [found[0]]}, opts)
        said = chrome.poll(opts, "document.querySelector('#backup-status').textContent")
        back = chrome.poll(page, "(t => t.replace(/[|]/g, '').length === 40 ? [t, %s] : null)(%s)" % (OWN_MARKS, IMP_MARKS))
        check("3.25 Restore brings back your highlights and the set, on the open page too",
              said == "Restored." and bool(back) and back[1].replace("|", "") == "lazy dogevery typist" and
              back[0].replace("|", "") == "brown foxtypist knowschased the fox away", [said, back])

        # Everything but the hub's page for sending a set (an ordinary web page
        # in a tab, and what it loads) was asked for by the extension.
        wanted = {("GET", "/index.json"), ("GET", "/index.sig"), ("GET", "/sets/hostile.json"), ("GET", "/sets/fox-notes.json")}
        ours = [r for r in seen if r[1] != "/submit.html" and not (r[4] or "").startswith(hub_url + "submit.html")]
        odd = [r for r in ours if (r[0], r[1]) not in wanted or r[3] or r[4]]
        check("3.26 the extension asked the hub only for its list and the sets, with no cookies and no referrer",
              ours and not odd and {(r[0], r[1]) for r in ours} == wanted, odd or ours)
        foreign, errors, local = requests_and_errors(chrome, sessions, origin, hub_origin)
        check("3.27 no network request outside this machine", not foreign and local > 0, foreign or "recorder saw nothing")
        check("3.28 no errors in any extension context or page", not errors, errors)
    finally:
        chrome.close()
        hubd.shutdown()
        hubd.server_close()


def main(argv):
    if len(argv) != 3 or not argv[1]:
        sys.exit(__doc__)
    binary, ext_dir = argv[1], os.path.abspath(argv[2])
    if not os.path.isfile(os.path.join(ext_dir, "manifest.json")):
        sys.exit(f"no extension at {ext_dir} (run `make stage` first)")
    with tempfile.TemporaryDirectory() as work:
        site = os.path.join(work, "site")
        os.mkdir(site)
        open(os.path.join(site, "article.html"), "w").write(ARTICLE)
        httpd = serve(site)
        origin = f"http://127.0.0.1:{httpd.server_address[1]}"
        try:
            for run in (run_as_shipped, run_with_access, run_hub):
                try:
                    run(binary, ext_dir, origin, work)
                except CDPError as err:
                    check(f"{run.__name__} stopped early", False, err)
        finally:
            httpd.shutdown()
    failed = results.count(False)
    print(f"   {failed} FAILURE(S)" if failed else f"   ALL {len(results)} CHECKS PASSED")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main(sys.argv)
