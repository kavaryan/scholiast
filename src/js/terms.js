// terms.js -- fills in the hub address and the version on the terms page.
document.getElementById('hub-address').textContent = window.SCH_HUB.url;
(function () {
  var manifest = chrome.runtime.getManifest();
  document.getElementById('version').textContent = 'Version ' + (manifest.version_name || manifest.version) + '.';
}());
