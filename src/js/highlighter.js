// highlighter.js -- the highlighter, the eraser, notes, tags and the toolbar.
//
// Runs in the extension's isolated world. There are two ways in:
//
//   * auto-restore: registered for the sites you granted in the settings. It
//     paints the highlights saved for the page and adds no UI.
//   * the toolbar: injected by a click on the toolbar button (activeTab).
//
// Besides your own highlights it draws those of installed sets (other
// people's, from the hub) for the page: read-only, with a dotted underline
// instead of a fill, and their note shown when the pointer rests on them.
//
// How a highlight survives a reload: the page's visible text is flattened into
// one string (runs of whitespace collapsed to a single space), and a highlight
// stores the selected text, 64 characters of context on each side, and the
// offset it was found at. On the next visit every occurrence of the text is
// scored on how well the context and the offset still match, and the best one
// is wrapped in <mark> elements again. Nothing about the DOM structure is
// stored, so a page can be re-styled, re-ordered or re-rendered and the
// highlight still lands in the right place.
//
// The toolbar, the note editor (note and tags) and the hover panel live in a
// closed shadow root that is never handed to the page, so the site's own
// scripts cannot read your notes or tags. They can still observe keystrokes: keyboard and input events are
// composed, so a capture-phase listener on the page's window sees each key
// typed into the note editor before we do (see CHANGES.md, known limitations).

