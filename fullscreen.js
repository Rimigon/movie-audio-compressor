(() => {
  if (globalThis.__tihieDialogiFullscreenHook) return;
  globalThis.__tihieDialogiFullscreenHook = true;

  let lastActive = false;

  function report() {
    const active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    if (active === lastActive) return;
    lastActive = active;
    try {
      chrome.runtime.sendMessage({
        type: active ? 'fullscreen-enter' : 'fullscreen-exit'
      }).catch(() => {});
    } catch {}
  }

  document.addEventListener('fullscreenchange', report);
  document.addEventListener('webkitfullscreenchange', report);
  report();
})();
