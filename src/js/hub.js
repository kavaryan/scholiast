// hub.js -- the only code in the extension that goes online.
//
// It downloads from one address, the hub in hub-config.js, and only when the
// settings page asks it to after a click. The extension's content security
// policy (manifest.json, connect-src) allows that address and no other, so
// nothing else can be reached even by mistake. Nothing is uploaded: sharing a
// set happens on the hub's own page, in a normal browser tab.
//
// What the hub sends is checked before it is used:
//   * the list (index.json) must carry the hub owner's signature (index.sig,
//     Ed25519, key in hub-config.js), so a changed or forged list is refused
//     even if the server itself is taken over;
//   * the list's version may not go down, so an old list cannot be replayed;
//   * each set file must match the SHA-256 the signed list gives for it;
//   * then the list and the sets are checked field by field (sets.js).

(function () {
  'use strict';

  var C = window.SCH_HUB;
  var S = window.SCHSets;
  var CACHE_KEY = 'hub';
  var INDEX_MAX = 1024 * 1024;

  function get(path, max) {
    return fetch(C.url + path, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer'
    }).then(function (res) {
      if (!res.ok) { throw new Error('The hub did not answer (' + res.status + ').'); }
      if (Number(res.headers.get('content-length')) > max) { throw new Error('The hub sent a file that is too large.'); }
      return res.arrayBuffer();
    }, function () {
      throw new Error('The hub could not be reached.');
    }).then(function (buf) {
      if (buf.byteLength > max) { throw new Error('The hub sent a file that is too large.'); }
      return new Uint8Array(buf);
    });
  }

  function utf8(bytes) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (err) {
      throw new Error('The hub sent a file that is not text.');
    }
  }

  // Base64 to bytes, by hand: the security checks forbid atob, which is mostly
  // used to hide code.
  function fromBase64(text) {
    var abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var clean = String(text).replace(/[^A-Za-z0-9+/]/g, '');
    var out = [];
    var bits = 0;
    var value = 0;
    for (var i = 0; i < clean.length; i++) {
      value = ((value << 6) | abc.indexOf(clean[i])) & 0xffffff;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((value >> bits) & 255);
      }
    }
    return new Uint8Array(out);
  }

  function hex(buf) {
    return Array.prototype.map.call(new Uint8Array(buf), function (b) {
      return (b < 16 ? '0' : '') + b.toString(16);
    }).join('');
  }

  function cached() {
    return chrome.storage.local.get(CACHE_KEY).then(function (got) {
      var c = got[CACHE_KEY];
      return c && typeof c.version === 'number' && Array.isArray(c.sets) ? c : null;
    });
  }

  // Download, check and keep the hub's list. Resolves to the checked list.
  function refresh() {
    var key = crypto.subtle.importKey('raw', fromBase64(C.key), { name: 'Ed25519' }, false, ['verify']);
    return Promise.all([get('index.json', INDEX_MAX), get('index.sig', 1024), key]).then(function (r) {
      return crypto.subtle.verify({ name: 'Ed25519' }, r[2], r[1], r[0]).then(function (signed) {
        if (!signed) { throw new Error('The hub list is not signed by the hub owner.'); }
        var index;
        try {
          index = JSON.parse(utf8(r[0]));
        } catch (err) {
          throw new Error('The hub list is damaged.');
        }
        index = S.normalizeIndex(index);
        return cached().then(function (old) {
          if (old && index.version < old.version) { throw new Error('The hub sent an older list than before.'); }
          index.fetched = Date.now();
          var write = {};
          write[CACHE_KEY] = index;
          return chrome.storage.local.set(write).then(function () { return index; });
        });
      });
    });
  }

  // Download one set from the list, check it, and read it (sets.js).
  function download(entry) {
    return get('sets/' + entry.id + '.json', S.LIMIT.bytes).then(function (bytes) {
      return crypto.subtle.digest('SHA-256', bytes).then(function (digest) {
        if (hex(digest) !== entry.sha256) { throw new Error('This set does not match the hub list.'); }
        return S.readSet(utf8(bytes));
      });
    });
  }

  window.SCHHub = {
    url: C.url,
    submit: C.submit,
    cached: cached,
    refresh: refresh,
    download: download
  };
}());
