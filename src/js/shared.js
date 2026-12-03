// shared.js -- constants, tags, storage and DOM helpers.
//
// Loaded as a plain script by both the content script and the options page, so
// everything hangs off window.SCH and a second injection is a no-op.
//
// Everything is kept in chrome.storage.local: nothing is ever written to
// chrome.storage.sync, so your highlights and notes stay on this machine and
// never pass through a Google account.

(function () {
  'use strict';

  if (window.SCH) { return; }

  // The five highlighter slots. A highlight stores its slot number, not a
  // colour, so re-adjusting a slot in the settings instantly recolours every
  // highlight that was made with it.
  var DEFAULT_COLORS = ['#ffe44d', '#8ce68c', '#8cd2ff', '#ff9ec7', '#ffb270'];
  var COLOR_COUNT = DEFAULT_COLORS.length;
  var ALPHA = 0.42;              // how strong the wash over the text is
  var PAGE_PREFIX = 'page:';     // one storage entry per page
  var SET_PREFIX = 'set:';       // an installed set: its name, author, switch
  var IPAGE_PREFIX = 'ipage:';   // installed sets' highlights for one page
  var SETTINGS_KEY = 'settings';
  var SCHEMA = 1;

  // Link decorations that identify the click, not the document. Dropping them
  // means a highlight made from a newsletter link is still found when you come
  // back to the page from a search result.
  var JUNK_PARAM = /^(utm_[a-z_]*|fbclid|gclid|dclid|msclkid|yclid|igshid|mc_cid|mc_eid|_hsenc|_hsmi)$/i;

  var TAG_MAX = 40;              // characters in a tag

  function isHex(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
  }

  function color(value, fallback) {
    return isHex(value) ? value.toLowerCase() : fallback;
  }

  function hexToRgba(hex, alpha) {
    var n = parseInt(color(hex, '#ffe44d').slice(1), 16);
    var parts = [(n >> 16) & 255, (n >> 8) & 255, n & 255, alpha];
    return 'rgba(' + parts.join(',') + ')';
  }

  // A tag is a slug: lower case, words joined by single hyphens. Letters and
  // digits of any script are kept, so a tag can be written in any language.
  // Returns '' when nothing usable is left.
  function slugTag(text) {
    return String(text || '').toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/[^\p{L}\p{M}\p{N}-]+/gu, '')
      .replace(/-{2,}/g, '-')
      .replace(/^-+/, '')
      .slice(0, TAG_MAX)
      .replace(/-+$/, '');
  }

  // A highlight's tags, cleaned: stored data is never trusted to be well formed.
  function tagsOf(item) {
    var out = [];
    (item && Array.isArray(item.tags) ? item.tags : []).forEach(function (raw) {
      var tag = slugTag(raw);
      if (tag && out.indexOf(tag) === -1) { out.push(tag); }
    });
    return out;
  }

  // A note counts only if it has something besides whitespace.
  function hasNote(item) {
    return !!(item && typeof item.note === 'string' && item.note.trim());
  }

  // A page record's highlights, minus anything malformed (no id or no text):
  // stored data is never trusted to be well formed.
  function itemsOf(rec) {
    return rec && Array.isArray(rec.items)
      ? rec.items.filter(function (it) { return it && it.id && it.text; })
      : [];
  }

  // A new element, with an optional class and text (always text, never markup).
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) { node.className = cls; }
    if (text !== undefined) { node.textContent = text; }
    return node;
  }

  // Storage key for a page. The fragment is dropped (same document) unless it
  // looks like a client-side route; the query is kept, minus link decorations.
  function pageKey(href) {
    var url;
    try {
      url = new URL(href);
    } catch (err) {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'file:') {
      return null;
    }
    url.username = '';
    url.password = '';
    var drop = [];
    url.searchParams.forEach(function (value, name) {
      if (JUNK_PARAM.test(name)) { drop.push(name); }
    });
    drop.forEach(function (name) { url.searchParams.delete(name); });
    if (url.hash.indexOf('#/') !== 0) { url.hash = ''; }
    return PAGE_PREFIX + url.href;
  }

  function settingsFrom(raw) {
    var stored = raw && typeof raw === 'object' ? raw : {};
    var colors = DEFAULT_COLORS.map(function (fallback, i) {
      return color(Array.isArray(stored.colors) ? stored.colors[i] : null, fallback);
    });
    var slot = stored.slot;
    var bar = stored.bar && typeof stored.bar === 'object' ? stored.bar : null;
    return {
      colors: colors,
      slot: typeof slot === 'number' && slot >= 0 && slot < COLOR_COUNT ? Math.floor(slot) : 0,
      bar: bar && typeof bar.left === 'number' && typeof bar.top === 'number'
        ? { left: bar.left, top: bar.top }
        : null,
      // "Don't show again" on the toolbar's automatic-restore hint.
      quiet: stored.quiet === true,
      // The name last used as the author of a shared set.
      author: typeof stored.author === 'string' ? stored.author.slice(0, 60) : ''
    };
  }

  function getSettings() {
    return chrome.storage.local.get(SETTINGS_KEY).then(function (got) {
      return settingsFrom(got[SETTINGS_KEY]);
    });
  }

  // Read-modify-write, so patches from one page run one at a time: two at
  // once would both read the old settings and the second would undo the first.
  var settingsQueue = Promise.resolve();

  function patchSettings(patch) {
    var run = settingsQueue.then(getSettings).then(function (current) {
      var next = settingsFrom(Object.assign({}, current, patch));
      var write = {};
      write[SETTINGS_KEY] = next;
      return chrome.storage.local.set(write).then(function () { return next; });
    });
    settingsQueue = run.catch(function () {});
    return run;
  }

  // The page address a storage key stands for: the URL as pageKey cleaned it,
  // without credentials, link-tracking parameters or a plain #fragment.
  function keyUrl(key) {
    return key.slice(key.indexOf(':') + 1);
  }

  // A page record is { schema, url, title, updated, items: [highlight, ...] }.
  // Its items come back with anything malformed left out (itemsOf).
  function readPage(key) {
    if (!key) { return Promise.resolve(null); }
    return chrome.storage.local.get(key).then(function (got) {
      var rec = got[key];
      if (!rec || !Array.isArray(rec.items)) { return null; }
      rec.items = itemsOf(rec);
      return rec;
    });
  }

  // The stored url is always the cleaned one from the key, never the raw
  // address, so the export carries no tracking parameters or credentials.
  function writePage(key, rec) {
    if (!key) { return Promise.resolve(); }
    if (!rec.items.length) { return chrome.storage.local.remove(key); }
    var write = {};
    write[key] = {
      schema: SCHEMA,
      url: keyUrl(key),
      title: rec.title,
      updated: Date.now(),
      items: rec.items
    };
    return chrome.storage.local.set(write);
  }

  // Every page record, newest first. Used by the settings page and the export.
  function allPages() {
    return chrome.storage.local.get(null).then(function (all) {
      return Object.keys(all)
        .filter(function (key) {
          return key.indexOf(PAGE_PREFIX) === 0 && all[key] && Array.isArray(all[key].items);
        })
        .map(function (key) {
          var rec = all[key];
          rec.items = itemsOf(rec);
          return { key: key, rec: rec };
        })
        .sort(function (a, b) {
          return (b.rec.updated || 0) - (a.rec.updated || 0);
        });
    });
  }

  window.SCH = {
    DEFAULT_COLORS: DEFAULT_COLORS,
    COLOR_COUNT: COLOR_COUNT,
    ALPHA: ALPHA,
    PAGE_PREFIX: PAGE_PREFIX,
    SET_PREFIX: SET_PREFIX,
    IPAGE_PREFIX: IPAGE_PREFIX,
    SETTINGS_KEY: SETTINGS_KEY,
    SCHEMA: SCHEMA,
    isHex: isHex,
    hexToRgba: hexToRgba,
    slugTag: slugTag,
    tagsOf: tagsOf,
    hasNote: hasNote,
    itemsOf: itemsOf,
    el: el,
    pageKey: pageKey,
    keyUrl: keyUrl,
    settingsFrom: settingsFrom,
    getSettings: getSettings,
    patchSettings: patchSettings,
    readPage: readPage,
    writePage: writePage,
    allPages: allPages
  };
}());
