// Runs before first paint (external file: the CSP forbids inline scripts) so the page never flashes the wrong theme.
(function () {
  var pref = 'system';
  try {
    pref = localStorage.getItem('rm.theme') || 'system';
  } catch (e) {
    /* storage blocked: follow the system */
  }
  var dark = pref === 'dark' || (pref !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  var root = document.documentElement;
  root.setAttribute('data-theme', dark ? 'dark' : 'light');
  root.style.colorScheme = dark ? 'dark' : 'light';
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#121110' : '#f5f3ef');
})();
