// sets.js -- shared sets of highlights: reading and checking set files, hub
// lists and backups, installing and removing sets, and writing set files.
//
// Loaded by the settings page only. Every file it reads may come from someone
// else, so nothing is taken as it is: each field is checked and copied into a
// fresh object, text is cleaned, sizes are capped, and anything that does not
// fit is refused as a whole with a plain message.

(function () {
  'use strict';

  var A = window.SCH;

  var SET_FORMAT = 'scholiast/set';
  var HUB_FORMAT = 'scholiast/hub';
  var BACKUP_FORMAT = 'scholiast/backup';

  function hasFormat(raw, format) {
    return isObj(raw) && raw.format === format;
  }

  var LIMIT = {
    bytes: 2 * 1024 * 1024,      // a set file
    backupBytes: 9 * 1024 * 1024,
    pages: 1000,
    perPage: 200,
    total: 5000,
    hubSets: 1000,
    name: 80,
    author: 60,
    description: 500,
    title: 300,
    url: 2048,
    text: 2000,
    note: 5000,
    tags: 20,
    context: 64
  };

  // ------------------------------------------------------------ cleaning text

  // C0 and C1 control characters (but tab and newline), and the bidi controls
  // that can make text read differently from what it holds.
  var CONTROLS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;
  // What the page index drops (see buildIndex in highlighter.js): quotes are
  // matched against that text, so they hold none of these either.
  var INVISIBLE = /[\u{ad}\u200b-\u200f\u2060\ufeff]/gu;

  function isObj(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function str(v) {
    return typeof v === 'string' ? v : '';
  }

  // One line: no line breaks, single spaces.
  function line(v, max) {
    return str(v).replace(/\s+/g, ' ').replace(CONTROLS, '').trim().slice(0, max).trim();
  }

  // A paragraph: line breaks kept (a line break is a control character too).
  function para(v, max) {
    return str(v).replace(/\r\n?/g, '\n').replace(/\t/g, ' ').split('\n').map(function (part) {
      return part.replace(CONTROLS, '');
    }).join('\n').slice(0, max);
  }

  // Quoted page text and its context, as the page index has it.
  function quote(v, max) {
    return str(v).replace(/\s+/g, ' ').replace(CONTROLS, '').replace(INVISIBLE, '').slice(0, max);
  }

  function int(v, low, high, fallback) {
    return typeof v === 'number' && Math.floor(v) === v && v >= low && v <= high ? v : fallback;
  }

  function day(v) {
    var s = str(v);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) ? s : '';
  }

  function dayOf(ms) {
    if (!ms) { return ''; }
    var d = new Date(ms);
    function two(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
  }

  function tags(v) {
    return A.tagsOf({ tags: Array.isArray(v) ? v.slice(0, LIMIT.tags * 2) : [] }).slice(0, LIMIT.tags);
  }

  // A web address others can open: http or https, cleaned like a storage key.
  function webKey(v) {
    var url = str(v);
    if (!url || url.length > LIMIT.url || !/^https?:\/\//i.test(url)) { return null; }
    return A.pageKey(url);
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname;
    } catch (err) {
      return '';
    }
  }

  function bytes(text) {
    return new TextEncoder().encode(text).length;
  }

  function refuse(message) {
    throw new Error(message);
  }

  function parse(text, max) {
    if (typeof text !== 'string') { refuse('This file could not be read.'); }
    if (bytes(text) > max) { refuse('This file is too large.'); }
    try {
      return JSON.parse(text);
    } catch (err) {
      return refuse('This is not a file from Scholiast.');
    }
  }

  // ---------------------------------------------------------------- set files

  // A set file -> { name, author, description, pages: [{ key, url, title,
  // items }] }, where items have the shape of a saved highlight.
  function readSet(text) {
    return normalizeSet(parse(text, LIMIT.bytes));
  }

  function normalizeSet(raw) {
    if (!hasFormat(raw, SET_FORMAT) || raw.version !== 1 || !Array.isArray(raw.pages)) {
      refuse('This is not a set file.');
    }
    if (raw.pages.length > LIMIT.pages) { refuse('This set has too many pages.'); }
    var byKey = Object.create(null);
    var order = [];
    var total = 0;
    raw.pages.forEach(function (page) {
      if (!isObj(page) || !Array.isArray(page.highlights)) { refuse('This set file is damaged.'); }
      var key = webKey(page.url);
      if (!key) { return; }
      if (!byKey[key]) {
        byKey[key] = { key: key, url: A.keyUrl(key), title: line(page.title, LIMIT.title), items: [] };
        order.push(key);
      }
      var items = byKey[key].items;
      page.highlights.forEach(function (h) {
        if (!isObj(h)) { refuse('This set file is damaged.'); }
        var text = quote(h.text, LIMIT.text).trim();
        if (!text) { return; }
        total++;
        items.push({
          id: 'i' + total,
          color: int(h.highlighter, 1, A.COLOR_COUNT, 1) - 1,
          text: text,
          prefix: quote(h.before, LIMIT.context),
          suffix: quote(h.after, LIMIT.context),
          start: int(h.offset, 0, 1e8, 0),
          note: para(h.note, LIMIT.note),
          tags: tags(h.tags),
          date: day(h.date)
        });
      });
      if (items.length > LIMIT.perPage) { refuse('This set has too many highlights on one page.'); }
    });
    if (total > LIMIT.total) { refuse('This set has too many highlights.'); }
    var pages = order.map(function (key) { return byKey[key]; }).filter(function (p) { return p.items.length; });
    if (!pages.length) { refuse('This set has no highlights.'); }
    return {
      name: line(raw.name, LIMIT.name) || 'Untitled',
      author: line(raw.author, LIMIT.author),
      description: para(raw.description, LIMIT.description).trim(),
      pages: pages
    };
  }

  // A set file from highlights (rows from the lists: { key, title, item }).
  // Pages on this computer (file:) are left out: nobody else can open them.
  function writeSet(info, rows) {
    var byKey = Object.create(null);
    var pages = [];
    rows.forEach(function (row) {
      if (!webKey(A.keyUrl(row.key))) { return; }
      if (!byKey[row.key]) {
        byKey[row.key] = { url: A.keyUrl(row.key), title: row.title || '', highlights: [] };
        pages.push(byKey[row.key]);
      }
      var it = row.item;
      byKey[row.key].highlights.push({
        text: it.text,
        note: A.hasNote(it) ? it.note : '',
        tags: A.tagsOf(it),
        highlighter: (it.color || 0) + 1,
        date: it.date || dayOf(it.created),
        before: it.prefix || '',
        after: it.suffix || '',
        offset: it.start || 0
      });
    });
    return {
      format: SET_FORMAT,
      version: 1,
      name: line(info.name, LIMIT.name) || 'My highlights',
      author: line(info.author, LIMIT.author),
      description: para(info.description, LIMIT.description).trim(),
      pages: pages
    };
  }

  function sharable(row) {
    return !!webKey(A.keyUrl(row.key));
  }

  // ---------------------------------------------------------------- hub lists

  var ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

  function normalizeIndex(raw) {
    if (!hasFormat(raw, HUB_FORMAT) || !Array.isArray(raw.sets)) {
      refuse('The hub sent something that is not a hub list.');
    }
    var version = int(raw.version, 1, Number.MAX_SAFE_INTEGER, 0);
    if (!version) { refuse('The hub list is damaged.'); }
    if (raw.sets.length > LIMIT.hubSets) { refuse('The hub list is too long.'); }
    var seen = Object.create(null);
    var sets = raw.sets.map(function (s) {
      if (!isObj(s) || typeof s.id !== 'string' || !ID.test(s.id) || seen[s.id] ||
          typeof s.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(s.sha256)) {
        refuse('The hub list is damaged.');
      }
      seen[s.id] = true;
      return {
        id: s.id,
        name: line(s.name, LIMIT.name) || 'Untitled',
        author: line(s.author, LIMIT.author),
        description: para(s.description, LIMIT.description).trim(),
        highlights: int(s.highlights, 0, LIMIT.total, 0),
        pages: int(s.pages, 0, LIMIT.pages, 0),
        tags: tags(s.tags),
        domains: (Array.isArray(s.domains) ? s.domains : []).slice(0, 20).map(function (d) {
          return line(d, 253).toLowerCase();
        }).filter(function (d) { return /^[a-z0-9.-]+$/.test(d); }),
        sha256: s.sha256,
        bytes: int(s.bytes, 1, LIMIT.bytes, LIMIT.bytes),
        updated: day(s.updated)
      };
    });
    return { version: version, updated: day(raw.updated), sets: sets };
  }

  // ------------------------------------------------------- installed sets

  function metaKey(id) { return A.SET_PREFIX + id; }
  function ipageKey(pageKey) { return A.IPAGE_PREFIX + pageKey.slice(A.PAGE_PREFIX.length); }

  // Install (or update) a checked set under `id`. Its highlights go into one
  // record per page, so a page loads only what is drawn on it.
  function install(id, set, extra) {
    if (!ID.test(id)) { return Promise.reject(new Error('This set has an invalid name.')); }
    return chrome.storage.local.get(metaKey(id)).then(function (got) {
      var old = got[metaKey(id)];
      var oldPages = old && Array.isArray(old.pages) ? old.pages : [];
      var keys = set.pages.map(function (p) { return ipageKey(p.key); });
      var all = oldPages.concat(keys.filter(function (k) { return oldPages.indexOf(k) === -1; }));
      return chrome.storage.local.get(all).then(function (recs) {
        var write = {};
        var drop = [];
        oldPages.forEach(function (k) {
          var rec = recs[k];
          if (rec && isObj(rec.sets)) { delete rec.sets[id]; }
        });
        set.pages.forEach(function (p, i) {
          var rec = isObj(recs[keys[i]]) && isObj(recs[keys[i]].sets) ? recs[keys[i]] : { sets: {} };
          rec.sets[id] = { title: p.title, items: p.items };
          recs[keys[i]] = rec;
        });
        all.forEach(function (k) {
          var rec = recs[k];
          if (rec && isObj(rec.sets) && Object.keys(rec.sets).length) { write[k] = rec; } else { drop.push(k); }
        });
        var count = set.pages.reduce(function (n, p) { return n + p.items.length; }, 0);
        write[metaKey(id)] = {
          id: id,
          name: set.name,
          author: set.author,
          description: set.description,
          sha256: (extra && extra.sha256) || '',
          source: (extra && extra.source) || 'hub',
          installed: Date.now(),
          enabled: old ? old.enabled !== false : !(extra && extra.enabled === false),
          pages: keys,
          count: count
        };
        return chrome.storage.local.remove(drop).then(function () {
          return chrome.storage.local.set(write);
        });
      });
    });
  }

  function remove(id) {
    return chrome.storage.local.get(metaKey(id)).then(function (got) {
      var meta = got[metaKey(id)];
      var keys = meta && Array.isArray(meta.pages) ? meta.pages : [];
      return chrome.storage.local.get(keys).then(function (recs) {
        var write = {};
        var drop = [metaKey(id)];
        keys.forEach(function (k) {
          var rec = recs[k];
          if (!rec || !isObj(rec.sets)) { return; }
          delete rec.sets[id];
          if (Object.keys(rec.sets).length) { write[k] = rec; } else { drop.push(k); }
        });
        return chrome.storage.local.set(write).then(function () {
          return chrome.storage.local.remove(drop);
        });
      });
    });
  }

  function setEnabled(id, on) {
    return chrome.storage.local.get(metaKey(id)).then(function (got) {
      var meta = got[metaKey(id)];
      if (!meta) { return null; }
      meta.enabled = !!on;
      var write = {};
      write[metaKey(id)] = meta;
      return chrome.storage.local.set(write);
    });
  }

  // Everything installed: [{ meta, pages: [{ key, url, title, items }] }].
  function installed() {
    return chrome.storage.local.get(null).then(function (all) {
      var out = [];
      Object.keys(all).forEach(function (k) {
        if (k.indexOf(A.SET_PREFIX) !== 0 || !isObj(all[k])) { return; }
        var meta = all[k];
        var id = k.slice(A.SET_PREFIX.length);
        var pages = (Array.isArray(meta.pages) ? meta.pages : []).map(function (ik) {
          var rec = all[ik];
          var entry = rec && isObj(rec.sets) ? rec.sets[id] : null;
          if (!entry) { return null; }
          var key = A.PAGE_PREFIX + ik.slice(A.IPAGE_PREFIX.length);
          return { key: key, url: A.keyUrl(key), title: str(entry.title), items: A.itemsOf(entry) };
        }).filter(Boolean);
        out.push({ meta: Object.assign({}, meta, { id: id }), pages: pages });
      });
      out.sort(function (a, b) { return (b.meta.installed || 0) - (a.meta.installed || 0); });
      return out;
    });
  }

  // ------------------------------------------------------------------ backup

  function writeBackup(settings, pages, sets) {
    return {
      format: BACKUP_FORMAT,
      version: 1,
      exported: new Date().toISOString(),
      settings: { colors: settings.colors, slot: settings.slot },
      pages: pages.map(function (entry) {
        return {
          url: A.keyUrl(entry.key),
          title: entry.rec.title || '',
          updated: entry.rec.updated || 0,
          items: entry.rec.items
        };
      }),
      sets: sets.map(function (s) {
        var rows = [];
        s.pages.forEach(function (p) {
          p.items.forEach(function (it) { rows.push({ key: p.key, title: p.title, item: it }); });
        });
        return {
          id: s.meta.id,
          sha256: s.meta.sha256 || '',
          enabled: s.meta.enabled !== false,
          set: writeSet(s.meta, rows)
        };
      })
    };
  }

  // One of your own highlights from a backup, checked like anything else.
  function ownItem(raw, fallbackId) {
    if (!isObj(raw)) { return null; }
    var text = quote(raw.text, LIMIT.text).trim();
    if (!text) { return null; }
    var id = typeof raw.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(raw.id) ? raw.id : fallbackId();
    var item = {
      id: id,
      color: int(raw.color, 0, A.COLOR_COUNT - 1, 0),
      text: text,
      prefix: quote(raw.prefix, LIMIT.context),
      suffix: quote(raw.suffix, LIMIT.context),
      start: int(raw.start, 0, 1e8, 0),
      note: para(raw.note, LIMIT.note),
      tags: tags(raw.tags),
      created: int(raw.created, 0, 1e14, 0)
    };
    var size = raw.size;
    if (isObj(size) && int(size.width, 1, 4000, 0) && int(size.height, 1, 4000, 0)) {
      item.size = { width: size.width, height: size.height };
    }
    return item;
  }

  // A backup -> { colors, pages: [{ key, url, title, items }], sets: [{ id,
  // sha256, enabled, set }] }.
  function readBackup(text) {
    var raw = parse(text, LIMIT.backupBytes);
    if (!hasFormat(raw, BACKUP_FORMAT) || raw.version !== 1 || !Array.isArray(raw.pages)) {
      refuse('This is not a backup file.');
    }
    var n = 0;
    function newId() { n++; return crypto.randomUUID(); }
    var pages = raw.pages.map(function (page) {
      if (!isObj(page)) { refuse('This backup file is damaged.'); }
      var key = typeof page.url === 'string' && page.url.length <= LIMIT.url ? A.pageKey(page.url) : null;
      if (!key) { return null; }
      var items = (Array.isArray(page.items) ? page.items : []).map(function (h) {
        return ownItem(h, newId);
      }).filter(Boolean);
      return items.length ? { key: key, url: A.keyUrl(key), title: line(page.title, LIMIT.title), items: items } : null;
    }).filter(Boolean);
    var sets = (Array.isArray(raw.sets) ? raw.sets : []).map(function (s) {
      if (!isObj(s) || typeof s.id !== 'string' || !ID.test(s.id)) { refuse('This backup file is damaged.'); }
      return {
        id: s.id,
        sha256: typeof s.sha256 === 'string' && /^[0-9a-f]{64}$/.test(s.sha256) ? s.sha256 : '',
        enabled: s.enabled !== false,
        set: normalizeSet(s.set)
      };
    });
    return { colors: A.settingsFrom(raw.settings).colors, pages: pages, sets: sets };
  }

  // Your highlights from a backup join those you have: a highlight you
  // already have (same id, or same text in the same place) is not doubled.
  function restorePages(pages) {
    var keys = pages.map(function (p) { return p.key; });
    return chrome.storage.local.get(keys).then(function (got) {
      var writes = pages.map(function (p) {
        var rec = got[p.key];
        var have = A.itemsOf(rec);
        var add = p.items.filter(function (it) {
          return !have.some(function (h) {
            return h.id === it.id || (h.text === it.text && Math.abs((h.start || 0) - it.start) < 2);
          });
        });
        if (!add.length) { return null; }
        return A.writePage(p.key, { title: (rec && rec.title) || p.title, items: have.concat(add) });
      });
      return Promise.all(writes);
    });
  }

  window.SCHSets = {
    LIMIT: LIMIT,
    readSet: readSet,
    writeSet: writeSet,
    sharable: sharable,
    normalizeIndex: normalizeIndex,
    install: install,
    remove: remove,
    setEnabled: setEnabled,
    installed: installed,
    writeBackup: writeBackup,
    readBackup: readBackup,
    restorePages: restorePages,
    hostOf: hostOf,
    dayOf: dayOf
  };
}());
