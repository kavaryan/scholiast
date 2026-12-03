# Scholiast

**Scholiast 1.0** (2026-12-03) is a Chrome extension for highlighting text on web pages, adding notes and tags to the highlights, and sharing sets of highlights through a hub. A scholiast was a scholar who wrote notes in the margins of old texts, for the readers who came after.

* five highlighters, each with a colour you can change
* an eraser
* a note and tags on any highlight
* automatic saving, so there is no save button
* highlights come back on your next visit
* share a selection of your highlights as a set, unchecking any you want to leave out
* browse the hub, read through a set's highlights and notes, then install it
* highlights from installed sets show on pages with a dotted underline, next to your own
* search and filter your highlights and installed ones by text, tag, page, domain (a regular expression), colour, date, note, set and author
* back up everything to one file, and restore it

The extension goes online only on the settings page, when you click, and only to the one hub address built into it. See [The hub](#the-hub). The package ships no third-party code.

|  |  |
|---|---|
| Permissions | `activeTab`, `storage`, `scripting` |
| Access to websites | Only after a toolbar click (`activeTab`) by default. **Optional:** you can grant all-sites access in the settings so highlights return as each page loads. It is off until you turn it on and revocable at any time. |
| Scripts injected into every page | None by default. With the optional grant, the highlighter is registered for the granted sites only. |
| Web-accessible files (pages can probe for them) | **None** |
| Third-party code | **None** |
| Data stored | Highlights, notes, settings, installed sets and the last hub list, in `chrome.storage.local` on this machine only |
| Network requests | Only when you click Refresh, View, Install or Update on the settings page, and only to the hub's address (the content security policy blocks every other). Nothing is uploaded. |

## Using it

Click the toolbar button on any page to show or hide the highlighter toolbar. You can drag it by its handle, and it remembers its position and your last colour. It stays on screen when you zoom. With a pinch zoom (touchpad or touchscreen) it keeps its place and size on screen while the page is magnified under it, and so do the note editor and the notices; the hover panel on a highlight belongs to the text, so it is magnified with it (and kept on screen). With browser zoom (Ctrl + wheel, Ctrl + +) it moves to fit the smaller page and wraps onto two rows when the page is narrower than the toolbar. When the zoom ends it goes back to where you put it.

**Timing.** The short waits the extension uses (a click that ends a new highlight's drag is not taken as "open the note"; its own saves are not mistaken for changes from another tab) are timed with the browser's monotonic clock, so a system clock that is set back (WSL2 and NTP do this) can't make clicks on highlights be ignored for a moment.

**Select first, then click.** If text is already selected when you click the button to open the toolbar, that text is highlighted straight away with the last highlighter you used (in any tab). This works whether or not automatic restore is on. When the click has just loaded the extension into the page, the selection is captured at once and highlighted as soon as your colour and saved highlights have loaded. If the toolbar is already open, the button only hides it.

| Control | What it does |
|---|---|
| **Five colour swatches** | Pick a highlighter, then drag over text to highlight it. If text is already selected (in pointer or eraser mode, or with the keyboard), picking a colour highlights it in that colour straight away. |
| **Pencil** | Changes the colour of the selected highlighter. Highlights store *which* highlighter made them, not the colour, so every highlight made with it repaints at once, on every page. All five colours can also be changed in the settings. |
| **Eraser** | While it's on, clicking a highlight removes it. The page text is left exactly as it was. If the highlight has a note or tags, it asks first. |
| **Pointer (pause)** | Select text and click links normally, without highlighting. |
| **Count** | Highlights on this page. A yellow **!** means some saved highlights couldn't be placed because their text is no longer on the page (see below). |
| **Sliders** | Opens the settings page. |
| **X** / `Esc` | Hides the toolbar. `Esc` closes an open note first. |

**Notes.** With the toolbar open, click a highlight to open its note editor. Notes save as you type. A press anywhere outside the editor closes it (the note is saved first). It opens 360 pixels wide with a text box 150 high. Drag any edge or corner to resize it; the left and top edges move it too. **Each note keeps its own size:** it is stored with that highlight (in the page's record, not in the export), so that note opens at that size again, after a reload and in other tabs, while notes you haven't resized open at the usual size. A text box too tall for the window is cut down to fit when the note opens, without changing what is stored. A highlight with a note gets a small note icon after it and a faint underline. Hovering the icon shows the note, and clicking it opens the editor (this works even with the toolbar hidden). **An empty note leaves no icon.** Clear a note's text and the icon goes away. The trash icon in the editor's header deletes **the note only**: it asks first, and the highlight and its tags stay. It is greyed out while there is no note.

**Tags.** The editor has a tag box under the note. Type a tag and press **Enter** or type a **comma** to add it; it shows as a chip, and the chip's **x** removes it from that highlight. Tags are slugs, formed as you type: lower case, spaces become hyphens, and anything else a slug can't hold is dropped (`Machine Learning!` becomes `machine-learning`). Letters of any script are kept. Pasting `a, b, c` adds each tag before the last comma. The box suggests every tag **in use anywhere in the extension**, on any page, with how many highlights use it, those starting with what you typed first. Pick one with the arrow keys and Enter, or click it; Esc closes the list. A tag whose last use is removed stops being suggested at once. A highlight with tags but no note still shows no note icon.

**The hover panel.** Rest the pointer on any highlight, with the toolbar open or hidden, and a small panel appears above it with the five colours and a trash button. The highlight's own colour is marked; click another to recolour that highlight (the highlighter you draw with stays as it was). A plain highlight is deleted at once; one with a note or tags asks first and says what goes with it. The panel waits a moment before showing, so sweeping the pointer across a page doesn't flash it, and doesn't appear while you drag out a selection or use the eraser.

**Confirmations** are a real dialog on top of the page, which can't be used until you answer. **Cancel** has the focus, so Enter or Esc never deletes anything by accident.

With the toolbar hidden, highlights don't intercept clicks, so a highlighted link still works. With the toolbar open in highlighter mode, clicking a highlight opens its note; switch to the pointer to follow the link.

## Saving and restoring

**Saving is automatic.** Every highlight, colour, erase and note is written to storage about 200 ms after you make it. Notes are also flushed when the editor closes or you leave the page.

**Restoring has two modes:**

* **Default (no extra access):** your highlights are saved, and they come back **when you click the toolbar button on that page**. That click is what lets the extension into the page (`activeTab`), so it can't paint them any earlier. When a click brings highlights back like this, the toolbar says so. Its **Turn on** button opens the settings page at the automatic-restore setting (`options.html#auto`), and **Don't show again** silences that notice for good.
* **Automatic:** in the settings, use *Restore highlights automatically → Turn on*. Chrome then asks for permission to "read and change all your data on all websites". Once granted, the extension registers its highlighter script for those sites, and saved highlights appear as each page loads, without the toolbar. *Turn off* revokes the permission and unregisters the script. If you grant particular sites instead, through Chrome's site-access controls where your Chrome version offers them, the script is registered for exactly those sites.

**How a highlight is found again.** The page's visible text is flattened into one string, with whitespace collapsed. A highlight stores its text, 64 characters of context on each side and its offset. On the next visit, each occurrence of the text is scored by how well the context and the offset still match, and the best one is highlighted. Nothing about the page's HTML structure is stored. So a highlight survives restyling, new inline markup, re-ordered paragraphs and single-page-app re-renders. It can also span paragraphs and list items. If its text has gone from the page, the highlight isn't drawn anywhere wrong: the toolbar reports it with **!**, and the saved record is kept rather than deleted.

**Which page is "the same page":** the full URL, minus the `#fragment` (unless it is a `#/route`), login credentials and link-tracking parameters (`utm_*`, `fbclid`, `gclid`, `msclkid` and similar). So arriving from a newsletter link or a search result finds the same highlights. Other query parameters count, so `?page=2` is a separate page.

## Where your data is stored

* **`chrome.storage.local`**, in your Chrome profile on this machine. On disk it's a LevelDB folder at `Local Extension Settings/<extension-id>/` inside the profile:
  * Linux: `~/.config/google-chrome/Default/`
  * Windows: `%LOCALAPPDATA%\Google\Chrome\User Data\Default\`
* **Never `chrome.storage.sync`.** Nothing passes through a Google account or reaches your other devices. The end-to-end test checks that sync storage stays empty.
* One record per page (`page:<url>`) holds that page's address, title, the time of its last change and its highlights. The address is the cleaned one described above (no login credentials, link-tracking parameters or plain `#fragment`), never the raw address bar, so none of those reach storage or the export. The highlights store:
  * the text and the context around it
  * which highlighter made it (1-5)
  * the note
  * timestamps

  One `settings` record holds the five colours, the selected highlighter, the toolbar position, whether you silenced the automatic-restore notice, and the name you last put on a set.
* Installed sets are kept apart from your own highlights: `set:<id>` holds a set's name, author, description, fingerprint, whether it is shown on pages, and its pages; `ipage:<url>` holds the highlights of every installed set for that page. `hub` holds the last checked hub list.
* **Uninstalling or removing the extension deletes all of it**, as Chrome does for any extension. **Back up first** (Settings, *Back up*).
* **The extension ID comes from the folder you load it from.** Loading `dist/unpacked/` from another path gives a new ID with empty storage. `make` always rebuilds into the same folder, so reloading after a rebuild keeps your data.
* Capacity: Chrome allows 10 MB, which is room for tens of thousands of highlights. The settings page shows current usage.

## The settings page

The settings page (the toolbar's sliders button, or *Details → Extension options* in `chrome://extensions`) has four views and a terms page, in the menu at the top. The views carry no explanations or notices: everything worth saying is on the terms page (`terms.html`).

* **My highlights:** every saved page, newest first, with its highlights, notes and tags.
  * Filters: free text (highlight, note, tags, page title and address), tag, page, domain (a regular expression; a broken one is marked and filters nothing), colour (one or several), with or without a note, and a date range. *Clear* resets them.
  * A cross on each highlight deletes it; *Remove page* asks first.
  * *Export* lists the highlights currently shown, each with a checkbox, all checked. Uncheck any to leave them out, give the set a name (your name and a description are optional; your name is remembered), then:
    * *Save file* writes the set file, `<set-name>.json` (format under [The hub](#the-hub));
    * *Markdown* writes a readable version: page headings, quoted highlights, notes and tags;
    * *Share to hub* saves the set file and opens the hub's page for sending it, in a normal tab. The extension never uploads anything itself.

    Pages on your computer (`file:`) are never offered.
* **Installed sets:** each set with *Show on pages* (takes it off pages without removing it), *Update* when the hub has a different version, and *Remove* (asks first). Below them, all their highlights, with the same filters plus set and author.
* **Hub:** the hub's list as last downloaded, searchable by name, author, description, tag and domain. *Refresh* downloads the list again. *View* downloads one set and shows its highlights and notes, with the filters, before you install it. *Install* or *Update*.
* **Settings:**
  * the five highlighter colours, and *Reset colours*; changes repaint open pages immediately
  * *Restore highlights automatically*, described above
  * *Back up* writes everything (your highlights with the full addresses, installed sets, colours) to `scholiast-backup-YYYY-MM-DD.json`. *Restore* adds what a backup holds to what you have, never deletes, and doesn't double highlights you already have. A file that isn't a backup is refused whole.
  * storage use, and *Delete my highlights* (asks first; installed sets and colours stay)

Every file goes through Chrome's normal download, to your Downloads folder unless Chrome is set to ask.

## The hub

The hub is a folder of static files on one web server: GitHub Pages later, `http://127.0.0.1:8765/` for now. Nobody signs in and nothing is uploaded by the extension. Its address, the page for sending sets and the owner's public key are in [src/js/hub-config.js](src/js/hub-config.js), written by `scripts/hub.py use`.

```
index.json        the list of sets: id, name, author, description, counts, tags, domains, SHA-256, size
index.sig         the owner's Ed25519 signature over index.json, byte for byte
sets/<id>.json    one set file each
```

**Why a malicious hub, server or network can't push anything into the extension:**

* The extension can reach only the hub. The extension pages' content security policy has `connect-src <hub address>` and nothing else, and `make check` requires it to match `hub-config.js`, with `https` for any address that isn't on this machine. `fetch` is allowed in `js/hub.js` only.
* The list must carry the owner's signature, checked with the key built into the extension (WebCrypto Ed25519) before the list is even parsed. A changed or forged list is refused, even if the server or the GitHub account is taken over, as long as the signing key (`keys/hub-signing.pem`, never committed) is safe.
* A list with a lower version than the last one seen is refused, so an old list can't be replayed to bring back a set the owner removed.
* Each set file must match the SHA-256 the signed list gives for it.
* Requests send no cookies and no referrer, follow no redirects and skip the cache, with size caps (list 1 MB, set 2 MB).
* Then everything is checked field by field ([src/js/sets.js](src/js/sets.js)): sizes and counts are capped; names are one line; control characters and text-direction overrides are removed; tags become slugs; pages that aren't `http:` or `https:` are dropped; fields are copied one by one, so `__proto__` and the like go nowhere. A set that breaks a limit is refused whole.
* Nothing from a set is ever treated as markup: the settings pages set text only, `make check` rejects markup insertion in them, and the content security policy requires Trusted Types with no policies, so any `innerHTML` throws. On web pages, a set's highlight is a `<mark>` with a class and an id, and its note is shown only in the extension's closed shadow root.

**Set file** (`scholiast/set`, version 1):

```json
{ "format": "scholiast/set", "version": 1,
  "name": "Fox notes", "author": "Sam", "description": "About the fox.",
  "pages": [{ "url": "https://example.com/article", "title": "Foxes",
    "highlights": [{ "text": "brown fox", "note": "A red fox, really.", "tags": ["foxes"],
      "highlighter": 2, "date": "2026-11-02", "before": "The quick ", "after": " jumps over", "offset": 4 }] }] }
```

Limits: 2 MB, 1000 pages, 200 highlights a page, 5000 in all; name 80 characters, author 60, description 500, title 300, address 2048, quoted text 2000, note 5000, 20 tags, 64 characters of context on each side.

**Running a hub** (the owner):

```sh
make hub-demo                  # hub/ with one example set, and demo/article.html to try it on
make hub-serve                 # http://127.0.0.1:8765/ (Ctrl+C stops it)
```

Sets sent through the local hub's page land in `hub/submissions/` (not served). Review one, then publish it or take one down; each change bumps the list's version and signs it again:

```sh
make hub-add SET=hub/submissions/<file>.json [ID=fox-notes]
make hub-remove ID=fox-notes
```

The first command that needs it creates the signing key, `keys/hub-signing.pem`. Keep it private and backed up: a new key means a new build of the extension.

**Moving the hub to GitHub:**

1. Make a repository for the hub and copy the contents of `hub/` into it (not `submissions/`), then turn on GitHub Pages for it.
2. Point the extension at it and rebuild:

   ```sh
   make hub-use URL=https://<user>.github.io/<repo>/ SUBMIT=https://github.com/<user>/<repo>/issues/new
   make
   ```

   People then share a set by opening an issue and attaching the file. To publish, run `scripts/hub.py add <repo-folder> <set.json>` and push.

## Privacy and security

* **Permissions:**
  * `activeTab` lets a toolbar click reach the current tab.
  * `scripting` injects the highlighter on that click and registers it for granted sites.
  * `storage` holds your data.
  * The only access that can be added at runtime is the optional all-sites grant above, and `make check` rejects any other.
* **Network: the hub only, on your click.** The one `fetch` is in `js/hub.js`, called from the settings page when you click Refresh, View, Install or Update; the content security policy allows the hub's address and nothing else. There are no other remote URLs, no XHR, beacons or WebSockets, and no `eval` or dynamic code. Enforced on every build, and confirmed in real Chrome: the end-to-end test records every request from every extension context and from the pages it uses, and checks what the hub was asked for. See [The hub](#the-hub).
* **What a website can and cannot see.** The highlights themselves must be in the page to be visible, so they are `<mark>` elements in the page's DOM. That means the site's scripts, including any session-replay tracker, can see **which passages you highlighted, in which colour slot, and that a highlight has a note**. They **cannot read your notes**:
  * The note icon contains no text.
  * The editor (note and tags), the hover text, the hover panel and the toolbar are in a closed shadow root that page scripts can't enter. Tags are never written into the page at all.
  * The tests check that a note's text never appears in the page's DOM.
  * Nothing is written to the site's own storage (`localStorage`, cookies, IndexedDB). `make check` rejects such code in anything injected into pages.
  * The one exception is typing, covered under *Known limitations*.
* **Only the extension's own messages are acted on.** The service worker answers only its own scripts in tabs. The manifest has no `externally_connectable`, so websites and other extensions can't message it.

## Verification

`make test` runs all three browser suites below; `make check` runs on every build. Each suite has been checked against a deliberately re-introduced bug, to confirm it fails when it should.

1. **Static security checks** ([scripts/check.py](scripts/check.py)). The build fails if any of the following is true:
   * the manifest isn't MV3
   * it has `content_scripts`, `host_permissions`, `optional_permissions`, `web_accessible_resources`, `update_url`, `key`, `externally_connectable`, `oauth2` or `chrome_url_overrides`
   * it asks for any permission beyond `activeTab`, `storage` and `scripting`, or any optional host other than `<all_urls>`
   * the extension-page CSP allows scripts from anywhere but the extension, doesn't require Trusted Types, or lets the pages connect anywhere but the hub in `hub-config.js` (and `https` for a hub not on this machine)
   * any source file contains:
     * a non-ASCII byte (rules out invisible and bidi characters)
     * a remote URL other than the hub's two addresses, in `hub-config.js` and the manifest
     * a tracker reference
     * a line over 500 characters (minified or generated code)
   * any JS uses a network or dynamic-code API (`fetch` only in `js/hub.js`), or `atob`, `fromCharCode`, `\x..` or `\u00..` escapes (the usual ways of hiding code)
   * a settings page script inserts markup from a string
   * anything injected into pages writes into the page's storage, opens windows, writes the document, or creates download links or image data
   * the package has hidden or reserved names or symlinks
   * an HTML page loads a script from outside the extension
   * any JS file fails `node --check` (skipped, with a note, when Node isn't installed)
2. **Behaviour harnesses** ([test/highlighter.html](test/highlighter.html), 164 checks; [test/options.html](test/options.html), 84 checks). These run the real `src/` files in headless Chrome with the `chrome.*` APIs stubbed. Each test page is `test/page.html?p=<name>` in its own frame, so the real page-address code computes its storage key, and a "reload" is the same name loaded again, sharing the stub storage. The one stand-in for a browser API is in the page-highlighter harness: it wraps `attachShadow` so the test can reach the toolbar, because a closed shadow root is unreachable from a web page by design. The real-Chrome run below reaches the closed root through DevTools instead. They cover the following:
   * highlighting, colour slots, re-colouring and the eraser
   * notes, including no icon for an empty note and the note text never entering the page
   * the note editor's layout: the text box stays inside its frame and a long unbroken line wraps
   * the note's trash: disabled with no note; asks first; *Cancel* keeps everything (also when asked again straight away); *Delete note* removes only the note, keeps the highlight and its tags, removes the icon and closes the editor
   * tags: slugs formed as you type, Enter and comma (and a pasted list) add them, suggestions from every page with counts and the right order, picking with the arrow keys or a click, Esc closing only the list, a chip's x removing a tag, a tag no longer used anywhere no longer suggested, no note icon for tags alone, tags surviving a reload
   * the hover panel: it waits, shows above the highlight with the five colours (its own marked), lingers, then goes; a colour recolours the highlight on the page and in storage without changing the highlighter in use, keeps its note underline and icon, and a recolour made in another tab repaints the page and the open panel; not while dragging or erasing; its trash deletes a plain highlight at once and asks first for one with a note; the eraser asks first for one with tags, and *Cancel* keeps it
   * select first, then click: the selection is highlighted with the last highlighter used, including when the click has just injected the script and is still loading (in the right one of repeated phrases, beside restored highlights, with no "came back" notice on a page with nothing saved), and with a highlighter picked in another tab; with the toolbar open, the button only hides it
   * picking a colour with text selected: in pointer mode a drag only selects, and the colour click highlights it in that colour, switches to that highlighter and clears the selection; the same from the eraser with a keyboard selection; with nothing selected it only picks the highlighter
   * the note editor: a press inside keeps it open, a press on the page or the toolbar closes it; it opens at 360 by 150; the bottom-right corner, left edge and top edge resize it (left and top moving it, the opposite side staying put), never below its minimum width or past the bottom of the screen; the size is stored with that highlight and not as a setting; another highlight's note still opens at the usual size and the resized one at its own; after a reload, each note opens at its own size
   * a toolbar left in the page by an older copy of the script is replaced, not doubled
   * a page narrower than the toolbar (the frame really resized, as a large browser zoom does): the toolbar wraps and stays on screen, a note opened there fits (its usual height cut down to the short frame), and with room again the toolbar returns to its place. Virtual time runs no rendering steps, so the harness fires the `resize` event itself; the real-Chrome run below zooms for real
   * restoring after a reload across new inline markup and re-ordered content
   * picking the right one of repeated phrases
   * highlights that span blocks
   * vanished text being reported, not misplaced
   * the page being unable to open or read the toolbar
   * the automatic-restore notice: when it appears, including when the toolbar opens before the saved highlights have loaded; when it doesn't; where *Turn on* leads; and that *Don't show again* is remembered
   * which page is "the same page": tracking parameters, credentials and a plain `#fragment` are dropped, a `#/route` and other parameters are kept, and `chrome:`, `data:` and `javascript:` pages get no key; a page reached through a tracking link is saved under, and records, only its clean address
   * a page that re-renders after loading gets its highlights put back, and one that moves to another address without a reload (`history.pushState`) shows that address's highlights instead
   * malformed stored entries (no id, or `null`) are left out, both on load and in a change arriving from another tab
   * highlights from installed sets: drawn with a dotted underline next to yours, also on the very same words; resting on one shows the set's name and its note as text (markup in it never runs); they offer no colours or trash, open no editor and ignore the eraser; you can highlight their words too; *Show on pages* off and on, and removing the set, update the page live and leave your own and the page's text as they were
   * the settings page: the menu and views; every filter (text, tag, page, domain as a regular expression including a broken one, colour, dates, note, set, author); delete and *Remove page* through the confirmation (*Cancel* keeps it); export with an unchecked highlight (only the checked ones in the file, with exactly the documented fields, `file:` pages never offered, *All*, Markdown); *Share to hub* saving and opening the hub's page; installed sets (others' notes shown as text, *Update* only when the hub's version differs, *Show on pages*, *Remove*); the hub list shown from storage without going online, and its search; automatic restore, colours, storage use; backup contents, *Delete my highlights*, restore (highlights and sets back as they were, nothing doubled on a second restore, anything else refused with nothing changed)
   * the set checker fed hostile files: addresses cleaned, `javascript:`, `data:` and `file:` pages dropped, text-direction overrides and control characters removed (line breaks and the zero-width non-joiner Persian needs kept in notes), `__proto__` polluting nothing, lengths capped, too many highlights or pages, files over 2 MB, non-JSON, the wrong format and a damaged highlight each refused, a written set reading back the same, and hub lists with bad ids, fingerprints or doubles refused
   * The test server serves only `src/` and `test/` (never `keys/`), and each harness gets 60 s of virtual time
3. **End-to-end in real Chrome** ([scripts/e2e.py](scripts/e2e.py), 110 checks). This loads the **built** extension into headless Chrome 152 over the DevTools pipe. Branded Chrome ignores `--load-extension`, so the harnesses above could never load the real thing. It uses the real service worker, real storage, real script registration and real mouse and keyboard input. DNS resolves nothing but `127.0.0.1`. Its waits use a monotonic clock, for the same reason.
   * **As shipped:**
     * it loads
     * it registers no script and holds no site access
     * nothing appears in a page you haven't clicked on
     * the service worker is refused when it tries to script a page without a click
     * the background reports that the page isn't covered by automatic restore
     * the settings page reports auto-restore as off, `options.html#auto` lands on that setting, and the terms page shows this build's version
   * **With site access granted:** this run adds `host_permissions` to a copy of the build. Chrome reports that identically to the runtime grant, which needs a click headless Chrome can't make. It checks the following:
     * the auto-restore script is registered
     * the toolbar's inject-on-click path works on a tab opened earlier
     * a real drag highlights and autosaves
     * a chosen highlighter is used
     * a typed note autosaves, its icon appears only once it has text, and its text stays out of the page's DOM
     * `Esc` closes the editor
     * a note opens at 360 by 150; a real drag on the editor's bottom-right corner resizes it and the size is stored with that highlight; a real click outside it closes it; opened again it has that size, while another highlight's note opens at the usual size
     * the note's text box sits inside its frame and a long unbroken line wraps instead of scrolling sideways
     * the note's trash asks in a dialog above the page; a real `Esc` answers only the dialog (the note and the editor stay); a real click on *Delete note* deletes only the note and closes the editor
     * real typing: `Field Notes` + Enter becomes `field-notes`, a comma adds a tag, a tag used on another page is suggested, arrow down + Enter adds it, a real click on a chip's x removes a tag, and that tag is no longer suggested
     * resting the real pointer on a highlight shows the panel above it with the five colours, its own marked; a real click on another colour recolours it in storage and on the page, leaving the highlighter in use alone; its trash asks first for a highlight with tags, then deletes it from storage and the page
     * after a reload both highlights return in the right paragraph, in their colours, with the note icon and no toolbar
     * asked from the page, the background confirms automatic restore covers it, and the toolbar shows no notice
     * the eraser removes a highlight from page and storage
     * in pointer mode a real drag only selects, and a real click on a colour then highlights that text in it, clears the selection and turns that highlighter on
     * a real pinch zoom to 2.5x leaves the toolbar where it was on screen and at its own size, while a highlight's hover panel is magnified with the page, just above it and on screen; a real click on it works and a real drag keeps it under the pointer; pinched back out, it is where it was
     * at 400% browser zoom (`chrome.tabs.setZoom`) the toolbar wraps to fit the narrower page with every button on it, and back at 100% it is where it was
     * a colour changed in the settings repaints the open page live
     * *Back up* downloads a backup holding the highlight, its note and the changed colour
     * with the auto-restore script then unregistered, a reload brings nothing back by itself, while the toolbar button does and shows the notice; a real mouse click on its *Turn on* opens `options.html#auto`
     * text selected with a real drag before that click (nothing of the extension's on the page yet) is highlighted with the last highlighter used, saved, and the selection cleared
     * after the extension is reloaded (the copy in the tab cut off from it), a real hover makes that copy remove its toolbar, and the toolbar button then gives one toolbar and one hover panel, not two
     * sync storage stays empty

   * **The hub:** a hub signed with a key made for the run, served by `scripts/hub.py`'s own server on a random port, and a copy of the build pointed at it (hub address, content security policy and key changed, plus site access). It checks the following:
     * nothing is asked of the hub before you click *Refresh*; then the signed list is downloaded and shown
     * *View* shows a hostile set as text: markup in its name, description and notes doesn't run, its `javascript:` page is left out and a text-direction override is removed
     * *Install* keeps the set, and its highlights appear on the open page at once, with a dotted underline and no fill; after a reload, yours and the set's are both drawn on overlapping words; the set's notes are not in the page's DOM; resting the real pointer on one shows the set's name and its note
     * *Show on pages* takes the set off the open page and brings it back
     * refused: a set file changed after the owner listed it; a list changed after signing; a list signed with another key; an older list properly signed (the cached list stays as it was)
     * the settings page and the background can reach no other address, even one on this machine; markup can't be put into the settings page at all (Trusted Types)
     * *Export* with one highlight unchecked saves only the other; *Share to hub* saves the file and opens the hub's page in a tab, and that page takes the file in for review
     * *Back up*, then *Remove* the set (off the page and out of storage) and *Delete my highlights* (likewise), then *Restore* with the file: all of it back, on the open page too
     * the extension asked the hub only for the list, its signature and the sets, with no cookies and no referrer

     Every run also checks that no request left the machine (and that the recorder saw the page's own loads) and that no extension context threw an error.
4. **Reproducible build:** two clean builds give the same zip SHA-256.

## Known limitations

* **Typing a note or a tag can be observed by a hostile page.** Keyboard and input events cross shadow-root boundaries by design, so a page that listens in the capture phase sees each key as you type a note or a tag. Verified in testing: such a listener logged every character. A note that's already saved can't be read, and mainstream session-replay tools read field *values*, which the closed shadow root hides from them. A site would have to log raw keystrokes on purpose. The complete fix is to move the note editor into an extension-origin frame. That needs one web-accessible page, which the current checks forbid, and it would let pages detect the extension. Until then, don't type sensitive notes on sites you don't trust.
* **With automatic restore on, a site can tell the extension is installed:** the highlight stylesheet is present on every granted page and can be probed. With it off (the default), nothing of the extension is in a page until you click the button.
* **What can't be highlighted:**
  * text in form fields, editable areas or another site's frames: only the top frame is scripted
  * text inside a page's own shadow DOM (some web components)
  * Chrome's PDF viewer
  * `chrome://` pages and the Web Store: the button shows *n/a*
  * `file://` pages, unless you enable *Allow access to file URLs* for the extension
* **The real *Turn on* permission dialog isn't covered by the tests.** Headless Chrome can't show Chrome's own permission prompt, so the end-to-end run supplies the access through the manifest instead. Chrome reports either kind of grant the same way through `permissions.getAll()`, which is all the extension reads.
* **The hub's page for sending sets** is part of the local test server (`make hub-serve`). Once the hub is on GitHub, sharing means opening an issue there and attaching the file; GitHub keeps the issue public.
* **A set is only as good as its author and the owner's review.** The checks make sure a set can't do anything; they can't make it right.
* **Incognito** (only if you allow the extension there): Chrome shares extension storage between normal and Incognito windows, so highlights made in Incognito are saved like any others and outlive the session. Not tested.
* **After reloading or updating the extension, reload open tabs once.** Chrome leaves the old copy of the script running in tabs that were already open, cut off from storage. That copy removes its toolbar at the next mouse or keyboard event, and the toolbar button replaces any toolbar it left behind.
* **Pinch-zoomed in, the delete confirmation can sit partly off screen.** It is a native dialog, centred on the unmagnified page.
* A highlight whose text changes on the page (edited or re-worded) is kept but no longer drawn. Short, repeated phrases on pages that change a lot can land on a different occurrence: the context scoring makes this rare, not impossible.

## Changes

* **1.0** (2026-12-03): first release.

## Building and installing

```sh
make                # security checks + dist/unpacked/ + dist/scholiast-1.0.zip
make check          # security checks only
make test           # all browser tests: test/ harnesses + end-to-end (needs Chrome)
make e2e            # end-to-end only
make crx            # optional signed .crx (needs Chrome; creates keys/scholiast.pem: keep it private)
make clean
make hub-demo       # a local hub to try sets on; see "The hub" for the rest
```

**Install:**

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select `dist/unpacked/`.

After a rebuild, click the extension's reload icon in `chrome://extensions`. Your data stays, because the folder is the same. To have highlights return as pages load, open the settings and turn on *Restore highlights automatically*.

Chrome on Windows and macOS won't install a self-signed `.crx` from outside the Web Store unless policy allows it, so *Load unpacked* is the practical route.

## Layout

```
src/                      the extension (edit here)
  manifest.json
  options.html            settings page: your highlights, installed sets, hub, settings
  terms.html              terms and privacy (every caveat lives here)
  js/shared.js            storage helpers (content script + settings page)
  js/highlighter.js       highlighter, eraser, notes, toolbar, restore, installed sets on pages
  js/background.js        toolbar button, auto-restore registration
  js/options.js           settings page
  js/list.js              the filterable lists on the settings page
  js/sets.js              set and backup files: reading (checking), writing, installing
  js/hub.js               the only code that goes online: download and verify from the hub
  js/hub-config.js        the hub's address, its page for sending sets, the owner's key
  js/terms.js             fills in the hub address and version on the terms page
  css/highlights.css      the only CSS injected into pages
  css/options.css
  icons/                  the extension's icon at 16, 32, 48 and 128 pixels
test/                     browser harnesses (stubbed chrome.*), run by `make test`
scripts/check.py          security checks (`make check`, every build)
scripts/test.py           runs the test/ harnesses
scripts/e2e.py            end-to-end test of the built extension in real Chrome
scripts/hub.py            the hub owner's tool (`make hub-*`)
Makefile
dist/  build/  keys/  hub/   generated (git-ignored)
```
