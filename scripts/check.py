#!/usr/bin/env python3
"""Security checks for the extension tree (run by `make check`).

Usage: python3 -I scripts/check.py <extension-dir>

Fails (exit 1) if the tree breaks any of these rules: no network access but
downloads from the one hub address (in js/hub.js only, pinned by the CSP), no
other remote URLs, no dynamic code, no auto-injected content scripts, no
standing host permissions, no store auto-update, no web-accessible files,
nothing minified, plain ASCII only, no markup inserted by the pages that show
other people's sets, and no code that hands your data to the website it runs
on.
"""
import json
import os
import re
import sys

ALLOWED_PERMISSIONS = {"activeTab", "storage", "scripting"}
# The one access the extension may ask for at runtime: it is what "restore my
# highlights as the page loads" needs, it is off until you grant it in the
# settings, and revoking it unregisters the script again.
ALLOWED_OPTIONAL_HOSTS = {"<all_urls>"}
FORBIDDEN_MANIFEST_KEYS = {
    "content_scripts": "auto-injects code into pages without a click or a grant",
    "host_permissions": "standing access to websites (activeTab + an optional grant is enough)",
    "optional_permissions": "unreviewed extra APIs could be requested later",
    "update_url": "would let an update server silently replace this checked build",
    "key": "pins the extension ID",
    "externally_connectable": "lets websites/other extensions message us",
    "web_accessible_resources": "lets any page read extension files and detect the extension",
    "oauth2": "account access",
    "chrome_url_overrides": "replaces browser pages",
}
TEXT_EXT = {".js", ".css", ".html", ".htm", ".json", ".txt", ".svg", ".mjs"}
# Longest line allowed in first-party source: a cheap guard against a minified
# or generated blob being added to the package.
MAX_LINE = 500

URL_RE = re.compile(r"""\b(?:https?|wss?|ftp)://[^\s"'()<>]+""", re.I)
TRACKER_RE = re.compile(
    r"google-analytics|googletagmanager|\bgtag\(|_gaq|analytics\.js|ga\.js|"
    r"doubleclick|neocities|mixpanel|segment\.io|sentry|hotjar|amplitude",
    re.I,
)
# The hub: the one place the extension may connect to. Its address, submit
# page and signing key are in HUB_CONFIG; only HUB_CLIENT may call fetch().
HUB_CONFIG = "js/hub-config.js"
HUB_CLIENT = "js/hub.js"
FETCH_RE = re.compile(r"\bfetch\s*\(")
# Network / exfiltration / dynamic-code primitives that the code must not use.
DANGEROUS_RE = re.compile(
    r"XMLHttpRequest|sendBeacon|\bWebSocket\b|\bEventSource\b|"
    r"\beval\s*\(|new\s+Function\b|\bimportScripts\b|\bimport\s*\(|"
    r"\$\.(?:ajax|get|post|getJSON|getScript)\b|\.load\s*\(\s*['\"]|"
    r"connectNative|sendNativeMessage|runtime\.connect\b|"
    r"set(?:Timeout|Interval)\s*\(\s*['\"]|document\.cookie|"
    r"\batob\s*\(|fromCharCode|\\x[0-9a-f]{2}|\\u00[0-9a-f]{2}",
    re.I,
)

# Code that runs inside websites must never hand anything to the page: no
# screenshots, no download links or popups in the page's context, and nothing
# written into the site's own storage, where the site could read your
# highlights and notes back.
CONTENT_SCRIPTS = {"js/shared.js", "js/highlighter.js"}
PAGE_EXPOSURE_RE = re.compile(
    r"window\.open\s*\(|document\.write|\.download\s*=|captureVisibleTab|"
    r"data:image|toDataURL|toBlob|localStorage|sessionStorage|indexedDB"
)
# The extension's own pages show text other people wrote (hub and installed
# sets): they may set text only, never markup.
EXTENSION_PAGE_SCRIPTS = {"js/options.js", "js/list.js", "js/sets.js", "js/hub.js", "js/terms.js"}
MARKUP_RE = re.compile(r"innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment")

errors = []


def fail(msg):
    errors.append(msg)


def read_hub_config(root):
    path = os.path.join(root, HUB_CONFIG)
    if not os.path.isfile(path):
        return None
    with open(path) as f:
        text = f.read()
    found = {k: re.search(k + r": '([^']*)'", text) for k in ("url", "submit", "key")}
    if not all(found.values()):
        fail(f"{HUB_CONFIG}: needs url, submit and key")
        return None
    hub = {k: m.group(1) for k, m in found.items()}
    if not hub["url"].endswith("/") or not re.match(r"https?://[^\s'\"<>]+$", hub["url"]):
        fail(f"{HUB_CONFIG}: the hub url must be an http(s) URL ending in /")
    if not re.match(r"https?://[^\s'\"<>]+$", hub["submit"]):
        fail(f"{HUB_CONFIG}: the submit page must be an http(s) URL")
    if not re.match(r"^[A-Za-z0-9+/]{43}=$", hub["key"]):
        fail(f"{HUB_CONFIG}: the key must be a base64 Ed25519 public key")
    return hub