(function () {
  'use strict';

  if (window.__schLoaded) { return; }
  window.__schLoaded = true;

  var A = window.SCH;
  var CTX = 64;              // characters of context stored on each side
  var MAX_PASSES = 40;       // re-placement attempts before we stop watching
  var HOST_ID = 'sch-ui';
  var PEEK_DELAY = 250;      // ms the pointer rests on a highlight before its panel shows
  var PEEK_LINGER = 300;     // ms the panel stays after the pointer leaves
  var MAX_SUGGESTIONS = 6;   // tags offered at once
  // The note editor's width and its text box's height: as it opens, and the
  // smallest it can be resized to.
  var NOTE_SIZE = { width: 360, height: 150 };
  var NOTE_MIN = { width: 240, height: 48 };

  var INLINE = new Set(('A ABBR B BDI BDO BIG BR CITE CODE DATA DEL DFN EM FONT I INS KBD ' +
    'LABEL MARK NOBR Q RP RT RUBY S SAMP SMALL SPAN STRONG SUB SUP TIME TT U VAR WBR').split(' '));
  var SKIP = new Set(('SCRIPT STYLE NOSCRIPT TEMPLATE TEXTAREA INPUT SELECT OPTION OPTGROUP ' +
    'IFRAME FRAME OBJECT EMBED AUDIO VIDEO CANVAS SVG MATH HEAD TITLE META LINK').split(' '));

  var state = {
    key: A.pageKey(location.href),
    items: [],
    colors: A.DEFAULT_COLORS.slice(),
    slot: 0,
    bar: null,
    mode: 'hl',              // 'hl' | 'erase' | 'pause'
    open: false,
    unplaced: 0,
    passes: 0,
    ready: false,
    noteId: null,
    quiet: false,            // the user said "don't show again" to the hint
    hinted: false,           // the hint was considered on this page load
    loaded: 0,               // highlights read from storage for this page
    imported: [],            // installed sets' highlights for this page (read-only)
    // Times on the monotonic clock: the wall clock can be set back (a clock
    // sync), which would make "less than 500 ms ago" last much longer.
    added: -1e9,             // time of the last highlight, to ignore its click
    wrote: -1e9              // time of our last write, to ignore its own event
  };

  var ui = null;             // { host, root, bar, note, tip, toast, ... }
  var observer = null;
  var pending = null;        // debounce timer for the re-placement pass
  var saveTimer = null;
  var pendingSpan = null;    // a selection the toolbar button caught before we were ready
  var toastTimer = null;
  var savedTimer = null;     // fades the editor's "Saved"
  var peekId = null;         // the highlight the hover panel belongs to
  var peekTimer = null;      // the hover panel's pending show or hide
  var asking = null;         // what the open confirmation does on "yes"
  var tagPool = {};          // tag -> highlights using it on every other page
  var suggestion = -1;       // the tag suggestion picked with the arrow keys
  var retired = false;       // this copy's extension is gone (see live)
  var importTimer = null;    // the note of a set's highlight, about to show

  // ---------------------------------------------------------------- text index

  var skipCache = new WeakMap();

  function skipParent(el) {
    var cached = skipCache.get(el);
    if (cached !== undefined) { return cached; }
    var bad = el.isContentEditable === true;
    if (!bad) {
      for (var e = el; e; e = e.parentElement) {
        if (SKIP.has(e.tagName) || e.id === HOST_ID) { bad = true; break; }
      }
    }
    skipCache.set(el, bad);
    return bad;
  }

  function isSpace(code) {
    return code === 32 || (code >= 9 && code <= 13) || code === 160 || code === 5760 ||
      (code >= 8192 && code <= 8202) || code === 8232 || code === 8233 ||
      code === 8239 || code === 8287 || code === 12288;
  }

  function isInvisible(code) {
    return code === 173 || (code >= 8203 && code <= 8207) || code === 8288 || code === 65279;
  }

  function inlineUpTo(node, stop) {
    for (var el = node.parentElement; el && el !== stop; el = el.parentElement) {
      if (!INLINE.has(el.tagName)) { return false; }
    }
    return true;
  }

  // True when the browser renders a line or box break between two text nodes,
  // i.e. when something other than an inline element sits between them.
  function needsBreak(prev, node) {
    if (!prev) { return false; }
    if (prev.parentElement === node.parentElement) { return false; }
    var chain = new Set();
    for (var el = prev.parentElement; el; el = el.parentElement) { chain.add(el); }
    var common = node.parentElement;
    while (common && !chain.has(common)) { common = common.parentElement; }
    return !(inlineUpTo(prev, common) && inlineUpTo(node, common));
  }

  // { text, segs: [{ node, start, end, offs }] } where offs[i] is the offset
  // inside node.data of the i-th character this segment contributed.
  function buildIndex() {
    var root = document.body || document.documentElement;
    var segs = [];
    var text = '';
    var prev = null;
    if (!root) { return { text: '', segs: segs }; }
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.data) { return NodeFilter.FILTER_REJECT; }
        var parent = node.parentElement;
        if (!parent || skipParent(parent)) { return NodeFilter.FILTER_REJECT; }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      if (needsBreak(prev, node) && text && text.charCodeAt(text.length - 1) !== 32) {
        text += ' ';
      }
      var data = node.data;
      var out = '';
      var offs = [];
      var lastSpace = text.length === 0 || text.charCodeAt(text.length - 1) === 32;
      for (var i = 0; i < data.length; i++) {
        var code = data.charCodeAt(i);
        if (isInvisible(code)) { continue; }
        if (isSpace(code)) {
          if (lastSpace) { continue; }
          out += ' ';
          offs.push(i);
          lastSpace = true;
        } else {
          out += data[i];
          offs.push(i);
          lastSpace = false;
        }
      }
      if (out) {
        segs.push({ node: node, start: text.length, end: text.length + out.length, offs: offs });
        text += out;
      }
      prev = node;
    }
    return { text: text, segs: segs };
  }

  // How many of a segment's characters come before `offset` in its node
  // (binary search: offs is ascending).
  function lowerBound(offs, offset) {
    var lo = 0;
    var hi = offs.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (offs[mid] < offset) { lo = mid + 1; } else { hi = mid; }
    }
    return lo;
  }

  function firstAtOrAfter(seg, offset) {
    var i = lowerBound(seg.offs, offset);
    return i < seg.offs.length ? seg.start + i : -1;
  }

  function lastBefore(seg, offset) {
    var i = lowerBound(seg.offs, offset);
    return i > 0 ? seg.start + i - 1 : -1;
  }

  // A live selection -> offsets into index.text.
  function rangeToOffsets(index, range) {
    var common = range.commonAncestorContainer;
    var start = -1;
    var end = -1;
    for (var i = 0; i < index.segs.length; i++) {
      var seg = index.segs[i];
      if (common.nodeType === 1 && !common.contains(seg.node)) { continue; }
      if (common.nodeType === 3 && seg.node !== common) { continue; }
      if (!range.intersectsNode(seg.node)) { continue; }
      var from = seg.node === range.startContainer ? range.startOffset : 0;
      var to = seg.node === range.endContainer ? range.endOffset : seg.node.data.length;
      if (to <= from) { continue; }
      var a = firstAtOrAfter(seg, from);
      var b = lastBefore(seg, to);
      if (a < 0 || b < 0 || b < a) { continue; }
      if (start < 0) { start = a; }
      end = b + 1;
    }
    if (start < 0 || end <= start) { return null; }
    while (start < end && index.text.charCodeAt(start) === 32) { start++; }
    while (end > start && index.text.charCodeAt(end - 1) === 32) { end--; }
    return end > start ? { start: start, end: end } : null;
  }

  function tailMatch(a, b) {
    var n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) { n++; }
    return n;
  }

  function headMatch(a, b) {
    var n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) { n++; }
    return n;
  }

  // Where does this saved highlight belong in the page as it is now?
  function locate(index, item) {
    if (!item.text) { return null; }
    var hay = index.text;
    var best = null;
    var at = hay.indexOf(item.text);
    var seen = 0;
    while (at !== -1 && seen < 400) {
      seen++;
      var pre = hay.slice(Math.max(0, at - CTX), at);
      var suf = hay.slice(at + item.text.length, at + item.text.length + CTX);
      var score = tailMatch(pre, item.prefix || '') + headMatch(suf, item.suffix || '');
      score -= Math.min(24, Math.abs(at - (item.start || 0)) / 300);
      if (!best || score > best.score) {
        best = { start: at, end: at + item.text.length, score: score };
      }
      at = hay.indexOf(item.text, at + 1);
    }
    return best;
  }

  // ---------------------------------------------------------------- rendering

  function marksOf(id) {
    return document.querySelectorAll('mark.sch-hl[data-sch-id="' + CSS.escape(id) + '"]');
  }

  function flagsOf(id) {
    return document.querySelectorAll('span.sch-note-flag[data-sch-id="' + CSS.escape(id) + '"]');
  }

  function markClass(item) {
    return 'sch-hl sch-c' + item.color + (A.hasNote(item) ? ' sch-has-note' : '');
  }

  // Your highlight's <mark>, and an installed set's.
  function ownMark(item) {
    return function () {
      var mark = document.createElement('mark');
      mark.className = markClass(item);
      mark.setAttribute('data-sch-id', item.id);
      return mark;
    };
  }

  function importedMark(item) {
    return function () {
      var mark = document.createElement('mark');
      mark.className = 'sch-imp sch-c' + item.color;
      mark.setAttribute('data-sch-imp', item.id);
      return mark;
    };
  }

  function importedMarks(id) {
    return document.querySelectorAll('mark.sch-imp[data-sch-imp="' + CSS.escape(id) + '"]');
  }

  // Wrap [start, end) of the index in marks made by makeMark.
  function wrapRange(index, start, end, makeMark) {
    var pieces = [];
    for (var i = 0; i < index.segs.length; i++) {
      var seg = index.segs[i];
      if (seg.end <= start || seg.start >= end) { continue; }
      var a = Math.max(start, seg.start) - seg.start;
      var b = Math.min(end, seg.end) - seg.start;
      if (b <= a) { continue; }
      var from = seg.offs[a];
      var to = b < seg.offs.length ? seg.offs[b] : seg.offs[b - 1] + 1;
      if (to > from) { pieces.push({ node: seg.node, from: from, to: to }); }
    }
    if (!pieces.length) { return false; }
    var made = 0;
    // Back to front: wrapping splits the text node, which only moves text that
    // comes after the piece we just wrapped.
    for (var p = pieces.length - 1; p >= 0; p--) {
      var piece = pieces[p];
      var len = piece.node.data ? piece.node.data.length : 0;
      if (piece.from >= len) { continue; }
      try {
        var range = document.createRange();
        range.setStart(piece.node, piece.from);
        range.setEnd(piece.node, Math.min(piece.to, len));
        range.surroundContents(makeMark());
        made++;
      } catch (err) {
        // The node moved under us; the next pass will try again.
      }
    }
    return made > 0;
  }

  // Bring a highlight's marks up to date with the item: its colour, the note
  // underline and the note flag.
  function decorate(item) {
    var old = flagsOf(item.id);
    for (var i = 0; i < old.length; i++) { old[i].remove(); }
    var marks = marksOf(item.id);
    for (var m = 0; m < marks.length; m++) { marks[m].className = markClass(item); }
    // An empty note leaves nothing on the page at all.
    if (!A.hasNote(item) || !marks.length) { return; }
    var flag = document.createElement('span');
    flag.className = 'sch-note-flag';
    flag.setAttribute('data-sch-id', item.id);
    flag.setAttribute('role', 'button');
    flag.setAttribute('aria-label', 'Highlight note');
    marks[marks.length - 1].after(flag);
  }

  function unrender(id) {
    var flags = flagsOf(id);
    for (var f = 0; f < flags.length; f++) { flags[f].remove(); }
    unwrap(marksOf(id));
  }

  // Every installed set's mark off the page, its text left as it was.
  function unrenderImported() {
    unwrap(document.querySelectorAll('mark.sch-imp'));
  }

  function unwrap(marks) {
    for (var i = 0; i < marks.length; i++) {
      var mark = marks[i];
      var parent = mark.parentNode;
      if (!parent) { continue; }
      while (mark.firstChild) { parent.insertBefore(mark.firstChild, mark); }
      parent.removeChild(mark);
      parent.normalize();
    }
  }

  function applyColors() {
    var style = document.documentElement.style;
    for (var i = 0; i < state.colors.length; i++) {
      style.setProperty('--sch-hl-' + i, A.hexToRgba(state.colors[i], A.ALPHA));
      style.setProperty('--sch-line-' + i, A.hexToRgba(state.colors[i], 0.95));
    }
    if (ui) { paintColors(); }
  }

  // One pass over the saved highlights (yours, then installed sets'), placing
  // everything not on the page yet. Only yours count as "could not be placed".
  function placeAll() {
    if (!state.items.length && !state.imported.length) {
      state.unplaced = 0;
      return;
    }
    var index = buildIndex();
    var todo = [];
    var missing = 0;
    state.items.forEach(function (item) {
      if (marksOf(item.id).length) { return; }
      var hit = locate(index, item);
      if (!hit) { missing++; return; }
      todo.push({ item: item, hit: hit, own: true });
    });
    state.imported.forEach(function (item) {
      if (importedMarks(item.id).length) { return; }
      var hit = locate(index, item);
      if (hit) { todo.push({ item: item, hit: hit, own: false }); }
    });
    todo.sort(function (a, b) { return b.hit.start - a.hit.start; });
    withoutObserver(function () {
      // Back to front, so wrapping never moves text still to be wrapped,
      // except where two highlights overlap (yours and a set's on the same
      // words): wrapping split the text nodes, so the index is built again.
      // The text itself is unchanged, so the offsets still hold.
      var wrappedFrom = Infinity;
      todo.forEach(function (t) {
        if (t.hit.end > wrappedFrom) {
          index = buildIndex();
          wrappedFrom = Infinity;
        }
        var made = wrapRange(index, t.hit.start, t.hit.end, t.own ? ownMark(t.item) : importedMark(t.item));
        if (made) { wrappedFrom = t.hit.start; }
        if (!t.own) { return; }
        if (made) { decorate(t.item); } else { missing++; }
      });
    });
    state.unplaced = missing;
    updateBar();
  }

  // ------------------------------------------------------------------ storage

  function save() {
    if (saveTimer) { clearTimeout(saveTimer); }
    saveTimer = setTimeout(flush, 200);
  }

  function flush() {
    saveTimer = null;
    if (!state.key) { return; }
    state.wrote = performance.now();
    A.writePage(state.key, { title: document.title, items: state.items }).catch(function (err) {
      // Full storage, or the extension was reloaded under this page.
      toast('Not saved: ' + ((err && err.message) || err));
    });
  }

  function loadPage() {
    return Promise.all([A.readPage(state.key), loadImported()]).then(function (got) {
      state.items = A.itemsOf(got[0]);
      state.loaded = state.items.length;
      state.imported = got[1];
      state.passes = 0;
      placeAll();
    });
  }

  // The highlights of the installed sets that are switched on, for this page:
  // [{ id: 'set/item', color, text, prefix, suffix, start, note, set }].
  function loadImported() {
    if (!state.key) { return Promise.resolve([]); }
    var key = A.IPAGE_PREFIX + state.key.slice(A.PAGE_PREFIX.length);
    return chrome.storage.local.get(key).then(function (got) {
      var rec = got[key];
      var sets = rec && rec.sets && typeof rec.sets === 'object' ? rec.sets : {};
      var ids = Object.keys(sets);
      return chrome.storage.local.get(ids.map(function (id) { return A.SET_PREFIX + id; })).then(function (metas) {
        var out = [];
        ids.forEach(function (id) {
          var meta = metas[A.SET_PREFIX + id];
          if (!meta || meta.enabled === false) { return; }
          A.itemsOf(sets[id]).forEach(function (it) {
            out.push({
              id: id + '/' + it.id, color: it.color, text: it.text, prefix: it.prefix, suffix: it.suffix,
              start: it.start, note: typeof it.note === 'string' ? it.note : '', set: String(meta.name || '')
            });
          });
        });
        return out;
      });
    });
  }

  // An installed set was added, changed, switched or removed.
  function refreshImported() {
    loadImported().then(function (list) {
      withoutObserver(unrenderImported);
      state.imported = list;
      state.passes = 0;
      placeAll();
    });
  }

  // ------------------------------------------------------------ create / erase

  function inUi(node) {
    if (!node) { return false; }
    var el = node.nodeType === 1 ? node : node.parentElement;
    return !!(el && el.closest && el.closest('#' + HOST_ID));
  }

  function usableRange(range) {
    if (!range || range.collapsed) { return false; }
    var common = range.commonAncestorContainer;
    if (!document.body || !document.body.contains(common)) { return false; }
    if (inUi(common)) { return false; }
    var el = common.nodeType === 1 ? common : common.parentElement;
    if (el && el.isContentEditable) { return false; }
    return range.toString().trim().length > 0;
  }

  // The page's selection as text plus the context that finds it again (the
  // same shape as a saved highlight), and the index it was measured against.
  // Null when nothing usable is selected.
  function selectedSpan() {
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount) { return null; }
    var range = sel.getRangeAt(0);
    if (!usableRange(range)) { return null; }
    var index = buildIndex();
    var span = rangeToOffsets(index, range);
    if (!span) { return null; }
    var text = index.text.slice(span.start, span.end);
    if (!text.trim()) { return null; }
    return {
      index: index,
      text: text,
      prefix: index.text.slice(Math.max(0, span.start - CTX), span.start),
      suffix: index.text.slice(span.end, span.end + CTX),
      start: span.start
    };
  }

  // Highlight a span with the current highlighter. A span the toolbar button
  // caught while the saved highlights were still loading was measured before
  // they were painted, so it is checked against a fresh index and, if the page
  // moved meanwhile, found again by its text and context.
  function addSpan(span, index) {
    index = index || buildIndex();
    var start = span.start;
    if (index.text.slice(start, start + span.text.length) !== span.text) {
      var hit = locate(index, span);
      if (!hit) { return; }
      start = hit.start;
    }
    var end = start + span.text.length;
    var sel = window.getSelection();
    for (var i = 0; i < state.items.length; i++) {
      var it = state.items[i];
      if (it.color === state.slot && it.text === span.text && Math.abs((it.start || 0) - start) < 2) {
        if (sel) { sel.removeAllRanges(); }
        return;                                  // already highlighted in this colour
      }
    }
    var item = {
      id: crypto.randomUUID(),
      color: state.slot,
      text: span.text,
      prefix: index.text.slice(Math.max(0, start - CTX), start),
      suffix: index.text.slice(end, end + CTX),
      start: start,
      note: '',
      created: Date.now()
    };
    var ok = false;
    withoutObserver(function () {
      ok = wrapRange(index, start, end, ownMark(item));
    });
    if (!ok) { return; }
    state.items.push(item);
    state.added = performance.now();
    save();
    if (sel) { sel.removeAllRanges(); }
    updateBar();
  }

  function addFromSelection() {
    var span = selectedSpan();
    if (span) { addSpan(span, span.index); }
  }

  function itemById(id) {
    for (var i = 0; i < state.items.length; i++) {
      if (state.items[i].id === id) { return state.items[i]; }
    }
    return null;
  }

  function removeItem(id) {
    withoutObserver(function () { unrender(id); });
    state.items = state.items.filter(function (it) { return it.id !== id; });
    if (state.noteId === id) { closeNote(); }
    if (peekId === id) { hidePeek(); }
    save();
    updateBar();
  }

  // ------------------------------------------------------------- page listeners

  function onMouseUp(e) {
    if (!state.open || state.mode !== 'hl' || !state.ready) { return; }
    if (e.button !== 0 || inUi(e.target)) { return; }
    if (e.target && e.target.closest && e.target.closest('span.sch-note-flag')) { return; }
    addFromSelection();
  }

  function onClick(e) {
    var target = e.target;
    if (!target || !target.closest || inUi(target)) { return; }
    var flag = target.closest('span.sch-note-flag');
    if (flag) {
      // Our own element: never let the click reach the page (it may sit inside
      // a link) and open the note instead.
      e.preventDefault();
      e.stopPropagation();
      openNote(flag.getAttribute('data-sch-id'), flag);
      return;
    }
    if (!state.open) { return; }
    // The click that ends the drag of a fresh highlight lands on the <mark> we
    // just created; it must not count as "open the note".
    if (performance.now() - state.added < 500) { return; }
    var mark = target.closest('mark.sch-hl');
    if (!mark) { return; }
    var id = mark.getAttribute('data-sch-id');
    if (state.mode === 'erase') {
      e.preventDefault();
      e.stopPropagation();
      deleteHighlight(id);
    } else if (state.mode === 'hl') {
      e.preventDefault();
      e.stopPropagation();
      openNote(id, mark);
    }
  }

  // A note flag shows its note; a highlight shows its hover panel.
  function onOver(e) {
    var target = e.target;
    if (!target || !target.closest || inUi(target)) { return; }
    var flag = target.closest('span.sch-note-flag');
    if (flag) {
      var item = itemById(flag.getAttribute('data-sch-id'));
      if (item && A.hasNote(item) && state.noteId !== item.id) { showTip(item.note, flag); }
      return;
    }
    var mark = target.closest('mark.sch-hl');
    if (mark) {
      schedulePeek(mark, e);
      return;
    }
    var imp = target.closest('mark.sch-imp');
    if (imp) { scheduleImported(imp, e); }
  }

  // A set's highlight shows which set it is from, and its note.
  function scheduleImported(mark, e) {
    if (e.buttons) { return; }
    clearTimeout(importTimer);
    var x = e.clientX;
    var y = e.clientY;
    importTimer = setTimeout(function () {
      var id = mark.getAttribute('data-sch-imp');
      var item = state.imported.filter(function (it) { return it.id === id; })[0];
      if (!item || !mark.isConnected) { return; }
      ensureUi();
      ui.tip.textContent = item.set + (A.hasNote(item) ? '\n\n' + item.note : '');
      place(ui.tip, lineBox(mark, x, y));
    }, PEEK_DELAY);
  }

  function onOut(e) {
    var target = e.target;
    if (!target || !target.closest) { return; }
    if (target.closest('span.sch-note-flag')) { hideTip(); }
    var imp = target.closest('mark.sch-imp');
    if (imp && !(e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('mark.sch-imp') === imp)) {
      clearTimeout(importTimer);
      hideTip();
    }
    var mark = target.closest('mark.sch-hl');
    if (mark && !sameHighlight(mark, e.relatedTarget)) { schedulePeekHide(); }
  }

  // Is `node` inside a mark of the same highlight as `mark`? (A highlight is
  // one <mark> per text node it covers.)
  function sameHighlight(mark, node) {
    var el = node && (node.nodeType === 1 ? node : node.parentElement);
    var other = el && el.closest ? el.closest('mark.sch-hl') : null;
    return !!other && other.getAttribute('data-sch-id') === mark.getAttribute('data-sch-id');
  }

  // Floating panels point at where things were: scrolling puts them away.
  function onScroll() {
    hideTip();
    hidePeek();
  }

  function onKeyDown(e) {
    // Keys pressed inside our own UI are handled there (onUiKey).
    if (inUi(e.target)) { return; }
    if (e.key === 'Escape' && state.open) {
      if (state.noteId) { closeNote(); } else { closeUi(); }
    }
  }

  // ------------------------------------------------------------------ watching

  function withoutObserver(fn) {
    if (observer) { observer.disconnect(); }
    try {
      fn();
    } finally {
      if (observer) {
        observer.takeRecords();
        observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      }
    }
  }

  function schedulePass() {
    if (pending) { return; }
    pending = setTimeout(function () {
      pending = null;
      pass();
    }, 450);
  }

  // Single-page apps swap the document under us: re-key, and re-place anything
  // a re-render has thrown away.
  function pass() {
    var key = A.pageKey(location.href);
    if (key !== state.key) {
      withoutObserver(function () {
        for (var i = 0; i < state.items.length; i++) { unrender(state.items[i].id); }
        unrenderImported();
      });
      state.imported = [];
      closeNote();
      hideHint();
      state.key = key;
      state.hinted = false;
      loadPage();
      return;
    }
    if (state.passes >= MAX_PASSES) { return; }
    var missing = state.items.some(function (it) { return !marksOf(it.id).length; }) ||
      state.imported.some(function (it) { return !importedMarks(it.id).length; });
    if (!missing) { return; }
    state.passes++;
    placeAll();
  }

  function watch() {
    observer = new MutationObserver(live(schedulePass));
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    window.addEventListener('popstate', live(schedulePass), true);
    window.addEventListener('hashchange', live(schedulePass), true);
  }

  // Reloading, updating or removing the extension leaves this copy running in
  // the tabs it was in, cut off from storage, and the toolbar button may then
  // add a fresh copy beside it. So a copy that finds its extension gone takes
  // its UI away and stops answering the page (and a fresh copy removes UI an
  // older copy left behind: see ensureUi).
  function live(fn) {
    return function (e) {
      if (retired) { return; }
      if (!chrome.runtime || !chrome.runtime.id) {
        retired = true;
        if (observer) { observer.disconnect(); }
        observer = null;
        if (ui) { ui.host.remove(); }
        return;
      }
      fn(e);
    };
  }

  // ------------------------------------------------------------------------ UI
  //
  // Everything the extension shows lives in one closed shadow root: the
  // toolbar, the note editor (the note and its tags), the hover panel on a
  // highlight, the note tip, two notices and the confirmation dialog. All but
  // the dialog sit on one layer that covers what is on screen (see followView).

  var UI_CSS = [
    ':host, * { box-sizing: border-box; }',
    // The dark card every panel is drawn on.
    '.panel {',
    '  font: 500 13px/1.3 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;',
    '  color: #f4f4f5; -webkit-font-smoothing: antialiased; pointer-events: auto;',
    '  background: #18181b; border: 1px solid #3f3f46; border-radius: 12px;',
    '  box-shadow: 0 12px 32px rgba(0,0,0,.4);',
    '}',
    '.layer { position: absolute; left: 0; top: 0; transform-origin: 0 0; pointer-events: none; }',
    '.bar, .note, .peek, .tip, .toast, .nudge { position: absolute; }',
    // A screen narrower than a panel (a large browser zoom) squeezes it rather
    // than cutting it off; the toolbar wraps onto more rows (.bar below). The
    // hover panel is not on the layer: it belongs to the page (see frameOf).
    '.note, .nudge { max-width: calc(100% - 20px); }',
    'button { all: unset; display: flex; align-items: center; justify-content: center; cursor: pointer; }',
    'button:focus-visible { outline: 2px solid #a1a1aa; outline-offset: 1px; }',
    '.bar, .peek { display: flex; align-items: center; user-select: none; }',
    '.bar { flex-wrap: wrap; max-width: calc(100% - 16px); gap: 6px; padding: 6px; touch-action: none; }',
    '.grip { display: flex; padding: 0 2px; cursor: grab; color: #71717a; }',
    '.grip:active { cursor: grabbing; }',
    '.sep { width: 1px; height: 22px; background: #3f3f46; margin: 0 2px; }',
    '.sw { width: 24px; height: 24px; border-radius: 7px; border: 2px solid transparent; position: relative; }',
    '.sw i { display: block; width: 16px; height: 16px; border-radius: 5px; box-shadow: inset 0 0 0 1px rgba(0,0,0,.18); }',
    '.sw:hover { border-color: #52525b; }',
    '.sw[aria-pressed="true"] { border-color: #fafafa; }',
    '.tool, .pick { width: 26px; height: 26px; border-radius: 8px; color: #d4d4d8; }',
    '.tool:hover, .pick:hover { background: #27272a; color: #fafafa; }',
    '.tool[aria-pressed="true"] { background: #fafafa; color: #18181b; }',
    '.tool:disabled { opacity: .35; cursor: default; background: none; color: #d4d4d8; }',
    '.tool.danger:not(:disabled):hover { background: #3f1d1d; color: #fca5a5; }',
    '.pick { position: relative; display: flex; align-items: center; justify-content: center; cursor: pointer; }',
    '.pick input { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; cursor: pointer; }',
    '.count { min-width: 18px; text-align: center; color: #a1a1aa; font-variant-numeric: tabular-nums; }',
    '.count b { color: #fafafa; font-weight: 600; }',
    '.warn { color: #fbbf24; }',
    '.note { padding: 10px; display: flex; flex-direction: column; gap: 8px; }',
    // The note editor's edges and corners, for resizing it (see startResize).
    '.edge { position: absolute; }',
    '.edge[data-edge="n"], .edge[data-edge="s"] { left: 10px; right: 10px; height: 8px; cursor: ns-resize; }',
    '.edge[data-edge="e"], .edge[data-edge="w"] { top: 10px; bottom: 10px; width: 8px; cursor: ew-resize; }',
    '.edge[data-edge="ne"], .edge[data-edge="sw"] { width: 14px; height: 14px; cursor: nesw-resize; }',
    '.edge[data-edge="nw"], .edge[data-edge="se"] { width: 14px; height: 14px; cursor: nwse-resize; }',
    '.edge[data-edge^="n"] { top: -4px; }',
    '.edge[data-edge^="s"] { bottom: -4px; }',
    '.edge[data-edge$="e"] { right: -4px; }',
    '.edge[data-edge$="w"] { left: -4px; }',
    '.note-head { position: relative; display: flex; align-items: center; gap: 6px; margin: -3px -3px 0 0; }',
    '.note-head .tool { width: 24px; height: 24px; border-radius: 7px; }',
    '.note-dot { flex: none; width: 10px; height: 10px; border-radius: 4px; margin-right: 2px; }',
    '.note-label { flex: 1; color: #a1a1aa; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; }',
    '.saved { font-size: 11px; color: #4ade80; opacity: 0; transition: opacity .2s; }',
    '.saved.on { opacity: 1; }',
    // all: unset also resets box-sizing (it is not inherited), so it is set
    // again: without it, width: 100% plus padding sticks out of the frame.
    '.note textarea {',
    '  all: unset; box-sizing: border-box; display: block; width: 100%;',
    '  padding: 8px; color: #fafafa; font: 400 13px/1.45 ui-sans-serif, system-ui, sans-serif;',
    '  white-space: pre-wrap; overflow-wrap: anywhere; overflow-x: hidden; overflow-y: auto; color-scheme: dark;',
    '}',
    '.note textarea, .tags { background: #09090b; border: 1px solid #3f3f46; border-radius: 8px; }',
    '.note textarea:focus, .tags:focus-within { border-color: #a1a1aa; }',
    '.tags { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 4px; }',
    '.chip {',
    '  display: inline-flex; align-items: center; gap: 2px; max-width: 100%; padding: 2px 2px 2px 7px;',
    '  border-radius: 6px; background: #27272a; color: #e4e4e7; font-size: 12px;',
    '}',
    '.chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.chip button { flex: none; width: 16px; height: 16px; border-radius: 4px; color: #a1a1aa; }',
    '.chip button:hover { background: #3f3f46; color: #fafafa; }',
    '.chip svg { width: 10px; height: 10px; }',
    '.tag-input { all: unset; flex: 1; min-width: 90px; padding: 3px 4px; color: #fafafa; font-size: 12px; }',
    '.tag-input::placeholder { color: #71717a; }',
    '.suggest {',
    '  position: absolute; left: -1px; right: -1px; top: calc(100% + 4px); z-index: 1; margin: 0; padding: 4px;',
    '  list-style: none; max-height: 172px; overflow-y: auto; border-radius: 8px;',
    '}',
    '.suggest li {',
    '  display: flex; justify-content: space-between; gap: 8px; padding: 5px 7px; border-radius: 5px;',
    '  font-size: 12px; cursor: pointer;',
    '}',
    '.suggest li:hover, .suggest li[aria-selected="true"] { background: #27272a; }',
    '.suggest small { color: #71717a; font-variant-numeric: tabular-nums; }',
    '.peek { gap: 4px; padding: 4px; border-radius: 10px; box-shadow: 0 6px 18px rgba(0,0,0,.35); }',
    '.tip {',
    '  max-width: min(280px, calc(100% - 20px)); padding: 7px 9px; border-radius: 8px; font-size: 12px;',
    '  white-space: pre-wrap; overflow-wrap: break-word; pointer-events: none;',
    '}',
    '.toast { padding: 7px 11px; border-radius: 9px; font-size: 12px; color: #d4d4d8; }',
    '.nudge {',
    '  width: 300px; padding: 10px 12px; display: flex; flex-direction: column; gap: 10px;',
    '  font-size: 12px; line-height: 1.45; color: #d4d4d8;',
    '}',
    '.nudge b { color: #fafafa; font-weight: 600; }',
    '.foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }',
    '.foot button { white-space: nowrap; }',
    '.link { font-size: 12px; color: #a1a1aa; }',
    '.link:hover { color: #fafafa; text-decoration: underline; }',
    '.btn { padding: 6px 12px; border-radius: 7px; background: #27272a; color: #fafafa; font-size: 12px; font-weight: 600; }',
    '.btn:hover { background: #3f3f46; }',
    '.btn.primary { background: #fafafa; color: #18181b; }',
    '.btn.primary:hover { background: #e4e4e7; }',
    '.btn.danger { background: #dc2626; }',
    '.btn.danger:hover { background: #b91c1c; }',
    // The confirmation is a native modal <dialog>: the browser keeps it above
    // everything on the page, makes the rest inert and answers Esc itself.
    '.ask { width: min(320px, calc(100vw - 32px)); padding: 16px; }',
    '.ask::backdrop { background: rgba(9,9,11,.45); }',
    '.ask h2 { margin: 0 0 6px; font-size: 14px; font-weight: 600; color: #fafafa; }',
    '.ask p { margin: 0; font-size: 12px; line-height: 1.45; color: #a1a1aa; }',
    '.ask .foot { justify-content: flex-end; margin-top: 16px; }',
    '[hidden] { display: none !important; }'
  ].join('\n');

  var ICON = {
    grip: '<svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor"><circle cx="3" cy="4" r="1.3"/><circle cx="7" cy="4" r="1.3"/><circle cx="3" cy="8" r="1.3"/><circle cx="7" cy="8" r="1.3"/><circle cx="3" cy="12" r="1.3"/><circle cx="7" cy="12" r="1.3"/></svg>',
    pencil: '<svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 16l.9-3.2 7.9-7.9 2.3 2.3-7.9 7.9z"/><path d="M12.2 4.6l1.6-1.6 2.3 2.3-1.6 1.6"/></svg>',
    eraser: '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8.6 16.6h7.2"/><path d="M3.9 12.2l5.6-5.6a1.5 1.5 0 012.1 0l3.1 3.1a1.5 1.5 0 010 2.1l-4.4 4.4H6.9l-3-3a1.5 1.5 0 010-2.1z"/><path d="M7.3 8.8l5.2 5.2"/></svg>',
    pause: '<svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor"><path d="M5.5 2.8l10.2 6.4-4.6 1.1 2.1 4.6-2 .9-2.1-4.6-3.6 3z"/></svg>',
    gear: '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 6.5h14M3 13.5h14"/><circle cx="7.5" cy="6.5" r="2.2" fill="#18181b"/><circle cx="12.5" cy="13.5" r="2.2" fill="#18181b"/></svg>',
    close: '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/></svg>',
    trash: '<svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5.5h13"/><path d="M8 5.5V4a1 1 0 011-1h2a1 1 0 011 1v1.5"/><path d="M5.2 5.5l.7 10.1a1.5 1.5 0 001.5 1.4h5.2a1.5 1.5 0 001.5-1.4l.7-10.1"/><path d="M8.5 9v4.5M11.5 9v4.5"/></svg>'
  };

  // The five colours as buttons: the toolbar's choose the highlighter, the
  // hover panel's recolour one highlight.
  function swatchHtml(act, title) {
    var out = '';
    for (var i = 0; i < A.COLOR_COUNT; i++) {
      out += '<button class="sw" type="button" data-act="' + act + '" data-slot="' + i + '" ' +
        'aria-pressed="false" title="' + title + (i + 1) + '"><i></i></button>';
    }
    return out;
  }

  function stopEvent(e) { e.stopPropagation(); }

  function cancelEvent(e) { e.preventDefault(); }

  function ensureUi() {
    if (ui) { return ui; }
    var stale = document.getElementById(HOST_ID);   // left by a copy whose extension was reloaded
    if (stale) { stale.remove(); }
    var host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all: initial !important; position: fixed !important; inset: 0 !important;' +
      'z-index: 2147483647 !important; pointer-events: none !important; display: block !important;';
    var root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = '<style>' + UI_CSS + '</style><div class="layer">' +
      '<div class="panel bar" hidden>' +
      '<span class="grip" title="Drag">' + ICON.grip + '</span>' +
      swatchHtml('pen', 'Highlighter ') +
      '<label class="pick" title="Adjust this colour"><input type="color">' + ICON.pencil + '</label>' +
      '<span class="sep"></span>' +
      '<button class="tool" type="button" data-act="mode" data-mode="erase" aria-pressed="false" title="Eraser: click a highlight to remove it">' + ICON.eraser + '</button>' +
      '<button class="tool" type="button" data-act="mode" data-mode="pause" aria-pressed="false" title="Pause: click and select the page normally">' + ICON.pause + '</button>' +
      '<span class="sep"></span>' +
      '<span class="count"></span>' +
      '<button class="tool" type="button" data-act="settings" title="Settings and export">' + ICON.gear + '</button>' +
      '<button class="tool" type="button" data-act="close" title="Hide the toolbar (Esc)">' + ICON.close + '</button>' +
      '</div>' +
      '<div class="panel toast" hidden></div>' +
      '<div class="panel nudge" hidden><div><b>Your highlights came back because you clicked the button.</b> ' +
      'They can come back by themselves as the page loads.</div>' +
      '<div class="foot"><button class="link" type="button" data-act="hint-quiet">Don\'t show again</button>' +
      '<button class="btn primary" type="button" data-act="hint-on" title="Opens the automatic-restore setting">Turn on</button></div></div>' +
      '<div class="panel note" hidden>' + ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map(function (edge) {
        return '<span class="edge" data-edge="' + edge + '"></span>';
      }).join('') +
      '<div class="note-head"><span class="note-dot"></span><span class="note-label">Note</span>' +
      '<span class="saved">Saved</span>' +
      '<button class="tool danger" type="button" data-act="note-delete" title="Delete the note (the highlight and its tags stay)" aria-label="Delete the note">' + ICON.trash + '</button>' +
      '<button class="tool" type="button" data-act="note-close" title="Close (Esc)" aria-label="Close">' + ICON.close + '</button></div>' +
      '<textarea placeholder="Write a note. It saves as you type; leave it empty and the highlight stays plain."></textarea>' +
      '<div class="tags"><input class="tag-input" type="text" maxlength="60" placeholder="Add a tag" ' +
      'aria-label="Add a tag: comma or Enter adds it" role="combobox" aria-autocomplete="list" aria-expanded="false" ' +
      'aria-controls="sch-suggest" autocomplete="off" spellcheck="false">' +
      '<ul class="panel suggest" id="sch-suggest" role="listbox" aria-label="Tags in use" hidden></ul></div>' +
      '</div>' +
      '<div class="panel tip" hidden></div></div>' +
      '<div class="panel peek" hidden>' + swatchHtml('recolor', 'Recolour with highlighter ') +
      '<span class="sep"></span><button class="tool danger" type="button" data-act="hl-delete" ' +
      'title="Delete this highlight" aria-label="Delete this highlight">' + ICON.trash + '</button></div>' +
      '<dialog class="panel ask" aria-labelledby="sch-ask-title" aria-describedby="sch-ask-text">' +
      '<h2 id="sch-ask-title"></h2><p id="sch-ask-text"></p>' +
      '<div class="foot"><button class="btn" type="button" data-act="ask-no">Cancel</button>' +
      '<button class="btn danger" type="button" data-act="ask-yes"></button></div></dialog>';
    (document.documentElement || document.body).appendChild(host);

    function find(sel) { return root.querySelector(sel); }
    ui = {
      host: host,
      root: root,
      layer: find('.layer'),
      bar: find('.bar'),
      pick: find('.pick input'),
      count: find('.count'),
      note: find('.note'),
      noteDot: find('.note-dot'),
      noteDelete: find('[data-act="note-delete"]'),
      text: find('.note textarea'),
      saved: find('.saved'),
      tags: find('.tags'),
      tagInput: find('.tag-input'),
      suggest: find('.suggest'),
      peek: find('.peek'),
      tip: find('.tip'),
      toast: find('.toast'),
      nudge: find('.nudge'),
      ask: find('.ask'),
      askTitle: find('#sch-ask-title'),
      askText: find('#sch-ask-text'),
      askNo: find('[data-act="ask-no"]'),
      askYes: find('[data-act="ask-yes"]')
    };

    root.addEventListener('click', onUiClick);
    root.addEventListener('pointerdown', onPress);
    root.addEventListener('keydown', onUiKey);
    root.addEventListener('keyup', stopEvent);
    root.addEventListener('keypress', stopEvent);
    ui.pick.addEventListener('input', function () { pickColor(ui.pick.value); });
    ui.text.addEventListener('input', onNoteInput);
    ui.text.addEventListener('blur', flushNote);
    ui.tagInput.addEventListener('input', onTagInput);
    ui.tagInput.addEventListener('keydown', onTagKey);
    ui.tagInput.addEventListener('focus', onTagFocus);
    ui.tagInput.addEventListener('blur', hideSuggestions);
    ui.suggest.addEventListener('mousedown', cancelEvent);   // keeps the focus in the tag box
    ui.suggest.addEventListener('click', onSuggestionClick);
    ui.peek.addEventListener('mouseenter', keepPeek);
    ui.peek.addEventListener('mouseleave', schedulePeekHide);
    // Esc: fired synchronously, unlike 'close', which is queued and could land
    // after the next question has been asked.
    ui.ask.addEventListener('cancel', function () { asking = null; });
    find('.grip').addEventListener('pointerdown', startDrag);
    ui.note.addEventListener('pointerdown', startResize);
    // Resizing and browser zoom fire the window's resize; a pinch zoom and its
    // panning only the visual viewport's events.
    window.addEventListener('resize', followView, true);
    window.visualViewport.addEventListener('resize', followView);
    window.visualViewport.addEventListener('scroll', followView);

    followView();
    paintColors();
    updateBar();
    return ui;
  }

  function clamp(value, low, high) {
    return Math.max(low, Math.min(value, high));
  }

  // What is on screen. A pinch zoom magnifies the page under fixed elements and
  // pans across it, which would leave our UI behind, off screen, and magnified;
  // so the layer is laid over the visible area and scaled back to screen size.
  // Its units are then screen-sized pixels from the visible top-left: `w` by
  // `h`. Browser zoom changes the viewport itself, so it needs no scaling.
  function view() {
    var vv = window.visualViewport;
    return { x: vv.offsetLeft, y: vv.offsetTop, s: vv.scale, w: vv.width * vv.scale, h: vv.height * vv.scale };
  }

  // A rectangle on the page (getBoundingClientRect) in the layer's units.
  function toView(r, v) {
    return {
      left: (r.left - v.x) * v.s, right: (r.right - v.x) * v.s,
      top: (r.top - v.y) * v.s, bottom: (r.bottom - v.y) * v.s
    };
  }

  function followView() {
    if (!ui) { return; }
    var v = view();
    var st = ui.layer.style;
    st.left = v.x + 'px';
    st.top = v.y + 'px';
    st.width = v.w + 'px';
    st.height = v.h + 'px';
    st.transform = v.s === 1 ? '' : 'scale(' + 1 / v.s + ')';
    hideTip();                        // they point at the page, which moved
    hidePeek();
    if (!ui.bar.hidden) {
      placeBar();
      [ui.toast, ui.nudge].forEach(function (panel) {
        if (!panel.hidden) { place(panel, ui.bar.getBoundingClientRect()); }
      });
    }
  }

  // What a panel is placed in, within what is on screen: the layer, or for the
  // hover panel, which sits outside it, the page itself, so it is magnified with
  // the text it belongs to. `ox`, `oy`: where the frame's origin is in the
  // panel's parent.
  function frameOf(panel) {
    var v = view();
    if (panel.parentNode === ui.layer) {
      v.ox = 0;
      v.oy = 0;
      return v;
    }
    return { x: v.x, y: v.y, s: 1, w: v.w / v.s, h: v.h / v.s, ox: v.x, oy: v.y };
  }

  // Show a floating panel beside a box (a rectangle on the page) and on
  // screen: below the box, or above it with `above`, switching sides when the
  // panel does not fit; lined up with the box's left edge, or its right with
  // `end`.
  function place(panel, box, opts) {
    var o = opts || {};
    var gap = o.gap || 8;
    var edge = 10;
    var v = frameOf(panel);
    var b = toView(box, v);
    panel.hidden = false;
    var width = panel.offsetWidth;
    var height = panel.offsetHeight;
    var below = b.bottom + gap;
    var above = b.top - height - gap;
    var fitsBelow = below + height <= v.h - edge;
    var fitsAbove = above >= edge;
    var top = o.above ? (fitsAbove ? above : below) : (fitsBelow ? below : above);
    var left = o.end ? b.right - width : b.left;
    panel.style.left = v.ox + clamp(left, edge, v.w - width - edge) + 'px';
    panel.style.top = v.oy + Math.max(edge, top) + 'px';
  }

  function outside(el, e) {
    var box = el.getBoundingClientRect();
    return e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom;
  }

  function slotOf(btn) {
    return Number(btn.getAttribute('data-slot'));
  }

  function swatchColor(slot) {
    return A.hexToRgba(state.colors[slot] || state.colors[0], 0.95);
  }

  function pressSwatch(panel, slot) {
    var sw = panel.querySelectorAll('.sw');
    for (var i = 0; i < sw.length; i++) { sw[i].setAttribute('aria-pressed', String(slotOf(sw[i]) === slot)); }
  }

  // Everything in the UI that shows a highlighter's colour: the toolbar's
  // swatches (the highlighter in use pressed), the hover panel's (that
  // highlight's own pressed) and the note editor's dot.
  function paintColors() {
    if (!ui) { return; }
    var sw = ui.root.querySelectorAll('.sw');
    for (var i = 0; i < sw.length; i++) { sw[i].querySelector('i').style.background = swatchColor(slotOf(sw[i])); }
    var peeked = itemById(peekId);
    var noted = itemById(state.noteId);
    pressSwatch(ui.bar, state.mode === 'hl' ? state.slot : -1);
    pressSwatch(ui.peek, peeked ? peeked.color : -1);
    if (noted) { ui.noteDot.style.background = swatchColor(noted.color); }
    var tools = ui.root.querySelectorAll('.tool[data-mode]');
    for (var t = 0; t < tools.length; t++) {
      tools[t].setAttribute('aria-pressed', String(tools[t].getAttribute('data-mode') === state.mode));
    }
    ui.pick.value = state.colors[state.slot];
  }

  function updateBar() {
    if (!ui) { return; }
    var n = state.items.length;
    var html = '<b>' + n + '</b>';
    if (state.unplaced) {
      html += ' <span class="warn" title="' + state.unplaced +
        ' highlight(s) could not be placed: that text is no longer on the page">!</span>';
    }
    ui.count.innerHTML = html;
    ui.count.title = n + (n === 1 ? ' highlight' : ' highlights') + ' on this page';
  }

  // The toolbar always stays fully on screen. It is measured at the left edge,
  // where nothing squeezes it.
  function moveBar(left, top) {
    var bar = ui.bar;
    var v = view();
    bar.style.left = '0px';
    bar.style.left = clamp(left, 8, v.w - bar.offsetWidth - 8) + 'px';
    bar.style.top = clamp(top, 8, v.h - bar.offsetHeight - 8) + 'px';
  }

  // Where the toolbar was put (or the top right), fitted to the screen: a zoom
  // that pushed it aside gives it back when it ends.
  function placeBar() {
    var pos = state.bar;
    if (!pos) {
      ui.bar.style.left = '0px';
      pos = { left: view().w - ui.bar.offsetWidth - 20, top: 20 };
    }
    moveBar(pos.left, pos.top);
  }

  function startDrag(e) {
    if (e.button !== 0) { return; }
    var startX = e.clientX;
    var startY = e.clientY;
    var scale = view().s;             // the pointer moves in page pixels
    var left = parseFloat(ui.bar.style.left) || 0;
    var top = parseFloat(ui.bar.style.top) || 0;
    e.preventDefault();
    function move(ev) {
      moveBar(left + (ev.clientX - startX) * scale, top + (ev.clientY - startY) * scale);
    }
    function up() {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      state.bar = { left: parseFloat(ui.bar.style.left), top: parseFloat(ui.bar.style.top) };
      A.patchSettings({ bar: state.bar });
    }
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
  }

  function toast(message) {
    if (!ui || !message) { return; }
    ui.toast.textContent = message;
    place(ui.toast, ui.bar.getBoundingClientRect());
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { ui.toast.hidden = true; }, 4000);
  }

  // Highlights restored by a click, on a site auto-restore does not cover:
  // say once that they can come back by themselves, and where to turn that on.
  function maybeHint() {
    if (state.hinted || state.quiet || !state.open || !state.ready || !state.loaded) { return; }
    state.hinted = true;
    var asked;
    try {
      asked = chrome.runtime.sendMessage({ type: 'sch-auto-state' });
    } catch (err) {
      return;
    }
    Promise.resolve(asked).then(function (res) {
      if (res && res.on === false && state.open) { showHint(); }
    }, function () {});
  }

  function showHint() {
    ui.toast.hidden = true;            // the bar's "!" still reports unplaced ones
    place(ui.nudge, ui.bar.getBoundingClientRect());
  }

  function hideHint() {
    if (ui) { ui.nudge.hidden = true; }
  }

  function setMode(mode, slot) {
    state.mode = mode;
    if (typeof slot === 'number') {
      state.slot = slot;
      A.patchSettings({ slot: slot });
    }
    paintColors();
  }

  function pickColor(value) {
    if (!A.isHex(value)) { return; }
    state.colors[state.slot] = value.toLowerCase();
    applyColors();
    A.patchSettings({ colors: state.colors });
  }

  var ACTIONS = {
    'close': closeUi,
    'settings': function () { chrome.runtime.sendMessage({ type: 'sch-open-options' }); },
    'hint-on': function () {
      hideHint();
      chrome.runtime.sendMessage({ type: 'sch-open-options', section: 'auto' });
    },
    'hint-quiet': function () {
      hideHint();
      state.quiet = true;
      A.patchSettings({ quiet: true });
    },
    // Picking a highlighter also colours text already selected (in pause or
    // eraser mode, or by keyboard), after the slot is set.
    'pen': function (btn) {
      setMode('hl', slotOf(btn));
      addFromSelection();
    },
    'mode': function (btn) {
      var mode = btn.getAttribute('data-mode');
      setMode(state.mode === mode ? 'hl' : mode);
    },
    'recolor': function (btn) { recolor(peekId, slotOf(btn)); },
    'note-close': closeNote,
    'note-delete': deleteNote,
    'tag-remove': removeTag,
    'hl-delete': function () {
      var id = peekId;
      hidePeek();
      deleteHighlight(id);
    },
    'ask-yes': function () { answer(true); },
    'ask-no': function () { answer(false); }
  };

  function onUiClick(e) {
    if (e.target === ui.ask && outside(ui.ask, e)) {
      answer(false);                   // a click on the dialog's backdrop
      return;
    }
    var btn = e.target.closest ? e.target.closest('button') : null;
    var act = btn && ACTIONS[btn.getAttribute('data-act')];
    if (act) { act(btn); }
  }

  function onUiKey(e) {
    e.stopPropagation();
    // The confirmation is a native dialog: there Esc is its own "Cancel".
    if (e.key !== 'Escape' || ui.ask.open) { return; }
    if (state.noteId) { closeNote(); } else { closeUi(); }
  }

  // ------------------------------------------------------------ confirmation

  function ask(title, text, yes, then) {
    ensureUi();
    if (ui.ask.open) { return; }
    ui.askTitle.textContent = title;
    ui.askText.textContent = text;
    ui.askYes.textContent = yes;
    asking = then;
    ui.ask.showModal();
    ui.askNo.focus();                  // the safe answer has the focus
  }

  function answer(yes) {
    var then = asking;
    asking = null;
    ui.ask.close();
    if (yes && then) { then(); }
  }

  // --------------------------------------------------- notes, tags, deleting

  // Record an edit to a highlight: save it, and show it in the open editor.
  function touch(item) {
    item.updated = Date.now();
    save();
    if (!ui || state.noteId !== item.id) { return; }
    ui.noteDelete.disabled = !A.hasNote(item);
    ui.saved.classList.add('on');
    clearTimeout(savedTimer);
    savedTimer = setTimeout(function () { ui.saved.classList.remove('on'); }, 1200);
  }

  function setNote(item, text) {
    item.note = text;
    withoutObserver(function () { decorate(item); });
    touch(item);
  }

  // The hover panel's colours: the highlight changes colour, the highlighter
  // in use stays as it was.
  function recolor(id, slot) {
    var item = itemById(id);
    if (!item || item.color === slot) { return; }
    item.color = slot;
    withoutObserver(function () { decorate(item); });
    touch(item);
    paintColors();
  }

  // The note's trash: the note goes, the highlight and its tags stay.
  function deleteNote() {
    var item = itemById(state.noteId);
    if (!item || !A.hasNote(item)) { return; }
    var stays = A.tagsOf(item).length ? 'The highlight and its tags stay.' : 'The highlight stays.';
    ask('Delete this note?', stays, 'Delete note', function () {
      setNote(item, '');
      closeNote();
    });
  }

  // The hover panel's trash and the eraser. Asks first only when the
  // highlight carries something you wrote.
  function deleteHighlight(id) {
    var item = itemById(id);
    if (!item) { return; }
    var note = A.hasNote(item);
    var tags = A.tagsOf(item).length > 0;
    if (!note && !tags) {
      removeItem(id);
      return;
    }
    var lost = note && tags ? 'Its note and tags go with it.'
      : note ? 'Its note goes with it.'
      : 'Its tags go with it.';
    ask('Delete this highlight?', lost, 'Delete', function () { removeItem(id); });
  }

  function openNote(id, el) {
    var item = itemById(id);
    if (!item) { return; }
    ensureUi();
    hideTip();
    hidePeek();
    state.noteId = id;
    paintColors();
    ui.text.value = item.note || '';
    ui.noteDelete.disabled = !A.hasNote(item);
    ui.saved.classList.remove('on');
    ui.tagInput.value = '';
    hideSuggestions();
    renderTags(item);
    sizeNote(item);
    place(ui.note, el.getBoundingClientRect());
    ui.text.focus();
  }

  // The size this note was resized to (stored with its highlight), or the
  // usual size. A text box too tall for the screen is cut down to fit, without
  // changing what is stored.
  function sizeNote(item) {
    var s = item.size;
    var size = s && s.width >= NOTE_MIN.width && s.height >= NOTE_MIN.height &&
      s.width <= 4000 && s.height <= 4000 ? s : NOTE_SIZE;
    ui.note.style.width = size.width + 'px';
    ui.text.style.height = size.height + 'px';
    ui.note.hidden = false;
    var room = view().h - 20 - (ui.note.offsetHeight - ui.text.offsetHeight);
    ui.text.style.height = clamp(size.height, NOTE_MIN.height, room) + 'px';
  }

  // Dragging an edge or corner of the note editor resizes it: its width and
  // the height of its text box. Left and top edges move the editor as well.
  // The size is stored with that highlight, for the next time its note opens.
  function startResize(e) {
    var edge = e.target.getAttribute('data-edge');
    if (!edge || e.button !== 0) { return; }
    e.preventDefault();
    var v = view();
    var x0 = e.clientX;
    var y0 = e.clientY;
    var left = ui.note.offsetLeft;
    var top = ui.note.offsetTop;
    var width = ui.note.offsetWidth;
    var height = ui.text.offsetHeight;
    var rest = ui.note.offsetHeight - height;    // header, tags and padding
    var size = { width: width, height: height };
    function move(ev) {
      var dx = (ev.clientX - x0) * v.s;          // the pointer moves in page pixels
      var dy = (ev.clientY - y0) * v.s;
      var x = left;
      var y = top;
      if (/e/.test(edge)) { size.width = clamp(width + dx, NOTE_MIN.width, v.w - 10 - left); }
      if (/w/.test(edge)) {
        size.width = clamp(width - dx, NOTE_MIN.width, left + width - 10);
        x = left + width - size.width;
      }
      if (/s/.test(edge)) { size.height = clamp(height + dy, NOTE_MIN.height, v.h - 10 - top - rest); }
      if (/n/.test(edge)) {
        size.height = clamp(height - dy, NOTE_MIN.height, top + height - 10);
        y = top + height - size.height;
      }
      ui.note.style.width = size.width + 'px';
      ui.note.style.left = x + 'px';
      ui.text.style.height = size.height + 'px';
      ui.note.style.top = y + 'px';
    }
    function up() {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      var item = itemById(state.noteId);
      if (!item) { return; }
      item.size = { width: Math.round(size.width), height: Math.round(size.height) };
      save();
    }
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
  }

  // A press anywhere but in the note editor, or in the question it asked,
  // closes it. Seen from the page a press in our UI hits the host; the shadow
  // root's own listener then sees where it really landed.
  function onPress(e) {
    if (!state.noteId || inUi(e.target)) { return; }
    if (ui.note.contains(e.target) || ui.ask.contains(e.target)) { return; }
    closeNote();
  }

  function closeNote() {
    if (!ui) { return; }
    flushNote();
    hideSuggestions();
    state.noteId = null;
    ui.note.hidden = true;
  }

  function onNoteInput() {
    var item = itemById(state.noteId);
    if (item) { setNote(item, ui.text.value); }
  }

  function flushNote() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      flush();
    }
  }

  // Tags are slugs (SCH.slugTag). The tag box suggests every tag in use
  // anywhere in the extension: other pages are counted from storage when the
  // box gets the focus and this page is counted live, so a tag stops being
  // suggested the moment its last use is removed.

  function countTags(items, into) {
    items.forEach(function (it) {
      A.tagsOf(it).forEach(function (tag) { into[tag] = (into[tag] || 0) + 1; });
    });
    return into;
  }

  function loadTagPool() {
    var key = state.key;
    return A.allPages().then(function (pages) {
      var pool = {};
      pages.forEach(function (entry) {
        if (entry.key !== key) { countTags(entry.rec.items, pool); }
      });
      tagPool = pool;
    });
  }

  // Tags in use that this highlight does not have and that contain what was
  // typed: those starting with it first, then the most used.
  function tagSuggestions(item, typed) {
    var uses = countTags(state.items, Object.assign({}, tagPool));
    var have = A.tagsOf(item);
    function starts(tag) { return tag.indexOf(typed) === 0 ? 1 : 0; }
    return Object.keys(uses)
      .filter(function (tag) { return have.indexOf(tag) === -1 && tag.indexOf(typed) !== -1; })
      .sort(function (a, b) { return starts(b) - starts(a) || uses[b] - uses[a] || (a < b ? -1 : 1); })
      .slice(0, MAX_SUGGESTIONS)
      .map(function (tag) { return { tag: tag, uses: uses[tag] }; });
  }

  function renderTags(item) {
    var old = ui.tags.querySelectorAll('.chip');
    for (var i = 0; i < old.length; i++) { old[i].remove(); }
    A.tagsOf(item).forEach(function (tag) {
      var remove = A.el('button');
      remove.type = 'button';
      remove.innerHTML = ICON.close;
      remove.title = 'Remove this tag';
      remove.setAttribute('aria-label', 'Remove tag ' + tag);
      remove.setAttribute('data-act', 'tag-remove');
      remove.setAttribute('data-tag', tag);
      var chip = A.el('span', 'chip');
      chip.append(A.el('span', null, tag), remove);
      ui.tags.insertBefore(chip, ui.tagInput);
    });
  }

  function addTag(text) {
    var item = itemById(state.noteId);
    var tag = A.slugTag(text);
    if (!item || !tag) { return; }
    var tags = A.tagsOf(item);
    if (tags.indexOf(tag) !== -1) { return; }
    item.tags = tags.concat(tag);
    touch(item);
    renderTags(item);
  }

  function removeTag(btn) {
    var item = itemById(state.noteId);
    if (!item) { return; }
    var tag = btn.getAttribute('data-tag');
    item.tags = A.tagsOf(item).filter(function (t) { return t !== tag; });
    touch(item);
    renderTags(item);
    ui.tagInput.focus();
    showSuggestions();
  }

  // While typing, the box shows the slug being formed: a space or underscore
  // turns into the hyphen it will become and what a slug cannot hold is
  // dropped. A comma, typed or pasted, adds the tag before it.
  function typingSlug(text) {
    var slug = A.slugTag(text);
    return slug && /[\s_-]$/.test(text) ? slug + '-' : slug;
  }

  function onTagInput() {
    var input = ui.tagInput;
    var parts = input.value.split(',');
    var rest = parts.pop();
    parts.forEach(function (part) { addTag(part); });
    var slug = typingSlug(rest);
    if (parts.length) {
      input.value = slug;
    } else if (slug !== input.value) {
      var caret = Math.min(slug.length, typingSlug(input.value.slice(0, input.selectionStart)).length);
      input.value = slug;
      input.setSelectionRange(caret, caret);
    }
    showSuggestions();
  }

  function commitTag(text) {
    addTag(text);
    ui.tagInput.value = '';
    showSuggestions();
  }

  function onTagKey(e) {
    if (e.isComposing) { return; }
    var count = ui.suggest.hidden ? 0 : ui.suggest.children.length;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && count) {
      e.preventDefault();
      // Steps through the suggestions and back to what was typed (-1).
      var states = count + 1;
      var step = e.key === 'ArrowDown' ? 1 : -1;
      suggestion = (suggestion + 1 + step + states) % states - 1;
      markSuggestion();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      commitTag(suggestion >= 0 ? ui.suggest.children[suggestion].getAttribute('data-tag') : ui.tagInput.value);
    } else if (e.key === 'Escape' && count) {
      e.stopPropagation();             // closes the list, not the editor
      hideSuggestions();
    }
  }

  function onTagFocus() {
    showSuggestions();
    loadTagPool().then(function () {
      if (ui.root.activeElement === ui.tagInput) { showSuggestions(); }
    });
  }

  function onSuggestionClick(e) {
    var option = e.target.closest('li');
    if (option) { commitTag(option.getAttribute('data-tag')); }
  }

  function showSuggestions() {
    var item = itemById(state.noteId);
    var list = item ? tagSuggestions(item, A.slugTag(ui.tagInput.value)) : [];
    ui.suggest.textContent = '';
    list.forEach(function (s, i) {
      var option = A.el('li');
      option.id = 'sch-tag-' + i;
      option.setAttribute('role', 'option');
      option.setAttribute('data-tag', s.tag);
      option.title = s.uses + (s.uses === 1 ? ' highlight uses this tag' : ' highlights use this tag');
      option.append(A.el('span', null, s.tag), A.el('small', null, String(s.uses)));
      ui.suggest.appendChild(option);
    });
    ui.suggest.hidden = !list.length;
    ui.tagInput.setAttribute('aria-expanded', String(list.length > 0));
    suggestion = -1;
    markSuggestion();
  }

  function hideSuggestions() {
    ui.suggest.hidden = true;
    ui.tagInput.setAttribute('aria-expanded', 'false');
    suggestion = -1;
    markSuggestion();
  }

  function markSuggestion() {
    var options = ui.suggest.children;
    for (var i = 0; i < options.length; i++) {
      options[i].setAttribute('aria-selected', String(i === suggestion));
    }
    if (suggestion >= 0) {
      ui.tagInput.setAttribute('aria-activedescendant', options[suggestion].id);
    } else {
      ui.tagInput.removeAttribute('aria-activedescendant');
    }
  }

  // -------------------------------------------------------------- hover panel
  //
  // Resting the pointer on a highlight shows a small panel with the five
  // colours, to recolour it, and a trash button. It waits a moment before showing, so sweeping the pointer
  // across the page does not flash it, and lingers a moment after the pointer
  // leaves, so the pointer can reach it.

  // The line of a (possibly wrapped) highlight that the pointer is on.
  function lineBox(el, x, y) {
    var rects = el.getClientRects();
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) { return r; }
    }
    return el.getBoundingClientRect();
  }

  function schedulePeek(mark, e) {
    if (e.buttons || (state.open && state.mode === 'erase')) { return; }
    clearTimeout(peekTimer);
    var id = mark.getAttribute('data-sch-id');
    if (ui && !ui.peek.hidden && peekId === id) { return; }
    var x = e.clientX;
    var y = e.clientY;
    peekTimer = setTimeout(function () { showPeek(mark, x, y); }, PEEK_DELAY);
  }

  function showPeek(mark, x, y) {
    var item = itemById(mark.getAttribute('data-sch-id'));
    if (!item || !mark.isConnected) { return; }
    ensureUi();
    peekId = item.id;
    paintColors();
    place(ui.peek, lineBox(mark, x, y), { above: true, end: true, gap: 4 });
  }

  function keepPeek() {
    clearTimeout(peekTimer);
  }

  function schedulePeekHide() {
    clearTimeout(peekTimer);
    peekTimer = setTimeout(hidePeek, PEEK_LINGER);
  }

  function hidePeek() {
    clearTimeout(peekTimer);
    peekId = null;
    if (ui) { ui.peek.hidden = true; }
  }

  // ---------------------------------------------------------------- the rest

  function showTip(note, el) {
    ensureUi();
    ui.tip.textContent = note;
    place(ui.tip, el.getBoundingClientRect());
  }

  function hideTip() {
    if (ui) { ui.tip.hidden = true; }
  }

  function openUi() {
    ensureUi();
    state.open = true;
    state.mode = 'hl';
    ui.bar.hidden = false;
    placeBar();
    paintColors();
    updateBar();
    greet();
  }

  // Messages for a freshly opened toolbar. They depend on the saved highlights,
  // which a click-injected script is still loading when the toolbar first
  // opens, so this runs again once loading is done (see init).
  function greet() {
    if (!state.open || !state.ready) { return; }
    if (!state.key) {
      toast('Highlights cannot be saved on this kind of page.');
    } else if (state.unplaced) {
      toast(state.unplaced + ' saved highlight(s) could not be placed: that text is gone from the page.');
    }
    maybeHint();
  }

  function closeUi() {
    state.open = false;
    hideTip();
    closeNote();
    if (ui) {
      ui.bar.hidden = true;
      ui.toast.hidden = true;
      ui.nudge.hidden = true;
    }
  }

  // The toolbar button. Opening with text selected on the page also highlights
  // that text with the last highlighter used. The selection is caught now: a
  // script the click has just injected is still loading that colour and the
  // saved highlights, so the highlight itself waits for them (see init).
  function toggleUi() {
    if (state.open) {
      closeUi();
      return;
    }
    var span = selectedSpan();
    openUi();
    if (!span) { return; }
    if (state.ready) {
      addSpan(span, span.index);
    } else {
      span.index = null;
      pendingSpan = span;
    }
  }

  // ---------------------------------------------------------------------- init

  // Changes made elsewhere (the settings page, another tab on the same page)
  // land here, so colours repaint and deletions disappear without a reload.
  function syncFromStorage(rec) {
    var next = A.itemsOf(rec);
    var keep = Object.create(null);
    next.forEach(function (it) { keep[it.id] = it; });
    withoutObserver(function () {
      state.items.forEach(function (it) {
        if (!keep[it.id]) { unrender(it.id); }
      });
    });
    state.items = next;
    if (state.noteId) {
      if (keep[state.noteId]) { renderTags(keep[state.noteId]); } else { closeNote(); }
    }
    if (peekId && !keep[peekId]) { hidePeek(); }
    withoutObserver(function () {
      state.items.forEach(function (it) {
        if (marksOf(it.id).length) { decorate(it); }
      });
    });
    state.passes = 0;
    placeAll();
    updateBar();
    paintColors();
  }

  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local') { return; }
    if (changes[A.SETTINGS_KEY] && changes[A.SETTINGS_KEY].newValue) {
      var settings = A.settingsFrom(changes[A.SETTINGS_KEY].newValue);
      state.colors = settings.colors;
      // A highlighter picked in another tab is "the last one used" here too.
      state.slot = settings.slot;
      applyColors();
    }
    if (state.key && changes[state.key] && performance.now() - state.wrote > 1500) {
      syncFromStorage(changes[state.key].newValue);
    }
    if (state.ready && state.key && Object.keys(changes).some(function (k) {
      return k.indexOf(A.SET_PREFIX) === 0 || k === A.IPAGE_PREFIX + state.key.slice(A.PAGE_PREFIX.length);
    })) {
      refreshImported();
    }
  });

  chrome.runtime.onMessage.addListener(function (msg, sender, respond) {
    if (!msg || msg.type !== 'sch-toggle') { return; }
    toggleUi();
    respond({ ok: true });
  });

  document.addEventListener('pointerdown', live(onPress), true);
  document.addEventListener('mouseup', live(onMouseUp), true);
  document.addEventListener('click', live(onClick), true);
  document.addEventListener('mouseover', live(onOver), true);
  document.addEventListener('mouseout', live(onOut), true);
  document.addEventListener('keydown', live(onKeyDown), true);
  window.addEventListener('scroll', live(onScroll), true);
  window.addEventListener('pagehide', live(flushNote), true);

  A.getSettings().then(function (settings) {
    state.colors = settings.colors;
    state.slot = settings.slot;
    state.bar = settings.bar;
    state.quiet = settings.quiet;
    applyColors();
    return loadPage();
  }).then(function () {
    state.ready = true;
    watch();
    if (pendingSpan) {
      var span = pendingSpan;
      pendingSpan = null;
      addSpan(span);
    }
    if (state.open) {
      paintColors();
      updateBar();
      greet();
    }
  });
}());
