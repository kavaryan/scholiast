// hub-config.js -- the hub this build downloads sets from. Written by
// scripts/hub.py (make hub-use); `make check` requires the address to be the
// manifest's connect-src, the only place the extension may connect to.
window.SCH_HUB = {
  url: 'http://127.0.0.1:8765/',
  submit: 'http://127.0.0.1:8765/submit.html',
  key: 'yEj4sb/PTdehUnZCXohTzAYC86ZHkVLbeTcCzG2rWWU='
};
