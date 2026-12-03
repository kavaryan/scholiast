// list.js -- a filterable list of highlights, used three times on the
// settings page: your own highlights, installed sets, and a hub set before it
// is installed.
//
// A row is { key, url, title, host, item, setId, setName, author }; item has
// the shape of a saved highlight. Everything shown is set as text, never as
// markup: the rows of installed and hub sets were written by other people.

(function () {
  'use strict';

  var A = window.SCH;
  var el = A.el;
  var PAGE_SIZE = 400;              // rows drawn before "Show more"

  function linkable(url) {
    return /^(https?|file):/i.test(url);
  }

  function dayOfRow(row) {
    return row.item.date || window.SCHSets.dayOf(row.item.created);
  }

  function control(tag, attrs) {
    var node = document.createElement(tag);
    Object.keys(attrs).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    return node;
  }

  function options(select, first, values) {
    var keep = select.value;
    select.textContent = '';
    select.appendChild(el('option', null, first)).value = '';
    values.forEach(function (v) { select.appendChild(el('option', null, v)).value = v; });
    select.value = values.indexOf(keep) !== -1 ? keep : '';
  }

  function byUse(values) {
    var count = Object.create(null);
    values.forEach(function (v) { if (v) { count[v] = (count[v] || 0) + 1; } });
    return Object.keys(count).sort(function (a, b) { return count[b] - count[a] || (a < b ? -1 : 1); });
  }

  // opts: { filters, list, kind: 'mine' | 'installed' | 'hub', colors(),
  //         onDelete(row), onRemovePage(key), empty }
  function create(opts) {
    var rows = [];
    var limit = PAGE_SIZE;
    var f = {};
    var bar = opts.filters;

    f.q = control('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search', autocomplete: 'off' });
    f.tag = control('select', { 'aria-label': 'Tag' });
    f.page = control('input', { type: 'search', placeholder: 'Page', 'aria-label': 'Page title or address', autocomplete: 'off' });
    f.domain = control('input', { type: 'search', placeholder: 'Domain (regex)', 'aria-label': 'Domain, as a regular expression',
      autocomplete: 'off', spellcheck: 'false' });
    f.note = control('select', { 'aria-label': 'Note' });
    options(f.note, 'Any note', []);
    f.note.appendChild(el('option', null, 'With note')).value = 'with';
    f.note.appendChild(el('option', null, 'Without note')).value = 'without';
    f.from = control('input', { type: 'date', 'aria-label': 'From' });
    f.to = control('input', { type: 'date', 'aria-label': 'To' });
    f.colors = el('span', 'colors');
    for (var i = 0; i < A.COLOR_COUNT; i++) {
      var sw = control('button', { type: 'button', 'class': 'sw', 'aria-pressed': 'false',
        'aria-label': 'Highlighter ' + (i + 1), 'data-slot': String(i) });
      f.colors.appendChild(sw);
    }
    var parts = [f.q, f.tag, f.page, f.domain];
    if (opts.kind === 'installed') {
      f.set = control('select', { 'aria-label': 'Set' });
      f.author = control('select', { 'aria-label': 'Author' });
      parts.push(f.set, f.author);
    }
    var from = el('label', 'date', 'From ');
    from.appendChild(f.from);
    var to = el('label', 'date', 'To ');
    to.appendChild(f.to);
    var clear = control('button', { type: 'button', 'class': 'btn ghost small' });
    clear.textContent = 'Clear';
    parts.push(f.note, f.colors, from, to, clear);
    parts.forEach(function (p) { bar.appendChild(p); });

    bar.addEventListener('input', function () { limit = PAGE_SIZE; render(); });
    bar.addEventListener('change', function () { limit = PAGE_SIZE; render(); });
    f.colors.addEventListener('click', function (e) {
      var b = e.target.closest('.sw');
      if (!b) { return; }
      b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
      render();
    });
    clear.addEventListener('click', function () {
      [f.q, f.page, f.domain, f.from, f.to, f.tag, f.note, f.set, f.author].forEach(function (c) {
        if (c) { c.value = ''; }
      });
      f.colors.querySelectorAll('.sw').forEach(function (b) { b.setAttribute('aria-pressed', 'false'); });
      render();
    });

    function regex() {
      var text = f.domain.value.trim();
      if (!text) { f.domain.removeAttribute('aria-invalid'); return null; }
      try {
        var re = new RegExp(text, 'i');
        f.domain.removeAttribute('aria-invalid');
        return re;
      } catch (err) {
        f.domain.setAttribute('aria-invalid', 'true');
        return null;
      }
    }

    function filtered() {
      var q = f.q.value.trim().toLowerCase();
      var page = f.page.value.trim().toLowerCase();
      var re = regex();
      var tag = f.tag.value;
      var note = f.note.value;
      var fromDay = f.from.value;
      var toDay = f.to.value;
      var set = f.set ? f.set.value : '';
      var author = f.author ? f.author.value : '';
      var slots = [];
      f.colors.querySelectorAll('.sw[aria-pressed="true"]').forEach(function (b) {
        slots.push(Number(b.getAttribute('data-slot')));
      });
      function has(text, needle) { return String(text || '').toLowerCase().indexOf(needle) !== -1; }
      return rows.filter(function (r) {
        var it = r.item;
        var tags = A.tagsOf(it);
        if (q && !(has(it.text, q) || has(it.note, q) || has(r.title, q) || has(r.url, q) ||
            has(r.setName, q) || has(r.author, q) || tags.some(function (t) { return has(t, q); }))) { return false; }
        if (page && !(has(r.title, page) || has(r.url, page))) { return false; }
        if (re && !re.test(r.host)) { return false; }
        if (tag && tags.indexOf(tag) === -1) { return false; }
        if (note === 'with' && !A.hasNote(it)) { return false; }
        if (note === 'without' && A.hasNote(it)) { return false; }
        if (slots.length && slots.indexOf(it.color) === -1) { return false; }
        if (set && r.setName !== set) { return false; }
        if (author && r.author !== author) { return false; }
        if (fromDay || toDay) {
          var d = dayOfRow(r);
          if (!d || (fromDay && d < fromDay) || (toDay && d > toDay)) { return false; }
        }
        return true;
      });
    }

    function swatch(slot) {
      var colors = opts.colors();
      return A.hexToRgba(colors[slot] || colors[0], 0.95);
    }

    function paintSwatches() {
      f.colors.querySelectorAll('.sw').forEach(function (b) {
        b.style.background = swatch(Number(b.getAttribute('data-slot')));
      });
    }

    function rowNode(r) {
      var it = r.item;
      var li = el('li', 'item');
      var mark = el('span', 'mark');
      mark.style.background = swatch(it.color);
      li.appendChild(mark);
      var body = el('div', 'body');
      var text = el('div', 'text', it.text);
      text.dir = 'auto';
      body.appendChild(text);
      if (A.hasNote(it)) {
        var note = el('div', 'note', it.note);
        note.dir = 'auto';
        body.appendChild(note);
      }
      var meta = A.tagsOf(it).map(function (t) { return '#' + t; });
      var d = dayOfRow(r);
      if (d) { meta.push(d); }
      if (r.setName && opts.kind === 'installed') { meta.push(r.setName); }
      if (meta.length) { body.appendChild(el('div', 'meta', meta.join('  '))); }
      li.appendChild(body);
      if (opts.onDelete) {
        var x = control('button', { type: 'button', 'class': 'x', title: 'Delete', 'aria-label': 'Delete this highlight' });
        x.addEventListener('click', function () { opts.onDelete(r); });
        li.appendChild(x);
      }
      return li;
    }

    function render() {
      paintSwatches();
      var shown = filtered();
      var host = opts.list;
      host.textContent = '';
      if (!shown.length) {
        host.appendChild(el('p', 'empty', rows.length ? 'Nothing matches.' : opts.empty));
        return;
      }
      var groups = [];
      var byKey = Object.create(null);
      shown.slice(0, limit).forEach(function (r) {
        if (!byKey[r.key]) {
          byKey[r.key] = { first: r, rows: [] };
          groups.push(byKey[r.key]);
        }
        byKey[r.key].rows.push(r);
      });
      groups.forEach(function (g) {
        var r = g.first;
        var page = el('section', 'page');
        var head = el('div', 'page-head');
        var title = el(linkable(r.url) ? 'a' : 'span', 'page-title', r.title || r.url);
        title.dir = 'auto';
        if (linkable(r.url)) {
          title.href = r.url;
          title.target = '_blank';
          title.rel = 'noreferrer';
        }
        head.appendChild(title);
        head.appendChild(el('span', 'page-host', r.host || r.url));
        if (opts.onRemovePage) {
          var rm = control('button', { type: 'button', 'class': 'btn ghost small' });
          rm.textContent = 'Remove page';
          rm.addEventListener('click', function () { opts.onRemovePage(r.key); });
          head.appendChild(rm);
        }
        page.appendChild(head);
        var ul = el('ul', 'items');
        g.rows.forEach(function (row) { ul.appendChild(rowNode(row)); });
        page.appendChild(ul);
        host.appendChild(page);
      });
      if (shown.length > limit) {
        var more = control('button', { type: 'button', 'class': 'btn ghost more' });
        more.textContent = 'Show more';
        more.addEventListener('click', function () { limit += PAGE_SIZE; render(); });
        host.appendChild(more);
      }
    }

    function set(next) {
      rows = next;
      options(f.tag, 'All tags', byUse([].concat.apply([], rows.map(function (r) { return A.tagsOf(r.item); }))));
      if (f.set) {
        options(f.set, 'All sets', byUse(rows.map(function (r) { return r.setName; })));
        options(f.author, 'All authors', byUse(rows.map(function (r) { return r.author; })));
      }
      render();
    }

    return { set: set, filtered: filtered, render: render };
  }

  // Rows from page records: [{ key, url, title, items }] (+ set fields).
  function rowsOf(pages, extra) {
    var out = [];
    pages.forEach(function (p) {
      var host = window.SCHSets.hostOf(p.url);
      p.items.forEach(function (it) {
        var row = { key: p.key, url: p.url, title: p.title, host: host, item: it, setId: '', setName: '', author: '' };
        out.push(extra ? Object.assign(row, extra) : row);
      });
    });
    return out;
  }

  window.SCHList = { create: create, rowsOf: rowsOf };
}());
