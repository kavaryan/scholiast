# Build the Scholiast Chrome extension from src/.
#
#   make                 security checks + dist/unpacked/ + dist/scholiast-<ver>.zip
#   make check           run the security checks on src/ only
#   make test            all browser tests: test/ harnesses + the end-to-end run (needs Chrome)
#   make e2e             end-to-end only: the built extension loaded into real headless Chrome
#   make unpacked        dist/unpacked/  (chrome://extensions -> Developer mode -> Load unpacked)
#   make zip             dist/scholiast-<ver>.zip  (byte-for-byte reproducible)
#   make crx             dist/scholiast-<ver>.crx  (needs Chrome; signing key kept in keys/)
#   make clean
#
# The hub (see CHANGES.md, "The hub"; the signing key is kept in keys/):
#   make hub-demo        a local hub in hub/ with one example set and a page for it
#   make hub-serve       serve hub/ at http://127.0.0.1:8765/ (what the build points at)
#   make hub-add SET=file.json      review done: publish a set (signs the new list)
#   make hub-remove ID=set-id       take a set off the hub (signs the new list)
#   make hub-use URL=https://... SUBMIT=https://...   point the extension at another hub
#
# See CHANGES.md for how the extension works and how it is checked.

SHELL         := /bin/bash
.SHELLFLAGS   := -eu -o pipefail -c
.DEFAULT_GOAL := all
MAKEFLAGS     += --no-builtin-rules

SRC       := src
DIST      := dist
BUILD     := build
PYTHON    := python3 -I
CHROME    ?= $(shell command -v google-chrome || command -v chromium || command -v chromium-browser || true)

NAME      := scholiast
VERSION   := $(shell $(PYTHON) -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' $(SRC)/manifest.json)
ZIP       := $(DIST)/$(NAME)-$(VERSION).zip
CRX       := $(DIST)/$(NAME)-$(VERSION).crx
KEY       := keys/$(NAME).pem
STAGE     := $(BUILD)/stage/$(NAME)

# Fixed timestamp for all archive entries so the zip is reproducible.
SOURCE_DATE_EPOCH ?= 1761004800


HUB_DIR   ?= hub
HUB_PORT  ?= 8765

.PHONY: all check test e2e unpacked zip crx stage clean \
        hub-init hub-demo hub-add hub-remove hub-serve hub-use

all: unpacked zip

check:
	@echo "== security checks: $(SRC)/"
	@$(PYTHON) scripts/check.py $(SRC)
	@if command -v node >/dev/null 2>&1; then \
	  for f in $(SRC)/js/*.js; do node --check "$$f" || exit 1; done; \
	  echo "OK   JavaScript syntax (node --check)"; \
	else echo "--   JavaScript syntax not checked (node not found)"; fi

# test/ harnesses: the real src/ files in headless Chrome with chrome.* stubbed
# (highlighting, notes, the eraser, autosave, re-anchoring after page changes),
# then the end-to-end run below.
test: stage
	@$(PYTHON) scripts/test.py "$(CHROME)"
	@echo "== end-to-end: $(STAGE)"
	@$(PYTHON) scripts/e2e.py "$(CHROME)" $(STAGE)

# The built extension in real headless Chrome (real service worker, storage,
# script registration and input), with no network beyond 127.0.0.1.
e2e: stage
	@test -n "$(CHROME)" || { echo "Chrome/Chromium not found; run: make e2e CHROME=/path/to/chrome"; exit 1; }
	@$(PYTHON) scripts/e2e.py "$(CHROME)" $(STAGE)

# Normalised copy of src/ (fixed perms + mtimes) used for every artefact.
stage: check
	@rm -rf $(BUILD)/stage
	@mkdir -p $(STAGE)
	@cp -R $(SRC)/. $(STAGE)/
	@find $(STAGE) -type d -exec chmod 755 {} +
	@find $(STAGE) -type f -exec chmod 644 {} +
	@find $(STAGE) -exec touch -h -d @$(SOURCE_DATE_EPOCH) {} +

unpacked: stage
	@rm -rf $(DIST)/unpacked
	@mkdir -p $(DIST)
	@cp -Rp $(STAGE) $(DIST)/unpacked
	@echo "== unpacked: $(abspath $(DIST)/unpacked)"
	@echo "   chrome://extensions -> Developer mode -> Load unpacked -> select that folder"

# Always rebuilt from the staged tree (cheap, and the output is reproducible).
zip: stage
	@mkdir -p $(DIST)
	@rm -f $(ZIP)
	@cd $(STAGE) && find . -type f | LC_ALL=C sort | sed 's|^\./||' | TZ=UTC zip -X -q -9 -@ $(abspath $(ZIP))
	@echo "== zip: $(ZIP)"
	@sha256sum $(ZIP)

crx: zip
	@test -n "$(CHROME)" || { echo "Chrome/Chromium not found; run: make crx CHROME=/path/to/chrome"; exit 1; }
	@mkdir -p $(dir $(KEY))
	@test -f $(KEY) || { echo "== generating signing key $(KEY) (keep it private, never ship it)"; \
	  umask 077; openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out $(KEY) 2>/dev/null; }
	@rm -f $(BUILD)/stage/$(NAME).crx
	@"$(CHROME)" --headless=new --no-message-box --disable-gpu \
	  --user-data-dir=$(abspath $(BUILD)/chrome-pack-profile) \
	  --pack-extension=$(abspath $(STAGE)) --pack-extension-key=$(abspath $(KEY)) >/dev/null 2>&1 || true
	@test -f $(BUILD)/stage/$(NAME).crx || { echo "Chrome did not produce a CRX"; exit 1; }
	@mv $(BUILD)/stage/$(NAME).crx $(CRX) && chmod 644 $(CRX)
	@echo "== crx: $(CRX)"
	@sha256sum $(CRX)

clean:
	rm -rf $(DIST) $(BUILD)

hub-init:
	@$(PYTHON) scripts/hub.py init $(HUB_DIR)

hub-demo:
	@$(PYTHON) scripts/hub.py demo $(HUB_DIR) --port $(HUB_PORT)

hub-add:
	@test -n "$(SET)" || { echo "usage: make hub-add SET=path/to/set.json [ID=set-id]"; exit 1; }
	@$(PYTHON) scripts/hub.py add $(HUB_DIR) "$(SET)" $(if $(ID),--id "$(ID)")

hub-remove:
	@test -n "$(ID)" || { echo "usage: make hub-remove ID=set-id"; exit 1; }
	@$(PYTHON) scripts/hub.py remove $(HUB_DIR) "$(ID)"

hub-serve:
	@$(PYTHON) scripts/hub.py serve $(HUB_DIR) --port $(HUB_PORT)

hub-use:
	@test -n "$(URL)" || { echo "usage: make hub-use URL=https://.../ [SUBMIT=https://...]"; exit 1; }
	@$(PYTHON) scripts/hub.py use "$(URL)" $(if $(SUBMIT),--submit "$(SUBMIT)")
