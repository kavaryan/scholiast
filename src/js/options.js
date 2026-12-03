// options.js -- the settings page: your highlights, installed sets, the hub,
// and settings (colours, automatic restore, backup).
//
// Text written by other people (installed and hub sets) is only ever set as
// text. The page's content security policy also turns any attempt to insert
// markup into an error (Trusted Types), and allows connections to the hub only.

(function () {
  'use strict';

  var A = window.SCH;
  var S = window.SCHSets;
  var H = window.SCHHub;
  var L = window.SCHList;
  var el = A.el;
  var ALL_SITES = { origins: ['<all_urls>'] };
  var VIEWS = ['mine', 'installed', 'hub', 'settings'];

  var settings = null;
  var pages = [];          // your own page records: [{ key, rec }]
  var sets = [];           // installed: [{ meta, pages }]
  var hub = null;          // the checked hub list, as last downloaded
  var detail = null;       // the hub set being looked at: { entry, set }

  function $(sel) { return document.querySelector(sel); }

  function plural(n, word) {
    return n + ' ' + word + (n === 1 ? '' : 's');
  }

  function button(label, cls) {
    var b = el('button', cls || 'btn ghost small', label);
    b.type = 'button';
    return b;
  }

  function status(node, text, bad) {
    node.textContent = text || '';
    node.classList.toggle('bad', !!bad);
  }

  // ------------------------------------------------------------------ views

  function show() {
    var hash = location.hash.slice(1);
    var view = hash === 'auto' ? 'settings' : (VIEWS.indexOf(hash) !== -1 ? hash : 'mine');
    VIEWS.forEach(function (v) { $('#view-' + v).hidden = v !== view; });
    document.querySelectorAll('nav a[data-view]').forEach(function (a) {
      if (a.getAttribute('data-view') === view) { a.setAttribute('aria-current', 'page'); } else { a.removeAttribute('aria-current'); }
    });
  }

  window.addEventListener('hashchange', show);

  // --------------------------------------------------------------- dialogs

  function confirmAsk(title, yes) {
    var dialog = $('#confirm-dialog');
    $('#confirm-title').textContent = title;
    $('#confirm-yes').textContent = yes;
    return new Promise(function (resolve) {
      function done(answer) {
        $('#confirm-yes').onclick = null;
        $('#confirm-no').onclick = null;
        dialog.onclose = null;
        if (dialog.open) { dialog.close(); }
        resolve(answer);
      }
      $('#confirm-yes').onclick = function () { done(true); };
      $('#confirm-no').onclick = function () { done(false); };
      dialog.onclose = function () { done(false); };
      dialog.showModal();
      $('#confirm-no').focus();
    });
  }

  function stamp() {
    return S.dayOf(Date.now());
  }

  function fileName(name) {
    return (name || 'highlights').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'highlights';
  }

  function offer(name, text, type) {
    var blob = new Blob([text], { type: type + ';charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 20000);
  }

  // ------------------------------------------------------------ my highlights

  var mine = L.create({
    filters: $('#mine-filters'),
    list: $('#mine-list'),
    kind: 'mine',
    colors: function () { return settings.colors; },
    empty: 'No highlights yet.',
    onDelete: function (row) {
      var entry = pages.filter(function (p) { return p.key === row.key; })[0];
      if (!entry) { return; }
      var items = entry.rec.items.filter(function (it) { return it.id !== row.item.id; });
      A.writePage(entry.key, { title: entry.rec.title, items: items }).then(load);
    },
    onRemovePage: function (key) {
      confirmAsk('Remove every highlight on this page?', 'Remove').then(function (yes) {
        if (yes) { chrome.storage.local.remove(key).then(load); }
      });
    }
  });

  function mineRows() {
    return L.rowsOf(pages.map(function (entry) {
      return { key: entry.key, url: A.keyUrl(entry.key), title: entry.rec.title || '', items: entry.rec.items };
    }));
  }

  // ------------------------------------------------------------------ export

  var picks = [];

  function openExport() {
    picks = mine.filtered().filter(S.sharable);
    var list = $('#export-items');
    list.textContent = '';
    picks.forEach(function (row, i) {
      var li = el('li');
      var label = el('label');
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = true;
      box.setAttribute('data-i', String(i));
      var text = el('span', 'text', row.item.text);
      text.dir = 'auto';
      label.append(box, text, el('span', 'page-host', row.host));
      li.appendChild(label);
      list.appendChild(li);
    });
    $('#export-all').checked = true;
    $('#export-author').value = settings.author || '';
    countPicks();
    $('#export-dialog').showModal();
    $('#export-name').focus();
  }

  function chosen() {
    var out = [];
    $('#export-items').querySelectorAll('input:checked').forEach(function (box) {
      out.push(picks[Number(box.getAttribute('data-i'))]);
    });
    return out;
  }

  function countPicks() {
    var n = chosen().length;
    $('#export-title').textContent = 'Export ' + plural(n, 'highlight');
    ['#export-md', '#export-save', '#export-share'].forEach(function (id) { $(id).disabled = !n; });
  }

  function exportedSet() {
    var author = $('#export-author').value.trim();
    if (author !== settings.author) { A.patchSettings({ author: author }); settings.author = author; }
    return S.writeSet({
      name: $('#export-name').value,
      author: author,
      description: $('#export-description').value
    }, chosen());
  }

  function markdown(set) {
    var out = ['# ' + set.name, ''];
    if (set.author) { out.push(set.author, ''); }
    if (set.description) { out.push(set.description, ''); }
    set.pages.forEach(function (page) {
      out.push('## ' + (page.title || page.url), '<' + page.url + '>', '');
      page.highlights.forEach(function (h) {
        out.push('- > ' + h.text);
        if (h.note) { out.push('  ' + h.note.split('\n').join('\n  ')); }
        if (h.tags.length) { out.push('  Tags: ' + h.tags.map(function (t) { return '#' + t; }).join(' ')); }
      });
      out.push('');
    });
    return out.join('\n');
  }

  $('#mine-export').addEventListener('click', openExport);
  $('#export-items').addEventListener('change', function () {
    var boxes = $('#export-items').querySelectorAll('input');
    $('#export-all').checked = chosen().length === boxes.length;
    countPicks();
  });
  $('#export-all').addEventListener('change', function () {
    var on = $('#export-all').checked;
    $('#export-items').querySelectorAll('input').forEach(function (box) { box.checked = on; });
    countPicks();
  });
  $('#export-cancel').addEventListener('click', function () { $('#export-dialog').close(); });
  $('#export-save').addEventListener('click', function () {
    var set = exportedSet();
    offer(fileName(set.name) + '.json', JSON.stringify(set, null, 1), 'application/json');
    $('#export-dialog').close();
  });
  $('#export-md').addEventListener('click', function () {
    var set = exportedSet();
    offer(fileName(set.name) + '.md', markdown(set), 'text/markdown');
    $('#export-dialog').close();
  });
  // Sharing: the set file is saved, and the hub's page for sending it opens in
  // a new tab. The extension itself never uploads anything.
  $('#export-share').addEventListener('click', function () {
    var set = exportedSet();
    offer(fileName(set.name) + '.json', JSON.stringify(set, null, 1), 'application/json');
    $('#export-dialog').close();
    chrome.tabs.create({ url: H.submit });
  });

  // ---------------------------------------------------------- installed sets

  var installedList = L.create({
    filters: $('#installed-filters'),
    list: $('#installed-list'),
    kind: 'installed',
    colors: function () { return settings.colors; },
    empty: 'No sets installed.'
  });

  function hubEntry(id) {
    return hub ? hub.sets.filter(function (s) { return s.id === id; })[0] || null : null;
  }

  function installedMeta(id) {
    var s = sets.filter(function (x) { return x.meta.id === id; })[0];
    return s ? s.meta : null;
  }

  function installFromHub(entry, set) {
    var got = set ? Promise.resolve(set) : H.download(entry);
    return got.then(function (checked) {
      return S.install(entry.id, checked, { sha256: entry.sha256, source: 'hub' });
    }).then(load);
  }

  function renderSets() {
    var host = $('#sets');
    host.textContent = '';
    sets.forEach(function (s) {
      var m = s.meta;
      var card = el('article', 'set');
      var main = el('div', 'set-main');
      var name = el('h3', null, m.name);
      name.dir = 'auto';
      main.appendChild(name);
      var by = [m.author, plural(m.count || 0, 'highlight')].filter(Boolean).join('  ');
      main.appendChild(el('div', 'meta', by));
      card.appendChild(main);

      var actions = el('div', 'set-actions');
      var toggle = el('label', 'switch');
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = m.enabled !== false;
      box.addEventListener('change', function () { S.setEnabled(m.id, box.checked).then(load); });
      toggle.append(box, document.createTextNode(' Show on pages'));
      actions.appendChild(toggle);
      var entry = hubEntry(m.id);
      if (entry && m.source === 'hub' && entry.sha256 !== m.sha256) {
        var up = button('Update', 'btn small');
        up.addEventListener('click', function () {
          up.disabled = true;
          installFromHub(entry).catch(function (err) { up.disabled = false; up.title = err.message; });
        });
        actions.appendChild(up);
      }
      var rm = button('Remove');
      rm.addEventListener('click', function () {
        confirmAsk('Remove "' + m.name + '"?', 'Remove').then(function (yes) {
          if (yes) { S.remove(m.id).then(load); }
        });
      });
      actions.appendChild(rm);
      card.appendChild(actions);
      host.appendChild(card);
    });
  }

  function installedRows() {
    var out = [];
    sets.forEach(function (s) {
      out = out.concat(L.rowsOf(s.pages, { setId: s.meta.id, setName: s.meta.name, author: s.meta.author || '' }));
    });
    return out;
  }

  // --------------------------------------------------------------------- hub

  var hubList = L.create({
    filters: $('#hub-filters'),
    list: $('#hub-list'),
    kind: 'hub',
    colors: function () { return settings.colors; },
    empty: 'This set is empty.'
  });

  function installButton(entry, set) {
    var meta = installedMeta(entry.id);
    var b;
    if (meta && meta.sha256 === entry.sha256) {
      b = button('Installed', 'btn small');
      b.disabled = true;
      return b;
    }
    b = button(meta ? 'Update' : 'Install', 'btn small');
    b.addEventListener('click', function () {
      b.disabled = true;
      var where = detail ? $('#hub-set-status') : $('#hub-status');
      installFromHub(entry, set).then(function () {
        status(where, '');
      }, function (err) {
        b.disabled = false;
        status(where, err.message, true);
      });
    });
    return b;
  }

  function setCard(entry, withView) {
    var card = el('article', 'set');
    var main = el('div', 'set-main');
    var name = el('h3', null, entry.name);
    name.dir = 'auto';
    main.appendChild(name);
    if (entry.author) { main.appendChild(el('div', 'by', entry.author)).dir = 'auto'; }
    if (entry.description) { main.appendChild(el('p', 'desc', entry.description)).dir = 'auto'; }
    var meta = [plural(entry.highlights, 'highlight'), plural(entry.pages, 'page')]
      .concat(entry.tags.slice(0, 8).map(function (t) { return '#' + t; }));
    main.appendChild(el('div', 'meta', meta.join('  ')));
    card.appendChild(main);
    var actions = el('div', 'set-actions');
    if (withView) {
      var view = button('View');
      view.addEventListener('click', function () { openDetail(entry); });
      actions.appendChild(view);
    }
    actions.appendChild(installButton(entry, withView ? null : detail && detail.set));
    card.appendChild(actions);
    return card;
  }

  function renderHub() {
    var host = $('#hub-sets');
    host.textContent = '';
    if (!hub) { return; }
    var q = $('#hub-search').value.trim().toLowerCase();
    var shown = hub.sets.filter(function (s) {
      if (!q) { return true; }
      return [s.name, s.author, s.description].concat(s.tags, s.domains).some(function (t) {
        return String(t).toLowerCase().indexOf(q) !== -1;
      });
    });
    if (!shown.length) {
      host.appendChild(el('p', 'empty', hub.sets.length ? 'Nothing matches.' : 'The hub has no sets.'));
      return;
    }
    shown.forEach(function (entry) { host.appendChild(setCard(entry, true)); });
  }

  function openDetail(entry) {
    detail = { entry: entry, set: null };
    $('#hub-browse').hidden = true;
    $('#hub-detail').hidden = false;
    $('#hub-set').textContent = '';
    status($('#hub-set-status'), 'Loading...');
    hubList.set([]);
    $('#hub-list').textContent = '';
    H.download(entry).then(function (set) {
      if (!detail || detail.entry !== entry) { return; }
      detail.set = set;
      status($('#hub-set-status'), '');
      renderDetail();
      hubList.set(L.rowsOf(set.pages));
    }, function (err) {
      status($('#hub-set-status'), err.message, true);
    });
  }

  function renderDetail() {
    var host = $('#hub-set');
    host.textContent = '';
    if (detail && detail.set) { host.appendChild(setCard(detail.entry, false)); }
  }

  $('#hub-back').addEventListener('click', function () {
    detail = null;
    $('#hub-detail').hidden = true;
    $('#hub-browse').hidden = false;
    renderHub();
  });

  $('#hub-search').addEventListener('input', renderHub);

  $('#hub-refresh').addEventListener('click', function () {
    var btn = $('#hub-refresh');
    btn.disabled = true;
    status($('#hub-status'), 'Loading...');
    H.refresh().then(function (index) {
      hub = index;
      status($('#hub-status'), '');
      renderHub();
      renderSets();
    }, function (err) {
      status($('#hub-status'), err.message, true);
    }).then(function () { btn.disabled = false; });
  });

  // ---------------------------------------------------------------- settings

  // Built once and then only updated, so a save (which reloads the page's
  // data) never closes a colour picker that is open.
  function renderColors() {
    var box = $('#swatches');
    var inputs = box.querySelectorAll('input');
    if (inputs.length === settings.colors.length) {
      inputs.forEach(function (input, i) {
        if (input.value !== settings.colors[i]) { input.value = settings.colors[i]; }
      });
      return;
    }
    box.textContent = '';
    settings.colors.forEach(function (hex, i) {
      var input = document.createElement('input');
      input.type = 'color';
      input.value = hex;
      input.title = 'Highlighter ' + (i + 1);
      input.setAttribute('aria-label', 'Highlighter ' + (i + 1));
      input.addEventListener('input', function () {
        settings.colors[i] = input.value.toLowerCase();
        A.patchSettings({ colors: settings.colors });
        renderLists();
      });
      box.appendChild(input);
    });
  }

  $('#reset-colors').addEventListener('click', function () {
    settings.colors = A.DEFAULT_COLORS.slice();
    A.patchSettings({ colors: settings.colors }).then(function () {
      renderColors();
      renderLists();
    });
  });

  function renderAuto() {
    var btn = $('#auto-toggle');
    Promise.all([
      chrome.permissions.contains(ALL_SITES),
      chrome.permissions.getAll()
    ]).then(function (res) {
      var all = res[0];
      var some = (res[1].origins || []).filter(function (o) { return o !== '<all_urls>'; }).length > 0;
      btn.disabled = false;
      $('#auto-state').textContent = all ? 'On for every site' : some ? 'On for some sites' : 'Off';
      btn.textContent = all ? 'Turn off' : 'Turn on';
    });
  }

  $('#auto-toggle').addEventListener('click', function () {
    chrome.permissions.contains(ALL_SITES).then(function (has) {
      return has ? chrome.permissions.remove(ALL_SITES) : chrome.permissions.request(ALL_SITES);
    }).then(renderAuto, renderAuto);
  });

  chrome.permissions.onAdded.addListener(renderAuto);
  chrome.permissions.onRemoved.addListener(renderAuto);

  $('#backup').addEventListener('click', function () {
    var data = S.writeBackup(settings, pages, sets);
    offer('scholiast-backup-' + stamp() + '.json', JSON.stringify(data, null, 1), 'application/json');
  });

  $('#restore').addEventListener('click', function () { $('#restore-file').click(); });

  $('#restore-file').addEventListener('change', function () {
    var input = $('#restore-file');
    var file = input.files[0];
    input.value = '';
    if (!file) { return; }
    var where = $('#backup-status');
    file.text().then(function (text) {
      var backup = S.readBackup(text);
      return S.restorePages(backup.pages).then(function () {
        return backup.sets.reduce(function (p, s) {
          return p.then(function () {
            return S.install(s.id, s.set, { sha256: s.sha256, source: s.sha256 ? 'hub' : 'backup', enabled: s.enabled });
          });
        }, Promise.resolve());
      }).then(function () {
        return A.patchSettings({ colors: backup.colors });
      }).then(function () {
        status(where, 'Restored.');
        return load();
      });
    }).catch(function (err) {
      status(where, err.message, true);
    });
  });

  $('#delete-all').addEventListener('click', function () {
    confirmAsk('Delete all your highlights?', 'Delete').then(function (yes) {
      if (!yes) { return; }
      chrome.storage.local.remove(pages.map(function (entry) { return entry.key; })).then(load);
    });
  });

  function renderUsage() {
    chrome.storage.local.getBytesInUse(null).then(function (bytes) {
      $('#usage').textContent = Math.max(1, Math.round(bytes / 1024)) + ' KB of 10 MB used';
    });
  }

  // -------------------------------------------------------------------- load

  function renderLists() {
    mine.set(mineRows());
    installedList.set(installedRows());
    if (detail && detail.set) { hubList.render(); }
  }

  function load() {
    return Promise.all([A.getSettings(), A.allPages(), S.installed(), H.cached()]).then(function (res) {
      settings = res[0];
      pages = res[1];
      sets = res[2];
      hub = hub || res[3];
      renderColors();
      renderLists();
      renderSets();
      renderHub();
      renderDetail();
      renderUsage();
    });
  }

  // Highlights made in other tabs, and sets changed elsewhere, show up here.
  var reload = null;
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local') { return; }
    clearTimeout(reload);
    reload = setTimeout(load, 300);
  });

  show();
  renderAuto();
  load();
}());