def main(root):
    # --- manifest -------------------------------------------------------
    try:
        with open(os.path.join(root, "manifest.json")) as f:
            manifest = json.load(f)
    except Exception as e:  # noqa: BLE001
        sys.exit(f"FAIL manifest.json does not parse: {e}")
    if manifest.get("manifest_version") != 3:
        fail("manifest_version must be 3")
    for key, why in FORBIDDEN_MANIFEST_KEYS.items():
        if key in manifest:
            fail(f"manifest has '{key}' ({why})")
    extra = set(manifest.get("permissions", [])) - ALLOWED_PERMISSIONS
    if extra:
        fail(f"unexpected permissions: {sorted(extra)}")
    extra_hosts = set(manifest.get("optional_host_permissions", [])) - ALLOWED_OPTIONAL_HOSTS
    if extra_hosts:
        fail(f"unexpected optional_host_permissions: {sorted(extra_hosts)}")
    csp = manifest.get("content_security_policy", {}).get("extension_pages", "")
    if not re.search(r"script-src 'self'(;|$)", csp):
        fail(f"extension_pages CSP must be script-src 'self' only, got: {csp!r}")
    if "require-trusted-types-for 'script'" not in csp:
        fail("extension_pages CSP must require Trusted Types (no markup from strings)")

    # --- the hub -------------------------------------------------------
    hub = read_hub_config(root)
    allowed_urls = set()
    if hub:
        allowed_urls = {hub["url"], hub["submit"]}
        sources = re.findall(r"connect-src ([^;]*)", csp)
        if sources != [hub["url"]]:
            fail(f"connect-src must be exactly the hub address {hub['url']!r}, got {sources!r}")
        host = re.match(r"https?://([^/:]+)", hub["url"])
        if not hub["url"].startswith("https://") and not (host and host.group(1) in ("127.0.0.1", "localhost")):
            fail(f"a hub on the internet must use https: {hub['url']}")
    elif "connect-src" in csp:
        fail("connect-src without a hub configuration")

    action_icon = manifest["action"]["default_icon"]
    action_icons = action_icon.values() if isinstance(action_icon, dict) else [action_icon]
    referenced = {manifest["background"]["service_worker"], manifest["options_page"],
                  *action_icons, *manifest["icons"].values()}
    for rel in sorted(referenced):
        if not os.path.isfile(os.path.join(root, rel)):
            fail(f"manifest references missing file {rel}")

    # --- files ----------------------------------------------------------
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            if name.startswith("_") or name.startswith("."):
                fail(f"reserved/hidden name in package: {os.path.join(dirpath, name)}")
        for name in filenames:
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root).replace(os.sep, "/")
            if os.path.islink(path):
                fail(f"symlink in package: {rel}")
                continue
            if os.path.splitext(name)[1].lower() not in TEXT_EXT:
                continue
            with open(path, "rb") as f:
                raw = f.read()
            try:
                text = raw.decode("ascii")
            except UnicodeDecodeError as e:
                # Rules out "Trojan Source" tricks: invisible and bidi
                # characters cannot hide in source that is plain ASCII.
                fail(f"{rel}: non-ASCII byte at offset {e.start}")
                text = raw.decode("utf-8", errors="replace")
            for url in URL_RE.findall(text):
                if rel in (HUB_CONFIG, "manifest.json") and url.rstrip("',;") in allowed_urls:
                    continue
                fail(f"{rel}: remote URL {url}")
            for m in TRACKER_RE.finditer(text):
                fail(f"{rel}: tracker reference '{m.group(0)}'")
            for lineno, line in enumerate(text.splitlines(), 1):
                if len(line) > MAX_LINE:
                    fail(f"{rel}:{lineno}: line of {len(line)} chars (minified or generated code?)")
                if not rel.endswith(".js"):
                    continue
                if line.lstrip().startswith("//"):
                    continue
                for m in DANGEROUS_RE.finditer(line):
                    fail(f"{rel}:{lineno}: forbidden API '{m.group(0)}'")
                if rel != HUB_CLIENT and FETCH_RE.search(line):
                    fail(f"{rel}:{lineno}: fetch() outside {HUB_CLIENT}")
                if rel in EXTENSION_PAGE_SCRIPTS and MARKUP_RE.search(line):
                    fail(f"{rel}:{lineno}: markup inserted from a string in a page that shows others' sets")
                if rel in CONTENT_SCRIPTS:
                    for m in PAGE_EXPOSURE_RE.finditer(line):
                        fail(f"{rel}:{lineno}: content script exposes data to the web page via '{m.group(0)}'")
            if rel.endswith((".html", ".htm")):
                for src in re.findall(r"<script[^>]*\ssrc\s*=\s*['\"]?([^'\" >]+)", text, re.I):
                    if re.match(r"(?i)([a-z][a-z0-9+.-]*:|//)", src):
                        fail(f"{rel}: <script src={src}> points outside the extension")

    for rel in sorted(CONTENT_SCRIPTS):
        if not os.path.isfile(os.path.join(root, rel)):
            fail(f"content script {rel} is missing (update CONTENT_SCRIPTS if it was renamed)")

    if errors:
        for e in errors:
            print("FAIL", e)
        sys.exit(1)
    if hub:
        print(f"OK   network: downloads from the hub {hub['url']} only, in {HUB_CLIENT} only")
    print(f"OK   manifest: MV3, permissions={sorted(manifest.get('permissions', []))}, "
          f"optional hosts={sorted(manifest.get('optional_host_permissions', []))}")
    print("OK   no content_scripts / host_permissions / update_url / key / web_accessible_resources")
    print("OK   no other remote URLs, tracker references, or network/dynamic-code APIs")
    print("OK   pages that show others' sets insert text only")
    print("OK   nothing injected into a page hands data to the page")
    print("OK   plain ASCII, no minified or generated code")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
