(() => {
  'use strict';
  if (window.__xshtickAudioBooted) return;
  window.__xshtickAudioBooted = true;
  try {
    var api = (typeof browser !== 'undefined' && browser.runtime && browser.runtime.getURL)
      ? browser
      : (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL ? chrome : null);
    if (!api) return;
    var s = document.createElement('script');
    s.src = api.runtime.getURL('audio-hook.js');
    s.async = false;
    var cleanup = function () { if (s.parentNode) s.parentNode.removeChild(s); };
    s.addEventListener('load', cleanup, { once: true });
    s.addEventListener('error', cleanup, { once: true });
    (document.documentElement || document.head || document).appendChild(s);
  } catch (e) {}
})();
