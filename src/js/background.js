// background.js -- service worker.
//
// Two jobs:
//   1. toolbar on/off when the toolbar button is clicked (activeTab only: no
//      standing access to any site),
//   2. keep the "restore my highlights automatically" content script registered
//      for exactly the sites you have granted, and for no others.

const AUTO_ID = 'sch-auto-restore';
const CONTENT_JS = ['js/shared.js', 'js/highlighter.js'];
const CONTENT_CSS = ['css/highlights.css'];

// Match patterns for the origins the user has actually granted. Nothing is
// registered until then, so a fresh install still touches no website.
async function grantedMatches() {
  const perms = await chrome.permissions.getAll();
  const origins = perms.origins || [];
  if (origins.some((o) => o === '<all_urls>' || o === '*://*/*')) {
    return ['<all_urls>'];
  }
  return origins.filter((o) => /^(https?|file):\/\//.test(o));
}

// Install, startup and permission changes can fire together, and two runs at
// once would both unregister (the second throws) or both register (the second
// fails as a duplicate). So runs are queued, one at a time.
let syncQueue = Promise.resolve();

function syncAutoRestore() {
  syncQueue = syncQueue.then(syncAutoRestoreNow).catch((err) => {
    console.warn('Scholiast: could not update the auto-restore script.', err);
  });
  return syncQueue;
}

// Every script this extension has registered goes first, whatever its id, so
// nothing registered by an earlier build is left behind.
async function syncAutoRestoreNow() {
  let registered = [];
  try {
    registered = await chrome.scripting.getRegisteredContentScripts();
  } catch (err) {
    registered = [];
  }
  if (registered.length) {
    await chrome.scripting.unregisterContentScripts();
  }
  const matches = await grantedMatches();
  if (!matches.length) { return; }
  try {
    await chrome.scripting.registerContentScripts([{
      id: AUTO_ID,
      matches,
      js: CONTENT_JS,
      css: CONTENT_CSS,
      runAt: 'document_idle',
      allFrames: false,
      persistAcrossSessions: true
    }]);
  } catch (err) {
    console.warn('Scholiast: could not register the auto-restore script.', err);
  }
}

chrome.runtime.onInstalled.addListener(syncAutoRestore);
chrome.runtime.onStartup.addListener(syncAutoRestore);
chrome.permissions.onAdded.addListener(syncAutoRestore);
chrome.permissions.onRemoved.addListener(syncAutoRestore);

function flashBadge(tabId) {
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#b91c1c' });
  chrome.action.setBadgeText({ tabId, text: 'n/a' });
  setTimeout(() => {
    chrome.action.setBadgeText({ tabId, text: '' });
  }, 2500);
}

// Toolbar button: ask the script already in the tab to toggle; if there is
// none, inject it first. activeTab grants that for this tab, on this click.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || typeof tab.id !== 'number') { return; }
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'sch-toggle' });
    if (res && res.ok) { return; }
  } catch (err) {
    // No highlighter in this tab yet: fall through and inject it.
  }
  try {
    await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: CONTENT_CSS });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: CONTENT_JS });
    await chrome.tabs.sendMessage(tab.id, { type: 'sch-toggle' });
  } catch (err) {
    console.warn('Scholiast: this page does not allow extensions to run.', err);
    flashBadge(tab.id);
  }
});

// Will this page get its highlights back by itself on the next load? Only if
// the auto-restore script is registered and this site is among those granted.
// (activeTab's one-click grant does not count: contains() ignores it.)
async function autoRestoreCovers(url) {
  let pattern;
  try {
    const u = new URL(url);
    pattern = u.protocol === 'file:' ? 'file:///*' : u.protocol + '//' + u.hostname + '/*';
  } catch (err) {
    return false;
  }
  const [registered, granted] = await Promise.all([
    chrome.scripting.getRegisteredContentScripts({ ids: [AUTO_ID] }).catch(() => []),
    chrome.permissions.contains({ origins: [pattern] }).catch(() => false)
  ]);
  return registered.length > 0 && granted;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // [security] Only our own scripts, running in a tab, are listened to.
  if (sender.id !== chrome.runtime.id || !sender.tab || !request) { return; }
  if (request.type === 'sch-open-options') {
    if (request.section === 'auto') {
      // Straight to the "Restore highlights automatically" card.
      chrome.tabs.create({
        url: chrome.runtime.getURL('options.html#auto'),
        index: sender.tab.index + 1,
        openerTabId: sender.tab.id
      });
    } else {
      chrome.runtime.openOptionsPage();
    }
    sendResponse({ ok: true });
  } else if (request.type === 'sch-auto-state') {
    autoRestoreCovers(sender.url || '').then(
      (on) => sendResponse({ on }),
      () => sendResponse({ on: false })
    );
    return true;                       // the answer is sent asynchronously
  }
});
