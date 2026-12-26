/* Xshtick — read-only X Spaces stage overlay (content script).
 *
 * Strictly read-only on x.com: this script never clicks, types, posts, or changes
 * anything in X's own page. It only reads the Space's DOM (participant pictures,
 * names, roles, and X's "speaking" ring) and draws its own overlay on top.
 * It makes no network requests of its own except loading the profile pictures
 * that X already shows, and it asks for no extension permissions.
 */
(function () {
  'use strict';

  if (window.__xshtickExtensionLoaded) return;
  window.__xshtickExtensionLoaded = true;

  var DEBUG = /(?:\?|&)xshtickDebug=1/.test(location.search); // test hook: mirrors scan results onto the host element
  var EXT = (typeof browser !== 'undefined' && browser.runtime) ? browser : (typeof chrome !== 'undefined' ? chrome : null);

  // ------------------------------------------------------------------ constants
  var FRAME_MS = 1000 / 30;      // 30 fps cap
  var POLL_MS = 250;             // read the Space DOM ~4 times a second, only while the overlay is open
  var PRESENCE_MS = 1500;        // cheap "is a Space open?" check while the overlay is closed
  var BREATH_GRACE = 2.5;        // seconds of quiet allowed before a speaker's talk time resets
  var MAX_STAGE = 12;
  var MAX_CROWD = 60;
  var EMOJIS = ['😂', '👏', '🔥', '❤️'];

  // ------------------------------------------------------------------ small utils
  function hashStr(s) {
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function fmtTime(sec) {
    sec = Math.floor(sec);
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }
  function visible(el) {
    if (!el || !el.isConnected) return false;
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    var cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  }
  function upgradePfp(src) {
    if (!src) return '';
    // https://pbs.twimg.com/profile_images/.../abc_normal.jpg -> ..._200x200.jpg (crisper circular heads)
    return src.replace(/_(normal|bigger|mini|x96|reasonably_small|400x400)(\.(?:jpg|jpeg|png|webp|gif))(?=$|[?#])/i, '_200x200$2');
  }
  function pfpKey(src) {
    return (src || '').replace(/_(normal|bigger|mini|x96|reasonably_small|200x200|400x400)(?=\.)/i, '').split('?')[0];
  }

  // ================================================================== DOM scraper (read-only)
  var ROLE_RE = /^(host|co-?host|speaker|listener|requesting|requested)$/i;

  function isSpaceUrl() {
    return /^\/i\/spaces\/[A-Za-z0-9]+/.test(location.pathname);
  }

  // Find the element that holds the open Space (dialog, sheet, dock, or the /i/spaces/ page).
  var cachedSpaceRoot = null;
  function hasSpaceControl(el) {
    var btns = el.querySelectorAll('button, [role="button"]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.closest && b.closest('#xshtick-host')) continue;
      var t = (b.textContent || '').trim();
      var al = (b.getAttribute('aria-label') || '').trim();
      if (/^(Leave|End|Mute|Unmute|Request)$/i.test(t) || /^(Leave|End Space|Mute|Unmute|Request to speak)/i.test(al)) return true;
    }
    return false;
  }
  function hasSpaceRole(el) {
    // Check leaf text nodes directly — el.textContent concatenates adjacent <div>s with no spaces
    // (e.g. "VictorHostK9"), which breaks \b word-boundary regexes!
    var nodes = el.querySelectorAll('span, div');
    for (var i = 0; i < nodes.length && i < 1500; i++) {
      var n = nodes[i];
      if (n.children.length > 0) continue;
      var t = (n.textContent || '').trim();
      if (/^(Host|Co-?host|Speaker|Listener|Listening)$/i.test(t) || /\b\d+\s+listening\b/i.test(t)) return true;
    }
    return false;
  }
  function isValidSpaceRoot(el) {
    if (!el || !el.isConnected) return false;
    var cs;
    try { cs = getComputedStyle(el); } catch (e) { return false; }
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    if (!isSpaceUrl() && (el.tagName === 'MAIN' || el.querySelector('main, [data-testid="primaryColumn"]'))) return false;
    var im = el.querySelectorAll('img[src*="profile_images"], img[src*="default_profile"]').length;
    if (im < 1) return false;
    return hasSpaceRole(el) && hasSpaceControl(el);
  }
  function walkUpFromAnchor(anchor, layers) {
    var cur = anchor, best = null, bestImgs = 0;
    for (var d = 0; d < 32 && cur && cur !== document.body && cur !== document.documentElement && cur !== layers; d++) {
      cur = cur.parentElement;
      if (!cur || cur === document.body || cur === document.documentElement || cur === layers) break;
      if (!isSpaceUrl() && (cur.tagName === 'MAIN' || cur.querySelector('main, [data-testid="primaryColumn"]'))) break;
      var cs;
      try { cs = getComputedStyle(cur); } catch (e) { continue; }
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      // Note: do NOT break on zero-size wrappers (React Native Web portals often have 0x0 wrappers).
      var inLayers = !!(layers && layers.contains(cur));
      var r = cur.getBoundingClientRect();
      if (!inLayers && r.width > window.innerWidth * 0.92 && r.height > window.innerHeight * 0.92) break;
      var im = cur.querySelectorAll('img[src*="profile_images"], img[src*="default_profile"]').length;
      if (im < 1) continue;
      if (hasSpaceRole(cur) && hasSpaceControl(cur)) {
        // Prefer the container holding the most participants (without swallowing the main feed).
        if (im > bestImgs) { best = cur; bestImgs = im; }
      }
    }
    return best;
  }
  function findSpaceRoot() {
    if (isValidSpaceRoot(cachedSpaceRoot)) return cachedSpaceRoot;
    cachedSpaceRoot = null;
    var cands = [];
    var sels = ['[role="dialog"]', '[aria-modal="true"]', '[data-testid*="Space"]', '[data-testid*="space"]'];
    var seen = new Set();
    sels.forEach(function (sel) {
      var list;
      try { list = document.querySelectorAll(sel); } catch (e) { return; }
      for (var i = 0; i < list.length; i++) {
        var el = list[i];
        if (seen.has(el) || el.id === 'xshtick-host') continue;
        seen.add(el);
        cands.push(el);
      }
    });
    if (isSpaceUrl()) {
      var main = document.querySelector('main[role="main"]') || document.querySelector('main');
      if (main && !seen.has(main)) cands.push(main);
    }
    var best = null, bestScore = 0;
    cands.forEach(function (el) {
      if (!visible(el)) return;
      var tid = (el.getAttribute('data-testid') || '');
      if (/SpaceCard|scheduledSpace/i.test(tid)) return; // preview cards in the feed are not an open Space
      if (el.closest('[data-testid="SpaceCard"], [data-testid="scheduledSpace"]')) return;
      var isDialog = el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true' || !!el.closest('[role="dialog"], [aria-modal="true"]');
      var isDock = /Space|audioDock|AudioSpace/i.test(tid) || !!el.closest('[data-testid*="Space"], [data-testid*="AudioSpace"]');
      var aria = (el.getAttribute('aria-label') || '');
      var isSpaceAria = /space/i.test(aria);
      // Off the /i/spaces/ page, accept dialogs, Space docks/drawers, or any visible panel containing Space controls.
      if (!isSpaceUrl() && !isDialog && !isDock && !isSpaceAria) {
        var quickTxt = (el.textContent || '').slice(0, 6000);
        if (!(/\b(Host|Co-?host|Speaker|Listener)\b/i.test(quickTxt) && /\b(Leave|Request|Listening|Live)\b/i.test(quickTxt))) return;
      }
      var imgs = el.querySelectorAll('img[src*="profile_images"], img[src*="default_profile"]').length;
      if (!imgs) return;
      var txt = (el.textContent || '').slice(0, 12000);
      var score = Math.min(imgs, 30);
      if (/space/i.test(tid)) score += 6;
      if (el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true') score += 4;
      if (/\b(listeners?|listening|speakers?|co-?host|host)\b/i.test(txt)) score += 8;
      if (/\b(live|ended|replay)\b/i.test(txt)) score += 2;
      if (el.querySelector('a[href*="/i/spaces/"]') && !isSpaceUrl() && !/\b(listeners?|listening)\b/i.test(txt)) score -= 6;
      // prefer the tighter container when scores tie
      if (score > bestScore || (score === bestScore && best && best.contains(el))) { best = el; bestScore = score; }
    });
    if (best && bestScore >= 9) { cachedSpaceRoot = best; return best; }
    if (isSpaceUrl() && best) return best;
    // Fast exact anchor: X's Space drawer has Leave/End/Mute/Request buttons outside <main>.
    var layers = document.getElementById('layers');
    var btns = document.querySelectorAll('button, [role="button"]');
    for (var i = btns.length - 1; i >= 0; i--) {
      var el = btns[i];
      if (!visible(el) || el.closest('#xshtick-host')) continue;
      if (!isSpaceUrl() && el.closest('main, [data-testid="primaryColumn"], [data-testid="sidebarColumn"]')) continue;
      var t = (el.textContent || '').trim();
      var al = (el.getAttribute('aria-label') || '').trim();
      if (/^(Leave|End|Mute|Unmute|Request)$/i.test(t) || /^(Leave|End Space|Mute|Unmute|Request to speak)/i.test(al)) {
        var found = walkUpFromAnchor(el, layers);
        if (found) { cachedSpaceRoot = found; return found; }
      }
    }
    // Fallback anchor: a "Host" / "Co-host" / "Speaker" role label outside <main> (e.g. if Leave is an icon).
    var scope = document.body;
    if (scope) {
      var leaves = scope.querySelectorAll('span, div');
      for (var k = leaves.length - 1; k >= 0; k--) {
        var n = leaves[k];
        if (n.children.length > 0 || n.closest('#xshtick-host')) continue;
        if (!isSpaceUrl() && n.closest('main, [data-testid="primaryColumn"], [data-testid="sidebarColumn"]')) continue;
        var nt = (n.textContent || '').trim();
        if (/^(Host|Co-?host|Speaker)$/i.test(nt) && visible(n)) {
          var found2 = walkUpFromAnchor(n, layers);
          if (found2) { cachedSpaceRoot = found2; return found2; }
        }
      }
    }
    return null;
  }

  function spaceIsPresent() {
    // Only show the Xshtick button while an X Space is actually open on the page.
    return isSpaceUrl() || !!findSpaceRoot();
  }

  // Walk up from an avatar image to the participant "tile" (the clickable cell holding avatar + name).
  function tileFor(img, root) {
    var el = img, best = img.parentElement || img;
    for (var depth = 0; depth < 7 && el && el !== root; depth++) {
      el = el.parentElement;
      if (!el) break;
      var imgs = el.querySelectorAll('img[src*="profile_images"], img[src*="default_profile"]').length;
      if (imgs > 1) break; // reached a container holding several people
      best = el;
      var tr = el.getBoundingClientRect();
      if (tr.width > 340 || tr.height > 260) break;
    }
    return best;
  }

  function ownTextBits(el) {
    var bits = [];
    var nodes = el.querySelectorAll('span, div, p');
    for (var i = 0; i < nodes.length && i < 80; i++) {
      var n = nodes[i];
      if (n.children.length) continue;
      var t = (n.textContent || '').trim();
      if (t) bits.push(t);
    }
    return bits;
  }

  function roleFromText(bits) {
    for (var i = 0; i < bits.length; i++) {
      var m = ROLE_RE.exec(bits[i].trim());
      if (m) {
        var r = m[1].toLowerCase().replace('-', '');
        if (r === 'cohost') return 'cohost';
        if (r === 'requesting' || r === 'requested') return 'listener';
        return r;
      }
    }
    return '';
  }

  // Look upward/backward for a section heading such as "Speakers" or "Listeners".
  function sectionFor(tile, root) {
    var el = tile;
    for (var depth = 0; depth < 6 && el && el !== root; depth++) {
      var sib = el.previousElementSibling;
      var hops = 0;
      while (sib && hops < 3) {
        var t = (sib.textContent || '').trim();
        if (t.length < 40) {
          if (/^listeners\b/i.test(t)) return 'listeners';
          if (/^(speakers|hosts|co-?hosts)\b/i.test(t)) return 'speakers';
        }
        sib = sib.previousElementSibling; hops++;
      }
      var tid = el.getAttribute('data-testid') || '';
      if (/listener/i.test(tid)) return 'listeners';
      if (/speaker|host/i.test(tid)) return 'speakers';
      el = el.parentElement;
    }
    return '';
  }

  function nameFor(tile, img) {
    var alt = (img.getAttribute('alt') || '').trim();
    var bits = ownTextBits(tile).filter(function (t) { return !ROLE_RE.test(t) && !/^@/.test(t) && t.length < 60; });
    var handle = '';
    var all = ownTextBits(tile);
    for (var i = 0; i < all.length; i++) { var m = /^@([A-Za-z0-9_]{1,15})$/.exec(all[i]); if (m) { handle = m[1]; break; } }
    if (!handle) {
      var lab = (tile.getAttribute('aria-label') || '') + ' ' + (img.getAttribute('aria-label') || '');
      var hm = /@([A-Za-z0-9_]{1,15})/.exec(lab);
      if (hm) handle = hm[1];
    }
    var name = bits[0] || (alt && !/^avatar$/i.test(alt) ? alt : '') || handle || 'Guest';
    return { name: name, handle: handle };
  }

  // ---- speaking detection -------------------------------------------------
  function parseRGB(str) {
    var m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/.exec(str || '');
    if (!m) return null;
    return { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] };
  }
  function saturation(c) {
    if (!c) return 0;
    var mx = Math.max(c.r, c.g, c.b), mn = Math.min(c.r, c.g, c.b);
    return mx === 0 ? 0 : (mx - mn) / mx;
  }
  function shadowColors(str) {
    var out = [];
    var re = /rgba?\([^)]*\)/g, m;
    while ((m = re.exec(str || ''))) out.push(parseRGB(m[0]));
    return out;
  }

  function runningAnimations(el) {
    try {
      if (!el.getAnimations) return 0;
      return el.getAnimations({ subtree: true }).filter(function (a) { return a.playState === 'running'; }).length;
    } catch (e) { return 0; }
  }

  // Returns { speaking, reasons[], signature } for one participant tile.
  function detectSpeaking(tile, img) {
    var reasons = [];
    var nodes = [tile].concat(Array.prototype.slice.call(tile.querySelectorAll('*'), 0, 60));
    var sigParts = [];
    var ringFound = false, svgWave = false, textFlag = false, eqBars = 0;

    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var aria = ((n.getAttribute && (n.getAttribute('aria-label') || '')) + ' ' + (n.getAttribute && (n.getAttribute('title') || ''))).toLowerCase();
      if (/\b(speaking|talking)\b/.test(aria) && !/\bnot\s+(speaking|talking)\b/.test(aria) && !/start speaking|request/.test(aria)) {
        textFlag = true;
      }
      if (n !== tile && n.children.length === 0) {
        var t = (n.textContent || '').trim().toLowerCase();
        if (t === 'speaking' || t === 'talking') textFlag = true;
        if (n.tagName === 'SPAN' || n.tagName === 'DIV') {
          var bcs = getComputedStyle(n);
          var bbg = parseRGB(bcs.backgroundColor);
          if (bbg && bbg.a > 0.2 && saturation(bbg) > 0.35) {
            var br = n.getBoundingClientRect();
            if (br.width >= 1 && br.width <= 8 && br.height >= 2 && br.height <= 26) eqBars++;
          }
        }
      }

      // equalizer / audio-wave SVG: a small svg with several bars
      if (n.tagName && n.tagName.toLowerCase() === 'svg') {
        var bars = n.querySelectorAll('rect, line').length;
        var paths = n.querySelectorAll('path').length;
        var anim = n.querySelectorAll('animate, animateTransform').length + runningAnimations(n);
        var label = aria;
        if ((bars >= 3 || (paths >= 3 && anim)) && (anim || /speak|talk|audio|sound|voice/.test(label))) svgWave = true;
        if (/speak|talk/.test(label)) svgWave = true;
        var scs = getComputedStyle(n);
        var scol = parseRGB(scs.color) || parseRGB(scs.fill);
        if (bars >= 3 && scol && scol.a > 0.2 && saturation(scol) > 0.35) svgWave = true;
      }

      // ring / pulse around the avatar: colored border, outline, box-shadow, or pulsing colored circle
      var p2 = img.parentElement && img.parentElement.parentElement;
      if (n === img || n.contains(img) || (img.parentElement && img.parentElement.contains(n)) || (p2 && p2.contains(n))) {
        var cs = getComputedStyle(n);
        var bg = parseRGB(cs.backgroundColor);
        if (n !== img && bg && bg.a > 0.15 && saturation(bg) > 0.4) {
          var nr = n.getBoundingClientRect(), ir = img.getBoundingClientRect();
          if (nr.width >= ir.width * 0.85 && nr.width <= ir.width * 1.8 && Math.abs(nr.width - nr.height) < 12) ringFound = true;
        }
        var bw = parseFloat(cs.borderTopWidth) || 0;
        if (bw >= 1.5 && cs.borderTopStyle !== 'none') {
          var bc = parseRGB(cs.borderTopColor);
          if (bc && bc.a > 0.2 && saturation(bc) > 0.35) ringFound = true;
        }
        var ow = parseFloat(cs.outlineWidth) || 0;
        if (ow >= 1.5 && cs.outlineStyle !== 'none') {
          var oc = parseRGB(cs.outlineColor);
          if (oc && oc.a > 0.2 && saturation(oc) > 0.35) ringFound = true;
        }
        if (cs.boxShadow && cs.boxShadow !== 'none') {
          var cols = shadowColors(cs.boxShadow);
          for (var k = 0; k < cols.length; k++) {
            if (cols[k] && cols[k].a > 0.2 && saturation(cols[k]) > 0.35) { ringFound = true; break; }
          }
        }
        sigParts.push(cs.boxShadow, cs.outlineColor, cs.outlineWidth, cs.borderTopColor, cs.borderTopWidth, cs.transform, cs.opacity);
      }
    }
    var barWave = eqBars >= 2;
    if (textFlag) reasons.push('text');
    if (svgWave) reasons.push('svg-wave');
    if (barWave) reasons.push('eq-bars');
    if (ringFound) reasons.push('ring');
    return { speaking: textFlag || svgWave || barWave || ringFound, reasons: reasons, signature: sigParts.join('|'), anims: runningAnimations(tile) };
  }

  // True when the viewer is listening anonymously (X then hides or disables its own React button).
  function detectAnonymous(root) {
    try {
      if (/\b(listening\s+anonymously|incognito|anonymous)\b/i.test(root.textContent || '')) return true;
      var reactBtns = root.querySelectorAll('button[aria-label*="React" i], [role="button"][aria-label*="React" i]');
      for (var i = 0; i < reactBtns.length; i++) {
        var b = reactBtns[i];
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return true;
      }
      var btns = root.querySelectorAll('button, [role="button"]');
      var hasLeave = false, hasReactOrRequest = false;
      for (var j = 0; j < btns.length; j++) {
        var el = btns[j];
        if (el.closest && el.closest('#xshtick-host')) continue;
        if (!visible(el)) continue;
        var label = el.getAttribute('aria-label') || '';
        var txt = (el.textContent || '').trim();
        if (/^Leave$/i.test(txt) || /^Leave\b/i.test(label)) hasLeave = true;
        if (/react|request/i.test(label) || /^Request$/i.test(txt)) hasReactOrRequest = true;
      }
      if (hasLeave && !hasReactOrRequest) return true;
    } catch (e) {}
    return false;
  }

  // Full scan. Returns { root, found, people: [...] }
  var prevSig = new Map(); // key -> { sig, changes: [timestamps] }
  function scanSpace() {
    var root = findSpaceRoot();
    var result = { root: root, found: !!root, people: [], rolesSeen: false, anonymous: false };
    if (!root) return result;
    result.anonymous = detectAnonymous(root);
    var imgs = root.querySelectorAll('img[src*="profile_images"], img[src*="default_profile"]');
    var byKey = new Map();
    var now = performance.now();
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      if (!visible(img)) continue;
      var r = img.getBoundingClientRect();
      if (r.width < 16 || r.width > 220) continue; // skip tiny icons and big banners
      if (img.closest('#xshtick-host')) continue;
      var tile = tileFor(img, root);
      var src = img.currentSrc || img.src || '';
      var nm = nameFor(tile, img);
      var key = pfpKey(src) || ('name:' + nm.name);
      if (byKey.has(key)) continue;

      var bits = ownTextBits(tile);
      var role = roleFromText(bits);
      var ariaAll = ((tile.getAttribute('aria-label') || '') + ' ' + (img.getAttribute('aria-label') || '')).toLowerCase();
      if (!role) {
        if (/\bco-?host\b/.test(ariaAll)) role = 'cohost';
        else if (/\bhost\b/.test(ariaAll)) role = 'host';
        else if (/\bspeaker\b/.test(ariaAll)) role = 'speaker';
        else if (/\blistener\b/.test(ariaAll)) role = 'listener';
      }
      var section = sectionFor(tile, root);
      if (!role && section === 'listeners') role = 'listener';
      if (!role && section === 'speakers') role = 'speaker';
      if (role) result.rolesSeen = true;

      var sp = detectSpeaking(tile, img);

      // motion hint: a pulsing ring changes its style signature between polls
      var ps = prevSig.get(key);
      if (!ps) { ps = { sig: sp.signature, changes: [] }; prevSig.set(key, ps); }
      if (ps.sig !== sp.signature) { ps.changes.push(now); ps.sig = sp.signature; }
      ps.changes = ps.changes.filter(function (t) { return now - t < 2500; });
      var pulsing = ps.changes.length >= 3;

      byKey.set(key, {
        key: key,
        name: nm.name,
        handle: nm.handle,
        src: /default_profile/.test(src) ? '' : upgradePfp(src),
        role: role || '',
        section: section,
        speaking: sp.speaking,
        pulsing: pulsing,
        reasons: sp.reasons.concat(pulsing ? ['pulse'] : []),
        tile: tile,
        img: img,
        order: i
      });
    }
    result.people = Array.from(byKey.values());
    if (prevSig.size > 400) prevSig.clear();
    return result;
  }

  // ---- live X Spaces reaction detection (read-only) -----------------------
  // Extracts reaction emojis currently displayed on a participant's tile (Twemoji <img>
  // or standalone emoji text nodes), ignoring interactive picker buttons.
  var EMOJI_CHAR_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2764}]/u;
  var tileBaseEmojis = new Map();  // key -> Set of emojis already present on first sight (display-name emojis)
  var tilePrevEmojis = new Map();  // key -> Set of emojis seen on previous poll
  var recentReactAt = new Map();   // key|emoji -> timestamp (ms) for dedupe

  function tileEmojis(tile) {
    var found = [];
    if (!tile || !tile.isConnected) return found;
    // 1. Twemoji images (X renders almost all Space reactions as abs-0.twimg.com/emoji/... <img alt="😂">)
    var eimgs = tile.querySelectorAll('img[src*="/emoji/"], img[src*="twemoji"]');
    for (var i = 0; i < eimgs.length; i++) {
      var im = eimgs[i];
      if (!visible(im)) continue;
      if (im.closest('[role="menu"], [role="menuitem"]')) continue;
      var alt = (im.getAttribute('alt') || '').trim();
      if (alt && alt.length <= 8) found.push({ emoji: alt, img: im });
    }
    // 2. Standalone Unicode emoji badges (leaf span/div containing only 1-2 emoji chars)
    var leaves = tile.querySelectorAll('span, div');
    for (var j = 0; j < leaves.length && j < 80; j++) {
      var n = leaves[j];
      if (n.children.length > 0 || !visible(n)) continue;
      if (n.closest('[role="menu"], [role="menuitem"]')) continue;
      var t = (n.textContent || '').trim();
      if (t && t.length <= 6 && EMOJI_CHAR_RE.test(t) && !/[A-Za-z0-9]/.test(t)) {
        found.push({ emoji: t, node: n });
      }
    }
    return found;
  }

  function detectTileReactions(scan) {
    if (!scan || !scan.found || !scan.people.length) return;
    var now = performance.now();
    for (var i = 0; i < scan.people.length; i++) {
      var d = scan.people[i];
      var list = tileEmojis(d.tile);
      var counts = {};
      for (var j = 0; j < list.length; j++) {
        var em = list[j].emoji;
        counts[em] = (counts[em] || 0) + 1;
      }
      if (!tileBaseEmojis.has(d.key)) {
        // First time seeing this person: record their display-name emoji counts as baseline.
        tileBaseEmojis.set(d.key, counts);
        tilePrevEmojis.set(d.key, counts);
        continue;
      }
      var base = tileBaseEmojis.get(d.key);
      var prev = tilePrevEmojis.get(d.key) || {};
      var keys = Object.keys(counts);
      for (var k = 0; k < keys.length; k++) {
        var e = keys[k];
        var c = counts[e];
        var baseC = base[e] || 0;
        var prevC = prev[e] || 0;
        // Fire when an emoji count rises above both baseline AND previous poll (new reaction appeared!)
        if (c > baseC && c > prevC) {
          var dk = d.key + '|' + e;
          var last = recentReactAt.get(dk) || 0;
          if (now - last > 1400) {
            recentReactAt.set(dk, now);
            spawnReactionForPerson(e, d.key);
          }
        }
      }
      // If a baseline emoji disappears (e.g. they joined mid-reaction), lower baseline so future ones trigger.
      var bkeys = Object.keys(base);
      for (var b = 0; b < bkeys.length; b++) {
        var be = bkeys[b];
        if ((counts[be] || 0) < base[be]) base[be] = counts[be] || 0;
      }
      tilePrevEmojis.set(d.key, counts);
    }
    if (recentReactAt.size > 300) recentReactAt.clear();
  }

  // Also observe fast DOM insertions inside the Space root so brief (<250ms) reaction badges are never missed.
  var reactObserver = null, reactObservedRoot = null;
  function attachReactionObserver(root) {
    if (root === reactObservedRoot) return;
    if (reactObserver) { try { reactObserver.disconnect(); } catch (e) {} reactObserver = null; }
    reactObservedRoot = root || null;
    if (!root || typeof MutationObserver === 'undefined') return;
    reactObserver = new MutationObserver(function (muts) {
      if (!overlayOpen || state.demo || state.autoDemo) return;
      var now = performance.now();
      for (var m = 0; m < muts.length; m++) {
        var added = muts[m].addedNodes;
        if (!added || !added.length) continue;
        for (var a = 0; a < added.length; a++) {
          var node = added[a];
          if (!node || node.nodeType !== 1) continue;
          if (node.closest && node.closest('#xshtick-host, [role="menu"], [role="menuitem"], [role="dialog"]')) continue;
          // Skip the emoji reaction picker tray (a bar/grid of multiple emoji buttons appearing together)
          var imgs = node.tagName === 'IMG' ? [node] : Array.prototype.slice.call(node.querySelectorAll('img[src*="/emoji/"], img[src*="twemoji"]'));
          if (imgs.length > 3) continue; // picker tray with 10 emojis
          for (var i = 0; i < imgs.length; i++) {
            var im = imgs[i];
            if (!im.src || !/(\/emoji\/|twemoji)/i.test(im.src)) continue;
            if (im.closest && im.closest('button[aria-label*="React" i], [role="menu"]')) continue;
            var em = (im.getAttribute('alt') || '').trim();
            if (!em || em.length > 8) continue;
            // Match back to the participant tile if this emoji appeared inside one
            var matchedKey = '';
            if (lastScan && lastScan.people) {
              for (var p = 0; p < lastScan.people.length; p++) {
                if (lastScan.people[p].tile && lastScan.people[p].tile.contains(im)) {
                  matchedKey = lastScan.people[p].key;
                  break;
                }
              }
            }
            if (!matchedKey) continue; // ignore display-name re-renders outside tiles
            var base = tileBaseEmojis.get(matchedKey);
            if (!base) continue; // brand-new tile just mounted, not a reaction
            var dk = matchedKey + '|' + em;
            var last = recentReactAt.get(dk) || 0;
            if (now - last > 1400) {
              recentReactAt.set(dk, now);
              spawnReactionForPerson(em, matchedKey);
            }
          }
        }
      }
    });
    try { reactObserver.observe(root, { childList: true, subtree: true }); } catch (e) {}
  }

  // Decide stage vs audience.
  function splitRoles(scan) {
    var stage = [], crowd = [];
    var ppl = scan.people;
    if (scan.rolesSeen) {
      ppl.forEach(function (p) {
        if (p.role === 'host' || p.role === 'cohost' || p.role === 'speaker') stage.push(p);
        else crowd.push(p); // listeners, requesters, and unlabeled tiles go to the audience
      });
      // hosts first, then co-hosts, then speakers, keeping X's order inside each group
      var rank = { host: 0, cohost: 1, speaker: 2, '': 3 };
      stage.sort(function (a, b) { return (rank[a.role] - rank[b.role]) || (a.order - b.order); });
    } else {
      ppl.forEach(function (p, i) { (i < 6 ? stage : crowd).push(p); });
    }
    if (stage.length > MAX_STAGE) { crowd = stage.slice(MAX_STAGE).concat(crowd); stage = stage.slice(0, MAX_STAGE); }
    return { stage: stage, crowd: crowd.slice(0, MAX_CROWD), crowdTotal: crowd.length };
  }

  // Sanitized summary of the Space tiles for tuning (no tokens, no cookies, no full URLs with query strings).
  function buildDiagnostic() {
    var scan = scanSpace();
    var out = [];
    out.push('Xshtick DOM diagnostic · ' + new Date().toString());
    out.push('path: ' + location.pathname.replace(/(\/i\/spaces\/)[A-Za-z0-9]+/, '$1<id>'));
    if (scan.root) {
      var rr = scan.root.getBoundingClientRect();
      var inL = !!(document.getElementById('layers') && document.getElementById('layers').contains(scan.root));
      out.push('space root: ' + describeEl(scan.root) + ' (' + Math.round(rr.width) + 'x' + Math.round(rr.height) + ' @ ' + Math.round(rr.left) + ',' + Math.round(rr.top) + ', inLayers=' + inL + ')');
    } else { out.push('space root: none found'); }
    out.push('participants: ' + scan.people.length + ' · role labels seen: ' + scan.rolesSeen + ' · media=' + document.querySelectorAll('audio,video').length + ' · realEQ=' + realAudioSeen);
    if (!scan.root) {
      var tids = [], seenTid = {};
      document.querySelectorAll('[data-testid]').forEach(function (el) {
        var v = el.getAttribute('data-testid') || '';
        if (/space|audio|dock|drawer|sheet|live|broad|voice|layer|dialog/i.test(v) && !seenTid[v]) {
          seenTid[v] = 1;
          var r = el.getBoundingClientRect();
          var im = el.querySelectorAll('img[src*="profile_images"]').length;
          tids.push(v + '(' + Math.round(r.width) + 'x' + Math.round(r.height) + ',imgs=' + im + ')');
        }
      });
      out.push('matching testids: ' + (tids.slice(0, 25).join(', ') || 'none'));
      var hits = [];
      var nodes = document.querySelectorAll('button, [role="button"], span, div');
      for (var k = 0; k < nodes.length && hits.length < 8; k++) {
        var n = nodes[k];
        if (n.children.length > 0) continue;
        var tx = (n.textContent || '').trim();
        if (/^(Leave|Host|Co-host|Speaker|Listener|Listening)$/i.test(tx)) {
          var chain = [], p = n;
          for (var u = 0; u < 6 && p && p !== document.body; u++) {
            var idt = p.getAttribute('data-testid') || p.getAttribute('role') || p.getAttribute('aria-label') || '';
            chain.push(p.tagName.toLowerCase() + (idt ? '[' + idt.slice(0, 32) + ']' : ''));
            p = p.parentElement;
          }
          hits.push('"' + tx + '" -> ' + chain.join(' < '));
        }
      }
      out.push('keyword hits: ' + (hits.join(' | ') || 'none'));
    }
    scan.people.slice(0, 40).forEach(function (p, idx) {
      out.push('');
      var tbits = ownTextBits(p.tile).slice(0, 6).join(' | ');
      var svgs = p.tile.querySelectorAll('svg'), sinfo = [];
      for (var sv = 0; sv < svgs.length && sv < 4; sv++) {
        var sr = svgs[sv].getBoundingClientRect();
        sinfo.push('svg(' + Math.round(sr.width) + 'x' + Math.round(sr.height) + ',p=' + svgs[sv].querySelectorAll('path,rect,line,circle').length + ',col=' + getComputedStyle(svgs[sv]).color + ',a=' + runningAnimations(svgs[sv]) + ')');
      }
      var cols = [], tns = p.tile.querySelectorAll('div, span');
      for (var tn = 0; tn < tns.length && cols.length < 4; tn++) {
        var tcs = getComputedStyle(tns[tn]), tbg = parseRGB(tcs.backgroundColor), tbc = parseRGB(tcs.borderTopColor);
        if ((tbg && tbg.a > 0.1 && saturation(tbg) > 0.3) || (parseFloat(tcs.borderTopWidth) > 0 && tbc && tbc.a > 0.1 && saturation(tbc) > 0.3)) {
          var tr2 = tns[tn].getBoundingClientRect();
          cols.push(tns[tn].tagName.toLowerCase() + '(' + Math.round(tr2.width) + 'x' + Math.round(tr2.height) + ',bg=' + tcs.backgroundColor + ',bd=' + tcs.borderTopWidth + ' ' + tcs.borderTopColor + ')');
        }
      }
      out.push('#' + (idx + 1) + ' role=' + (p.role || '?') + ' section=' + (p.section || '-') + ' speaking=' + p.speaking + ' a=' + runningAnimations(p.tile) + ' [' + p.reasons.join(',') + '] txt="' + tbits + '"');
      if (sinfo.length) out.push('  svgs: ' + sinfo.join(' ; '));
      if (cols.length) out.push('  cols: ' + cols.join(' ; '));
      var chain = [], el = p.img;
      for (var d = 0; d < 6 && el && el !== scan.root; d++) { chain.push(describeEl(el)); el = el.parentElement; if (el === p.tile) { chain.push('TILE:' + describeEl(el)); } }
      out.push('  chain: ' + chain.join(' < '));
      var nodes = [p.tile].concat(Array.prototype.slice.call(p.tile.querySelectorAll('*'), 0, 25));
      nodes.forEach(function (n) {
        if (!(n.contains(p.img) || p.img.parentElement && p.img.parentElement.contains(n) || n === p.img)) return;
        var cs = getComputedStyle(n);
        var bits = [];
        if (cs.boxShadow && cs.boxShadow !== 'none') bits.push('shadow=' + cs.boxShadow.slice(0, 80));
        if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) bits.push('outline=' + cs.outlineWidth + ' ' + cs.outlineStyle + ' ' + cs.outlineColor);
        if (parseFloat(cs.borderTopWidth) > 0) bits.push('border=' + cs.borderTopWidth + ' ' + cs.borderTopStyle + ' ' + cs.borderTopColor);
        if (cs.animationName && cs.animationName !== 'none') bits.push('anim=' + cs.animationName);
        if (cs.transform && cs.transform !== 'none') bits.push('transform=' + cs.transform.slice(0, 40));
        if (bits.length) out.push('    ' + describeEl(n) + ' ' + bits.join(' '));
      });
      var svgs = p.tile.querySelectorAll('svg');
      if (svgs.length) out.push('  svgs: ' + svgs.length + ' bars=' + p.tile.querySelectorAll('svg rect, svg line').length);
      var texts = ownTextBits(p.tile).filter(function (t) { return ROLE_RE.test(t) || /speak|talk|mute/i.test(t); });
      if (texts.length) out.push('  role/status text: ' + texts.join(' | '));
    });
    return out.join('\n').replace(/[A-Za-z0-9_-]{32,}/g, '<redacted>');
  }
  function describeEl(el) {
    if (!el || !el.tagName) return '?';
    var s = el.tagName.toLowerCase();
    var tid = el.getAttribute && el.getAttribute('data-testid');
    if (tid) s += '[data-testid="' + tid.slice(0, 40) + '"]';
    var role = el.getAttribute && el.getAttribute('role');
    if (role) s += '[role="' + role + '"]';
    var aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) s += '[aria-label="' + aria.slice(0, 60).replace(/"/g, "'") + '"]';
    if (el.tagName === 'IMG') s += '[src*="' + (/default_profile/.test(el.src) ? 'default_profile' : 'profile_images') + '"]';
    return s;
  }

  // ================================================================== overlay UI
  var host = null, shadow = null, ui = {};
  var overlayOpen = false;
  var pollTimer = null, presenceTimer = null;
  var rafId = 0;

  var canvas, ctx, bg, bgCtx;
  var W = 0, H = 0, VH = 0, DPR = 1;
  var L = {};

  var state = {
    demo: false,          // user turned on Demo Fallback
    autoDemo: false,      // no participants found, showing demo cast
    anonymous: false,     // viewer is listening anonymously (emoji buttons greyed out)
    stage: [],            // person objects on stage
    crowd: [],
    crowdTotal: 0,
    reactions: [],
    nextAutoReact: 3,
    time: 0,
    found: false,
    detectedStage: 0,
    detectedCrowd: 0,
    speakingCount: 0,
    crowdSlots: [],
    reactByPerson: new Map(),
    mosh: 0,
    moshAngle: 0,
    moshShuffleTimer: 0,
    nextId: 1
  };
  var people = new Map(); // key -> person (kept across polls so images and talk timers survive)

  function makePerson(key, label, handle, src) {
    var p = {
      id: state.nextId++,
      key: key,
      handle: handle || '',
      label: label || handle || 'Guest',
      imgUrl: src || '',
      img: null,
      imgOk: false,
      hue: hashStr(key || label || 'x') % 360,
      phase: Math.random() * Math.PI * 2,
      x: 0, y: 0, homeX: 0, homeY: 0, placed: false, r: 20, scale: 1,
      hop: 0, excited: 0,
      moshRing: 0.30 + Math.random() * 0.68,
      moshOff: Math.random() * Math.PI * 2,
      role: '',
      detected: false,   // X says this person is speaking
      speaking: false,
      talkTime: 0,
      silence: 0,
      level: 0,
      seenAt: 0
    };
    loadImage(p);
    return p;
  }
  function loadImage(p) {
    p.imgOk = false; p.img = null;
    if (!p.imgUrl) return;
    var img = new Image();
    img.decoding = 'async';
    img.onload = function () { if (img.naturalWidth > 1) { p.img = img; p.imgOk = true; } };
    img.onerror = function () {
      // fall back to the original size once, then to gradient + initials
      if (/_200x200\./.test(p.imgUrl) && p.origUrl && p.origUrl !== p.imgUrl) { p.imgUrl = p.origUrl; loadImage(p); }
      else p.imgOk = false;
    };
    img.src = p.imgUrl;
  }
  function initials(p) {
    var s = (p.label || p.handle || '?').replace(/^@/, '');
    var parts = s.split(/[\s_]+/).filter(Boolean);
    var t = parts.length > 1 ? parts[0][0] + parts[1][0] : s.slice(0, 2);
    return t.toUpperCase();
  }

  var DEMO_STAGE = ['Host', 'Comet', 'Pickles'];
  var DEMO_CROWD = ['Mo', 'Ziggy', 'Bean', 'Nova', 'Tofu', 'Pip', 'Lulu', 'Gus', 'Dot', 'Rex', 'Mimi', 'Otis', 'Fig', 'Jojo'];
  var demoStage = null, demoCrowd = null;
  function ensureDemo() {
    if (!demoStage) {
      demoStage = DEMO_STAGE.map(function (n) { return makePerson('demo:' + n, n, '', ''); });
      demoCrowd = DEMO_CROWD.map(function (n) { return makePerson('demo:' + n, n, '', ''); });
    }
  }

  // ------------------------------------------------------------------ shadow UI
  function mkEl(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    }
    if (children) {
      children.forEach(function (ch) {
        if (typeof ch === 'string') node.appendChild(document.createTextNode(ch));
        else if (ch) node.appendChild(ch);
      });
    }
    return node;
  }

  function buildHost() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = 'xshtick-host';
    host.style.cssText = 'position:fixed!important;left:0!important;bottom:0!important;width:0!important;height:0!important;z-index:2147483646!important;pointer-events:none!important;';
    shadow = host.attachShadow({ mode: 'open' });
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    try { link.href = EXT.runtime.getURL('styles.css'); } catch (e) {}
    shadow.appendChild(link);

    var pillEl = mkEl('button', { 'class': 'pill-btn', id: 'pill', type: 'button', title: 'Open the Xshtick stage' }, [
      mkEl('span', { 'class': 'live' }),
      mkEl('span', null, ['🎭 Xshtick'])
    ]);
    var overlayEl = mkEl('div', { 'class': 'overlay', id: 'overlay', role: 'dialog', 'aria-label': 'Xshtick stage' }, [
      mkEl('canvas', { 'class': 'stage', id: 'canvas' }),
      mkEl('div', { 'class': 'topbar' }, [
        mkEl('div', { 'class': 'chip-pill' }, [
          mkEl('span', { 'class': 'dot', id: 'topDot' }),
          mkEl('span', { id: 'topStatus' }, ['Xshtick'])
        ]),
        mkEl('div', { 'class': 'chip-pill', id: 'topSpeaker' }, ['🎙 —'])
      ]),
      mkEl('button', { 'class': 'close-x', id: 'closeX', type: 'button', title: 'Close (Esc)' }, ['✕ Close']),
      mkEl('div', { 'class': 'counts-pill', id: 'counts' }, ['Stage 0 · Crowd 0'])
    ]);
    shadow.appendChild(pillEl);
    shadow.appendChild(overlayEl);
    (document.body || document.documentElement).appendChild(host);

    ui.pill = shadow.getElementById('pill');
    ui.overlay = shadow.getElementById('overlay');
    canvas = shadow.getElementById('canvas');
    ctx = canvas.getContext('2d');
    bg = document.createElement('canvas');
    bgCtx = bg.getContext('2d');

    ui.pill.addEventListener('click', function (e) { e.stopPropagation(); openOverlay(); });
    shadow.getElementById('closeX').addEventListener('click', closeOverlay);

    // Keep our own key presses from reaching X's keyboard shortcuts while the overlay is open.
    ['keydown', 'keyup', 'keypress'].forEach(function (type) {
      ui.overlay.addEventListener(type, function (e) { e.stopPropagation(); });
    });
  }

  // ------------------------------------------------------------------ open / close
  function openOverlay() {
    buildHost();
    if (overlayOpen) return;
    overlayOpen = true;
    ui.overlay.classList.add('open');
    ui.pill.classList.remove('show');
    resize();
    poll();
    pollTimer = setInterval(poll, POLL_MS);
    lastFrame = -Infinity;
    rafId = requestAnimationFrame(loop);
  }

  function closeOverlay() {
    if (!overlayOpen) return;
    overlayOpen = false;
    ui.overlay.classList.remove('open');
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    state.reactions.length = 0;
    state.reactByPerson.clear();
    state.crowdSlots.length = 0;
    state.mosh = 0;
    attachReactionObserver(null);
    updatePill();
  }

  // Escape closes. Capture phase so it works wherever focus is,
  // and we stop the event so X doesn't also react to it while our overlay is on top.
  window.addEventListener('keydown', function (e) {
    if (!overlayOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation();
      closeOverlay();
    }
  }, true);

  // ------------------------------------------------------------------ polling
  var lastScan = null;
  function poll() {
    if (!overlayOpen) return;
    var scan;
    try { scan = scanSpace(); } catch (e) { scan = { root: null, found: false, people: [], rolesSeen: false }; }
    lastScan = scan;
    applyScan(scan);
    if (DEBUG && host) {
      try { host.dataset.scan = JSON.stringify(window.__xshtick.scan()); host.dataset.state = JSON.stringify(window.__xshtick.state()); } catch (e) {}
    }
  }

  function personFor(d) {
    var p = people.get(d.key);
    if (!p) { p = makePerson(d.key, d.name, d.handle, d.src); p.origUrl = d.img ? (d.img.currentSrc || d.img.src) : ''; people.set(d.key, p); }
    if (d.name && d.name !== 'Guest') p.label = d.name;
    if (d.handle) p.handle = d.handle;
    if (d.src && d.src !== p.imgUrl && !p.imgOk) { p.imgUrl = d.src; p.origUrl = d.img ? (d.img.currentSrc || d.img.src) : d.src; loadImage(p); }
    p.role = d.role;
    return p;
  }

  var missedPolls = 0, hadLiveSpace = false;
  function applyScan(scan) {
    scan = scan || { found: false, people: [], rolesSeen: false };
    state.found = !!scan.found && scan.people.length > 0;
    if (!state.demo && !state.found && hadLiveSpace && missedPolls < 24) {
      missedPolls++;
      return;
    }
    if (state.demo || !state.found) {
      ensureDemo();
      state.autoDemo = !state.demo;
      state.stage = demoStage;
      state.crowd = demoCrowd;
      state.crowdTotal = demoCrowd.length;
      state.detectedStage = scan.people.length ? splitRoles(scan).stage.length : 0;
      state.detectedCrowd = 0;
      return;
    }
    missedPolls = 0;
    hadLiveSpace = true;
    state.autoDemo = false;
    var split = splitRoles(scan);
    var now = performance.now();
    state.stage = split.stage.map(function (d) {
      var p = personFor(d);
      p.detected = d.speaking;
      p.seenAt = now;
      return p;
    });
    state.crowd = split.crowd.map(function (d) { var p = personFor(d); p.detected = false; p.seenAt = now; return p; });
    state.crowdTotal = split.crowdTotal;
    state.detectedStage = state.stage.length;
    state.detectedCrowd = split.crowdTotal;
    attachReactionObserver(scan.root);
    detectTileReactions(scan);
    if (people.size > 600) {
      people.forEach(function (p, k) { if (now - p.seenAt > 600000) people.delete(k); });
    }
  }

  // ------------------------------------------------------------------ presence (pill)
  function updatePill() {
    buildHost();
    if (!host.isConnected) (document.body || document.documentElement).appendChild(host);
    var show = !overlayOpen && spaceIsPresent();
    ui.pill.classList.toggle('show', show);
  }
  function startPresence() {
    buildHost();
    updatePill();
    if (presenceTimer) clearInterval(presenceTimer);
    presenceTimer = setInterval(function () {
      if (document.hidden) return;
      try { updatePill(); } catch (e) {}
    }, PRESENCE_MS);
  }

  // ================================================================== layout + backdrop (from index.html)
  function resize() {
    if (!canvas) return;
    DPR = Math.min(window.devicePixelRatio || 1, 1.5);
    W = (ui.overlay && ui.overlay.clientWidth) ? ui.overlay.clientWidth : window.innerWidth;
    VH = (ui.overlay && ui.overlay.clientHeight) ? ui.overlay.clientHeight : window.innerHeight;
    H = VH;
    canvas.style.height = H + 'px';
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    bg.width = canvas.width; bg.height = canvas.height;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    bgCtx.setTransform(DPR, 0, 0, DPR, 0, 0);

    var portrait = H > W * 1.1;
    L.stageTop = H * (portrait ? 0.50 : 0.56);
    L.stageBack = H * (portrait ? 0.43 : 0.48);
    L.curtainW = Math.max(40, W * (portrait ? 0.10 : 0.13));
    L.trussY = H * 0.07;
    L.stageScale = Math.max(0.55, Math.min(1.35, Math.min(W / 1100, H / 680)));
    L.crowdScale = L.stageScale * 0.72;
    renderBackdrop();
  }

  function renderBackdrop() {
    var c = bgCtx;
    c.clearRect(0, 0, W, H);
    var wall = c.createLinearGradient(0, 0, 0, H);
    wall.addColorStop(0, '#1a0a1c');
    wall.addColorStop(0.55, '#2a0f22');
    wall.addColorStop(1, '#120710');
    c.fillStyle = wall;
    c.fillRect(0, 0, W, H);

    c.fillStyle = 'rgba(255, 190, 120, 0.035)';
    for (var px = L.curtainW; px < W - L.curtainW; px += 70) c.fillRect(px, L.trussY + 20, 2, L.stageBack - L.trussY);

    c.fillStyle = 'rgba(0,0,0,0.18)';
    roundRect(c, W * 0.22, L.stageBack - H * 0.30, W * 0.56, H * 0.26, 14);
    c.fill();

    var floor = c.createLinearGradient(0, L.stageBack, 0, L.stageTop + H * 0.05);
    floor.addColorStop(0, '#5a3418');
    floor.addColorStop(0.5, '#7a4a22');
    floor.addColorStop(1, '#4a2a12');
    c.fillStyle = floor;
    c.beginPath();
    c.moveTo(L.curtainW * 0.55, L.stageBack);
    c.lineTo(W - L.curtainW * 0.55, L.stageBack);
    c.lineTo(W - L.curtainW * 0.15, L.stageTop);
    c.lineTo(L.curtainW * 0.15, L.stageTop);
    c.closePath();
    c.fill();
    c.strokeStyle = 'rgba(0,0,0,0.18)';
    c.lineWidth = 1;
    for (var bx = L.curtainW * 0.3; bx < W - L.curtainW * 0.3; bx += 56) {
      c.beginPath(); c.moveTo(bx, L.stageBack); c.lineTo(bx - 6, L.stageTop); c.stroke();
    }

    var frontH = H * 0.045;
    var face = c.createLinearGradient(0, L.stageTop, 0, L.stageTop + frontH);
    face.addColorStop(0, '#3a1d0e');
    face.addColorStop(1, '#1e0e07');
    c.fillStyle = face;
    c.fillRect(L.curtainW * 0.15, L.stageTop, W - L.curtainW * 0.3, frontH);

    c.strokeStyle = '#e2b25a';
    c.lineWidth = 3;
    c.shadowColor = 'rgba(226,178,90,0.6)';
    c.shadowBlur = 8;
    c.beginPath();
    c.moveTo(L.curtainW * 0.15, L.stageTop + 1);
    c.lineTo(W - L.curtainW * 0.15, L.stageTop + 1);
    c.stroke();
    c.shadowBlur = 0;

    var aud = c.createLinearGradient(0, L.stageTop + frontH, 0, H);
    aud.addColorStop(0, '#1a0c14');
    aud.addColorStop(1, '#0a0509');
    c.fillStyle = aud;
    c.fillRect(0, L.stageTop + frontH, W, H);

    drawCurtain(c, 0, L.curtainW, false);
    drawCurtain(c, W - L.curtainW, L.curtainW, true);
    var val = c.createLinearGradient(0, 0, 0, H * 0.09);
    val.addColorStop(0, '#5a0d1c');
    val.addColorStop(1, '#8e1830');
    c.fillStyle = val;
    c.beginPath();
    c.moveTo(0, 0); c.lineTo(W, 0); c.lineTo(W, H * 0.045);
    for (var vx = W; vx > 0; vx -= 40) c.quadraticCurveTo(vx - 20, H * 0.095, vx - 40, H * 0.045);
    c.closePath();
    c.fill();

    c.fillStyle = '#2b2b30';
    c.fillRect(L.curtainW * 0.6, L.trussY, W - L.curtainW * 1.2, 7);
    c.fillStyle = '#44444c';
    c.fillRect(L.curtainW * 0.6, L.trussY, W - L.curtainW * 1.2, 2);
    c.strokeStyle = '#555';
    c.lineWidth = 1;
    for (var tx = L.curtainW * 0.6; tx < W - L.curtainW * 0.6 - 14; tx += 18) {
      c.beginPath(); c.moveTo(tx, L.trussY + 7); c.lineTo(tx + 14, L.trussY); c.stroke();
    }
    for (var k = 0; k < 5; k++) {
      var lx = W * (0.2 + 0.15 * k);
      c.fillStyle = '#1a1a1e';
      roundRect(c, lx - 11, L.trussY + 7, 22, 16, 4); c.fill();
      c.fillStyle = '#ffe1a8';
      c.fillRect(lx - 7, L.trussY + 21, 14, 3);
    }

  }

  function drawCurtain(c, x, w, right) {
    var g = c.createLinearGradient(x, 0, x + w, 0);
    if (!right) { g.addColorStop(0, '#4a0a18'); g.addColorStop(0.5, '#8c1730'); g.addColorStop(1, '#3c0814'); }
    else { g.addColorStop(0, '#3c0814'); g.addColorStop(0.5, '#8c1730'); g.addColorStop(1, '#4a0a18'); }
    c.fillStyle = g;
    c.fillRect(x, 0, w, L.stageTop + H * 0.05);
    var folds = 5;
    for (var i = 0; i < folds; i++) {
      var fx = x + (i + 0.5) * (w / folds);
      var fg = c.createLinearGradient(fx - w / folds / 2, 0, fx + w / folds / 2, 0);
      fg.addColorStop(0, 'rgba(0,0,0,0.35)');
      fg.addColorStop(0.5, 'rgba(255,120,140,0.12)');
      fg.addColorStop(1, 'rgba(0,0,0,0.35)');
      c.fillStyle = fg;
      c.fillRect(fx - w / folds / 2, 0, w / folds, L.stageTop + H * 0.05);
    }
    c.fillStyle = 'rgba(0,0,0,0.25)';
    c.beginPath();
    if (!right) { c.moveTo(x + w, L.stageTop * 0.55); c.quadraticCurveTo(x + w * 0.6, L.stageTop * 0.7, x + w, L.stageTop * 0.85); }
    else { c.moveTo(x, L.stageTop * 0.55); c.quadraticCurveTo(x + w * 0.4, L.stageTop * 0.7, x, L.stageTop * 0.85); }
    c.fill();
  }

  // ================================================================== update
  function demoLevel(t) {
    var phrase = Math.sin(t * 0.45) * 0.5 + 0.5;
    if (phrase < 0.18) return 0.005;
    var syl = Math.abs(Math.sin(t * 7.3)) * 0.6 + Math.abs(Math.sin(t * 3.1 + 1)) * 0.4;
    return 0.08 + syl * 0.32 * phrase;
  }
  // Speech-like wiggle for the ))) arcs (the extension reads X's speaking ring, not the audio itself).
  function voiceLevel(t, phase) {
    return 0.18 + 0.22 * Math.abs(Math.sin(t * 7.1 + phase)) + 0.12 * Math.abs(Math.sin(t * 3.3 + phase * 2));
  }

  var demoTurn = 0;
  function update(dt) {
    state.time += dt;
    var t = state.time;
    var demo = state.demo || state.autoDemo;
    var anySpeaking = false, levelSum = 0;

    if (demo && demoStage) {
      // demo: take turns, each turn long enough to show the arm waves if left alone
      demoTurn = Math.floor(t / 75) % demoStage.length;
    }

    for (var i = 0; i < state.stage.length; i++) {
      var p = state.stage[i];
      var want;
      if (demo) {
        want = (i === demoTurn) && demoLevel(t) > 0.02;
      } else {
        want = p.detected;
      }
      if (want) {
        p.talkTime += dt;
        p.silence = 0;
      } else {
        p.silence += dt;
        if (p.silence > BREATH_GRACE) p.talkTime = 0;
      }
      p.speaking = want;
      var target = want ? voiceLevel(t, p.phase) : 0;
      p.level += (target - p.level) * (target > p.level ? 0.55 : 0.18);
      if (want) { anySpeaking = true; levelSum = Math.max(levelSum, p.level); }
    }
    state.speakingCount = state.stage.filter(function (p) { return p.speaking; }).length;
    state.anySpeaking = anySpeaking;
    state.level = levelSum;
    updateReactions(dt, anySpeaking);
    updateCrowd(dt);
  }

  function waveState(p) {
    if (p.talkTime >= 60) return 2;
    if (p.talkTime >= 30) return 1;
    return 0;
  }

  function updateReactions(dt, voice) {
    var rs = state.reactions;
    for (var i = rs.length - 1; i >= 0; i--) {
      var r = rs[i];
      r.life += dt;
      r.y -= r.vy * dt;
      r.x += Math.sin(r.life * 3 + r.ph) * 18 * dt;
      if (r.life > r.max) rs.splice(i, 1);
    }
    if (state.demo || state.autoDemo) {
      state.nextAutoReact -= dt;
      if (state.nextAutoReact <= 0) {
        state.nextAutoReact = 2.5 + Math.random() * 4;
        if (voice && state.crowd.length && Math.random() < 0.8) spawnReaction(EMOJIS[Math.floor(Math.random() * EMOJIS.length)]);
      }
    }
  }

  function triggerCrowdReaction(p, isCrowd) {
    if (!p) return;
    state.reactByPerson.set(p.key, state.time);
    if (!isCrowd) return;
    p.excited = 2.6;
    p.hop = 1.0;
    // Reshuffle: move this person to a new spot in the crowd so neighbors scoot over!
    var slots = state.crowdSlots;
    var n = slots.length;
    if (n > 1) {
      var oldIdx = slots.indexOf(p.key);
      if (oldIdx !== -1) {
        var step = 2 + Math.floor(Math.random() * Math.min(6, n - 1));
        var dir = Math.random() < 0.5 ? -1 : 1;
        var newIdx = oldIdx + dir * step;
        if (newIdx < 0 || newIdx >= n) newIdx = oldIdx - dir * step;
        newIdx = Math.max(0, Math.min(n - 1, newIdx));
        if (newIdx === oldIdx) newIdx = (oldIdx + 1) % n;
        slots.splice(oldIdx, 1);
        slots.splice(newIdx, 0, p.key);
      }
    }
  }

  function spawnReactionForPerson(emoji, key) {
    if (state.reactions.length > 40) state.reactions.shift();
    var p = null, isCrowd = false;
    for (var i = 0; i < state.stage.length; i++) { if (state.stage[i].key === key) { p = state.stage[i]; break; } }
    if (!p) {
      for (var j = 0; j < state.crowd.length; j++) { if (state.crowd[j].key === key) { p = state.crowd[j]; isCrowd = true; break; } }
    }
    if (p && p.x && p.y) {
      triggerCrowdReaction(p, isCrowd);
      state.reactions.push({ emoji: emoji, x: p.x, y: p.y - p.r * 3.2, vy: 44 + Math.random() * 26, life: 0, max: 2.8 + Math.random() * 0.8, ph: Math.random() * 6 });
      return;
    }
    spawnReaction(emoji);
  }

  function spawnReaction(emoji, fromIndex) {
    if (state.reactions.length > 40) state.reactions.shift();
    var n = state.crowd.length;
    var idx = fromIndex != null ? fromIndex : Math.floor(Math.random() * Math.max(1, n));
    var p = n ? state.crowd[idx % n] : null;
    if (p) triggerCrowdReaction(p, true);
    var x = p ? p.x : W * (0.2 + Math.random() * 0.6);
    var y = p ? p.y - p.r * 3 : H * 0.85;
    state.reactions.push({ emoji: emoji, x: x, y: y, vy: 40 + Math.random() * 30, life: 0, max: 2.6 + Math.random(), ph: Math.random() * 6 });
  }

  function updateCrowd(dt) {
    // Count unique people who reacted in the last 8 seconds so one spammer only wanders
    // around reshuffling seats, while 3+ unique people set off the swirling moshpit!
    var now = state.time;
    var unique = 0;
    state.reactByPerson.forEach(function (ts, key) {
      if (now - ts <= 8.0) unique++;
      else state.reactByPerson.delete(key);
    });
    var moshTarget = unique < 3 ? 0 : unique === 3 ? 0.42 : unique === 4 ? 0.72 : Math.min(1, 0.85 + (unique - 5) * 0.08);
    var rate = moshTarget > state.mosh ? 1.4 : 0.35;
    state.mosh += (moshTarget - state.mosh) * Math.min(1, dt * rate);
    if (state.mosh < 0.005 && moshTarget === 0) state.mosh = 0;

    if (state.mosh > 0.01) {
      state.moshAngle += dt * (1.4 + state.mosh * 4.4);
    }
    if (state.mosh > 0.35 && state.crowdSlots.length > 2) {
      state.moshShuffleTimer += dt;
      if (state.moshShuffleTimer >= 1.8) {
        state.moshShuffleTimer = 0;
        var shift = state.crowdSlots.shift();
        state.crowdSlots.push(shift);
      }
    } else {
      state.moshShuffleTimer = 0;
    }

    var n = state.crowd.length;
    if (!n || !W || !H) return;
    var top = L.stageTop + H * 0.045;
    var avail = H - top;
    var usableW = W * 0.90;
    var pitCx = W * 0.5;
    var pitCy = top + avail * 0.62;
    var pitRx = usableW * 0.42;
    var pitRy = avail * 0.34;
    var follow = 1 - Math.exp(-dt * (state.mosh > 0.2 ? 6.5 : 4.5));

    for (var i = 0; i < n; i++) {
      var p = state.crowd[i];
      if (p.hop > 0) p.hop = Math.max(0, p.hop - dt * 1.7);
      if (p.excited > 0) p.excited = Math.max(0, p.excited - dt);
      var tx = p.homeX || p.x;
      var ty = p.homeY || p.y;
      if (state.mosh > 0.01) {
        var ang = state.moshAngle * (0.75 + 0.45 * (1 - p.moshRing)) + p.moshOff;
        var pulse = 1 + 0.12 * Math.sin(now * 5.5 + p.phase);
        var mx = pitCx + Math.cos(ang) * pitRx * p.moshRing * pulse;
        var my = pitCy + Math.sin(ang) * pitRy * p.moshRing * pulse;
        tx = tx + (mx - tx) * state.mosh;
        ty = ty + (my - ty) * state.mosh;
      }
      if (!p.placed) {
        p.x = tx; p.y = ty; p.placed = true;
      } else {
        p.x += (tx - p.x) * follow;
        p.y += (ty - p.y) * follow;
      }
    }
  }

  // ================================================================== drawing (from index.html)
  function placeStage() {
    var n = state.stage.length;
    var left = L.curtainW + W * 0.06, right = W - L.curtainW - W * 0.06;
    for (var i = 0; i < n; i++) {
      var p = state.stage[i];
      p.x = n === 1 ? W / 2 : left + (right - left) * (i + 0.5) / n;
      p.y = L.stageTop - 8 * L.stageScale;
      p.scale = L.stageScale * (n > 8 ? 0.7 : n > 6 ? 0.8 : n > 4 ? 0.9 : 1);
      p.r = 26 * p.scale;
    }
  }

  function placeCrowd() {
    var n = state.crowd.length;
    if (!n) { state.crowdSlots.length = 0; return; }
    // Sync persistent seat order with current crowd members
    var present = new Set();
    for (var k = 0; k < n; k++) present.add(state.crowd[k].key);
    var slots = [];
    var seen = new Set();
    for (var s = 0; s < state.crowdSlots.length; s++) {
      var sk = state.crowdSlots[s];
      if (present.has(sk) && !seen.has(sk)) { slots.push(sk); seen.add(sk); }
    }
    for (var a = 0; a < n; a++) {
      var ak = state.crowd[a].key;
      if (!seen.has(ak)) { slots.push(ak); seen.add(ak); }
    }
    state.crowdSlots = slots;
    var indexOfKey = new Map();
    for (var m = 0; m < slots.length; m++) indexOfKey.set(slots[m], m);

    var rows = n > 42 ? 4 : n > 24 ? 3 : n > 8 ? 2 : 1;
    var perRow = Math.ceil(n / rows);
    var top = L.stageTop + H * 0.045;
    var avail = H - top;
    var margin = W * 0.05;
    var usableW = W - margin * 2;
    var rowZoom = rows >= 4 ? 0.72 : rows === 3 ? 0.82 : 1.0;
    for (var i = 0; i < n; i++) {
      var p = state.crowd[i];
      var slot = indexOfKey.get(p.key);
      if (slot == null) slot = i;
      var row = Math.min(rows - 1, Math.floor(slot / perRow));
      var j = slot - row * perRow;
      var count = Math.min(perRow, n - row * perRow);
      var depthT = rows === 1 ? 1 : row / (rows - 1); // 0 = back row, 1 = front row
      var maxRByWidth = (usableW / Math.max(count, 1)) * 0.36;
      var sc = L.crowdScale * rowZoom * (0.76 + 0.24 * depthT);
      p.r = Math.min(22 * sc, Math.max(10, maxRByWidth));
      p.scale = p.r / 22;
      // Slight theater-style stagger on alternating rows
      var stagger = (rows > 1 && row % 2 === 1) ? 0.22 : 0;
      p.homeX = margin + usableW * ((j + 0.5 + stagger) / (count + (stagger ? 0.44 : 0)));
      p.homeY = rows === 1 ? top + avail * 0.88 : top + avail * (0.34 + 0.61 * depthT);
      p.row = row;
      if (!p.placed) {
        p.x = p.homeX;
        p.y = p.homeY;
        p.placed = true;
      }
    }
  }

  function draw() {
    ctx.drawImage(bg, 0, 0, W, H);
    placeStage();
    placeCrowd();
    drawEqualizer();
    drawSpotlights();
    drawMoshFloor();
    var i;
    var crowdSorted = state.crowd.slice().sort(function (a, b) { return a.y - b.y; });
    for (i = 0; i < crowdSorted.length; i++) drawCrowdFigure(crowdSorted[i]);
    for (i = 0; i < state.stage.length; i++) drawStageFigure(state.stage[i]);
    drawReactions();
  }

  var EQ_N = 28;
  var eqVals = new Float32Array(EQ_N);
  var audioCtx = null, analyser = null, freqData = null, tappedMedia = null, lastAudioTry = 0, realAudioSeen = false, lastRealAudioAt = 0;

  function ensureAudioTap() {
    var now = performance.now();
    if (analyser && tappedMedia && tappedMedia.isConnected && !tappedMedia.paused && !tappedMedia.muted) {
      if (audioCtx && audioCtx.state === 'suspended') { try { audioCtx.resume(); } catch (e) {} }
      return;
    }
    if (now - lastAudioTry < 1500) return;
    lastAudioTry = now;
    // Prefer <audio> elements (X Spaces plays through <audio>) over feed <video>s, and skip muted elements.
    var audios = Array.prototype.slice.call(document.querySelectorAll('audio'));
    var videos = Array.prototype.slice.call(document.querySelectorAll('video'));
    var els = audios.concat(videos);
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el === tappedMedia && el.paused) continue;
      if (el.paused && !el.srcObject) continue;
      if (el.muted || el.volume === 0) continue;
      try {
        var stream = null;
        if (el.srcObject && el.srcObject.getAudioTracks && el.srcObject.getAudioTracks().length) {
          stream = el.srcObject;
        } else if (typeof el.captureStream === 'function') {
          stream = el.captureStream();
        } else if (typeof el.mozCaptureStream === 'function') {
          stream = el.mozCaptureStream();
        }
        if (!stream) continue;
        if (stream.getAudioTracks && stream.getAudioTracks().length === 0) continue;
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        if (!audioCtx) audioCtx = new AC();
        if (audioCtx.state === 'suspended') audioCtx.resume();
        var src = audioCtx.createMediaStreamSource(stream);
        var an = audioCtx.createAnalyser();
        an.fftSize = 128;
        an.smoothingTimeConstant = 0.72;
        src.connect(an);
        analyser = an;
        freqData = new Uint8Array(an.frequencyBinCount);
        tappedMedia = el;
        lastRealAudioAt = now;
        return;
      } catch (e) {}
    }
  }

  function drawEqualizer() {
    ensureAudioTap();
    var useReal = false;
    var now = performance.now();
    if (analyser && freqData) {
      analyser.getByteFrequencyData(freqData);
      var sum = 0;
      for (var k = 0; k < freqData.length; k++) sum += freqData[k];
      if (sum > 12) {
        realAudioSeen = true;
        lastRealAudioAt = now;
        useReal = true;
      } else if (realAudioSeen && (now - lastRealAudioAt) < 4000) {
        useReal = true;
      } else if ((now - lastRealAudioAt) >= 4000) {
        // Stale or switched Space audio element: drop it so ensureAudioTap() latches onto the active Space.
        analyser = null;
        freqData = null;
        tappedMedia = null;
        realAudioSeen = false;
      }
    }
    var x0 = W * 0.23, wTot = W * 0.54;
    var base = L.stageBack - 4;
    var maxH = H * 0.22;
    var bw = wTot / EQ_N;
    for (var i = 0; i < EQ_N; i++) {
      var v;
      if (useReal) {
        var bin = Math.min(freqData.length - 1, Math.floor((i / EQ_N) * (freqData.length * 0.72)) + 1);
        v = Math.pow(freqData[bin] / 255, 0.85);
      } else {
        v = (0.25 + 0.75 * Math.abs(Math.sin(state.time * (1.5 + i * 0.13) + i))) * Math.min(1, state.level * 3.2);
      }
      eqVals[i] += (v - eqVals[i]) * (useReal ? 0.5 : 0.35);
      var h = Math.max(2, eqVals[i] * maxH);
      ctx.fillStyle = useReal
        ? 'rgba(255, 196, 110,' + (0.14 + 0.38 * eqVals[i]).toFixed(3) + ')'
        : 'rgba(226, 140, 90,' + (0.10 + 0.22 * eqVals[i]).toFixed(3) + ')';
      ctx.fillRect(x0 + i * bw + 2, base - h, bw - 4, h);
    }
  }

  function drawSpotlights() {
    for (var i = 0; i < state.stage.length; i++) {
      var p = state.stage[i];
      if (p.speaking || p.talkTime > 0) drawSpotlight(p);
    }
  }
  function drawSpotlight(p) {
    var sx = p.x, sy = L.trussY + 22;
    var bright = 0.10 + Math.min(1, p.level * 2.5) * (p.speaking ? 0.22 : 0.08);
    var spread = 70 * p.scale + 30;
    var g = ctx.createLinearGradient(0, sy, 0, p.y);
    g.addColorStop(0, 'rgba(255, 220, 160,' + (bright * 1.3).toFixed(3) + ')');
    g.addColorStop(1, 'rgba(255, 200, 130,' + (bright * 0.35).toFixed(3) + ')');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(sx - 12, sy);
    ctx.lineTo(sx + 12, sy);
    ctx.lineTo(p.x + spread, p.y + 4);
    ctx.lineTo(p.x - spread, p.y + 4);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = 'rgba(255, 215, 150,' + (bright * 0.9).toFixed(3) + ')';
    ctx.beginPath();
    ctx.ellipse(p.x, p.y + 2, spread, 12 * p.scale, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawHead(p, cx, cy, r, ring) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    if (p.imgOk && p.img) {
      var iw = p.img.naturalWidth, ih = p.img.naturalHeight;
      var s = Math.max((r * 2) / iw, (r * 2) / ih);
      ctx.drawImage(p.img, cx - iw * s / 2, cy - ih * s / 2, iw * s, ih * s);
    } else {
      var g = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
      g.addColorStop(0, 'hsl(' + p.hue + ', 75%, 58%)');
      g.addColorStop(1, 'hsl(' + ((p.hue + 50) % 360) + ', 70%, 38%)');
      ctx.fillStyle = g;
      ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.font = '700 ' + Math.round(r * 0.85) + 'px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(initials(p), cx, cy + r * 0.04);
    }
    ctx.restore();
    ctx.lineWidth = ring ? 3 : 2;
    ctx.strokeStyle = ring ? '#ffd36b' : 'rgba(255, 240, 220, 0.75)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  function drawArms(cx, shY, s, t, talking, wave, limb) {
    var upper = 19 * s, fore = 21 * s;
    ctx.strokeStyle = limb;
    ctx.lineWidth = 3.2 * s;
    ctx.lineCap = 'round';
    function arm(side, ua, fa) {
      var ex = cx + side * Math.sin(ua) * upper, ey = shY + Math.cos(ua) * upper;
      var hx = ex + side * Math.sin(fa) * fore, hy = ey + Math.cos(fa) * fore;
      ctx.beginPath();
      ctx.moveTo(cx, shY); ctx.lineTo(ex, ey); ctx.lineTo(hx, hy);
      ctx.stroke();
      if (wave >= 1) {
        ctx.fillStyle = limb;
        ctx.beginPath(); ctx.arc(hx, hy, 2.6 * s, 0, Math.PI * 2); ctx.fill();
      }
    }
    var gesture = talking ? Math.sin(t * 5) * 0.25 : Math.sin(t * 1.2) * 0.05;
    var lUA = 0.5, lFA = 0.15 + gesture * 0.3;
    var rUA = 0.45, rFA = 0.2 + gesture;
    if (wave >= 1) { rUA = 1.35; rFA = 2.95 + Math.sin(t * 10) * 0.38; }
    if (wave >= 2) { lUA = 1.35; lFA = 2.95 + Math.sin(t * 11 + 1) * 0.42; }
    arm(-1, lUA, lFA);
    arm(1, rUA, rFA);
  }

  function drawStageFigure(p) {
    var s = p.scale, r = p.r;
    var t = state.time + p.phase;
    var talking = p.speaking;
    var active = p.speaking || p.talkTime > 0;
    var wave = active ? waveState(p) : 0;
    var bob = Math.sin(t * 1.6) * 1.5 * s + (talking ? Math.sin(t * 9) * 2.2 * s : 0);

    var feetY = p.y;
    var hipY = feetY - 46 * s + bob * 0.4;
    var shoulderY = hipY - 40 * s;
    var headCy = shoulderY - r - 4 * s + bob;
    var cx = p.x;

    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.beginPath();
    ctx.ellipse(cx, feetY + 2, 26 * s, 6 * s, 0, 0, Math.PI * 2);
    ctx.fill();

    var mx = cx + 40 * s;
    ctx.strokeStyle = '#9a9aa4';
    ctx.lineWidth = 2 * s;
    ctx.beginPath(); ctx.moveTo(mx, feetY); ctx.lineTo(mx, headCy + r * 0.6); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(mx - 9 * s, feetY); ctx.lineTo(mx + 9 * s, feetY); ctx.stroke();
    ctx.fillStyle = talking ? '#ffd36b' : '#55555e';
    ctx.beginPath(); ctx.ellipse(mx, headCy + r * 0.45, 4.5 * s, 7 * s, 0, 0, Math.PI * 2); ctx.fill();

    var limb = active ? '#fff1dc' : '#e6d6c4';
    ctx.strokeStyle = limb;
    ctx.lineWidth = 3.2 * s;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx, hipY); ctx.lineTo(cx - 14 * s, feetY);
    ctx.moveTo(cx, hipY); ctx.lineTo(cx + 14 * s, feetY);
    ctx.moveTo(cx, hipY); ctx.lineTo(cx, shoulderY + bob * 0.5);
    ctx.stroke();

    var shY = shoulderY + 6 * s + bob * 0.5;
    drawArms(cx, shY, s, t, talking, wave, limb);
    drawHead(p, cx, headCy, r, active);
    drawArms(cx, shY, s, t, talking, wave, limb);

    if (talking) drawSpeechArcs(p, mx, headCy + r * 0.45, r, s);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    var nameFont = Math.round(13 * Math.max(0.8, s));
    ctx.font = '600 ' + nameFont + 'px system-ui, sans-serif';
    var label = p.handle ? '@' + p.handle : p.label;
    if (label.length > 16) label = label.slice(0, 15) + '…';
    // Sit cleanly below the gold stage-edge trim line on the dark stage front.
    var labelY = Math.max(feetY + 14, L.stageTop + 8);
    var lw = ctx.measureText(label).width + 12;
    ctx.fillStyle = 'rgba(12, 6, 10, 0.65)';
    roundRect(ctx, cx - lw / 2, labelY - 2, lw, nameFont + 5, 6);
    ctx.fill();
    ctx.fillStyle = active ? '#ffe2a0' : 'rgba(245, 232, 218, 0.92)';
    ctx.fillText(label, cx, labelY);
    if (p.role === 'host' || p.role === 'cohost') {
      ctx.font = '500 ' + Math.round(11 * Math.max(0.8, s)) + 'px system-ui, sans-serif';
      ctx.fillStyle = 'rgba(226, 178, 90, 0.9)';
      ctx.fillText(p.role === 'host' ? 'Host' : 'Co-host', cx, labelY + nameFont + 5);
    }
    if (active) {
      var ws = wave === 2 ? 'both arms!' : wave === 1 ? '1 arm' : (talking ? 'talking' : 'breath');
      var txt = fmtTime(p.talkTime) + ' · ' + ws;
      ctx.font = '700 ' + Math.round(12 * Math.max(0.8, s)) + 'px system-ui, sans-serif';
      var tw = ctx.measureText(txt).width + 14;
      var ly = headCy - r - 26;
      ctx.fillStyle = 'rgba(10, 6, 12, 0.7)';
      roundRect(ctx, cx - tw / 2, ly, tw, 19, 9); ctx.fill();
      ctx.strokeStyle = 'rgba(226,178,90,0.6)'; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = wave === 2 ? '#ff9a6b' : '#ffd98a';
      ctx.fillText(txt, cx, ly + 3);
    }
    p.headCy = headCy;
  }

  function drawSpeechArcs(p, mx, my, r, s) {
    var lvl = Math.min(1, p.level * 2.6 + 0.2);
    // Warm glow behind the active microphone capsule
    ctx.fillStyle = 'rgba(255, 211, 107,' + (0.28 + 0.25 * lvl).toFixed(3) + ')';
    ctx.beginPath();
    ctx.arc(mx, my, (10 + 4 * lvl) * s, 0, Math.PI * 2);
    ctx.fill();
    // Radiate ((( and ))) arcs out from both sides of the microphone
    ctx.lineCap = 'round';
    for (var i = 0; i < 3; i++) {
      var pulse = (state.time * 2.4 + i * 0.33) % 1;
      var rad = (10 + i * 8) * s + lvl * 8 * s + pulse * 6 * s;
      var alpha = (0.98 - i * 0.22) * (0.6 + 0.4 * lvl) * (1 - pulse * 0.45);
      ctx.strokeStyle = 'rgba(255, 226, 150,' + alpha.toFixed(3) + ')';
      ctx.lineWidth = (3.2 - i * 0.5) * s + lvl * 1.1;
      ctx.beginPath();
      ctx.arc(mx, my, rad, -Math.PI * 0.30, Math.PI * 0.30);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(mx, my, rad, Math.PI - Math.PI * 0.30, Math.PI + Math.PI * 0.30);
      ctx.stroke();
    }
  }

  function drawMoshFloor() {
    if (state.mosh <= 0.12) return;
    var top = L.stageTop + H * 0.045;
    var avail = H - top;
    var cx = W * 0.5, cy = top + avail * 0.62;
    var rx = W * 0.39, ry = avail * 0.33;
    ctx.save();
    ctx.lineCap = 'round';
    for (var i = 0; i < 3; i++) {
      var frac = 0.42 + i * 0.27;
      var a0 = state.moshAngle * (1.2 - i * 0.2) + i * 2.1;
      ctx.strokeStyle = i % 2 === 0
        ? 'rgba(226, 178, 90,' + (state.mosh * (0.28 - i * 0.05)).toFixed(3) + ')'
        : 'rgba(176, 108, 224,' + (state.mosh * 0.24).toFixed(3) + ')';
      ctx.lineWidth = 2.5 + state.mosh * 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * frac, ry * frac, 0, a0, a0 + Math.PI * 1.15);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawCrowdFigure(p) {
    var s = p.scale, r = p.r;
    var t = state.time + p.phase;
    var groove = Math.min(1, state.level * 3);
    var hype = Math.min(1.4, groove + (p.excited > 0 ? 0.65 : 0) + state.mosh * 0.95);
    var jump = p.hop > 0 ? Math.sin(p.hop * Math.PI) * 20 * s : 0;
    var moshBounce = state.mosh > 0.05 ? Math.abs(Math.sin(t * 7.5)) * 7 * state.mosh * s : 0;
    var lift = jump + moshBounce;
    var bob = Math.sin(t * (2 + hype * 4.5)) * (1 + hype * 3.5) * s;
    var groundY = p.y;
    var feetY = groundY - lift;
    var hipY = feetY - 30 * s;
    var shoulderY = hipY - 26 * s;
    var headCy = shoulderY - r - 3 * s + bob;
    var cx = p.x + Math.sin(t * (1.3 + state.mosh * 3)) * hype * 2.4 * s;

    ctx.fillStyle = 'rgba(0,0,0,' + (0.3 * Math.max(0.35, 1 - lift / (32 * s))).toFixed(2) + ')';
    ctx.beginPath(); ctx.ellipse(p.x, groundY + 2, 16 * s, 4 * s, 0, 0, Math.PI * 2); ctx.fill();

    ctx.strokeStyle = (p.excited > 0 || state.mosh > 0.35) ? '#ffe2b0' : '#cdbfb2';
    ctx.lineWidth = 2.4 * s;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx, hipY); ctx.lineTo(cx - 9 * s, feetY);
    ctx.moveTo(cx, hipY); ctx.lineTo(cx + 9 * s, feetY);
    ctx.moveTo(cx, hipY); ctx.lineTo(cx, shoulderY + bob * 0.5);
    var shY = shoulderY + 4 * s + bob * 0.5;
    var raise = Math.min(2.2, hype * 1.15 + (p.hop > 0 ? 0.9 : 0));
    var sway = Math.sin(t * (3 + state.mosh * 5)) * (0.25 + state.mosh * 0.5) * hype;
    ctx.moveTo(cx, shY); ctx.lineTo(cx - 18 * s * Math.sin(0.5 + raise) - sway * 6, shY + 18 * s * Math.cos(0.5 + raise));
    ctx.moveTo(cx, shY); ctx.lineTo(cx + 18 * s * Math.sin(0.5 + raise) + sway * 6, shY + 18 * s * Math.cos(0.5 + raise));
    ctx.stroke();

    drawHead(p, cx, headCy, r, false);
  }

  function drawReactions() {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (var i = 0; i < state.reactions.length; i++) {
      var r = state.reactions[i];
      var a = Math.max(0, 1 - r.life / r.max);
      ctx.globalAlpha = a;
      ctx.font = Math.round(22 + r.life * 6) + 'px system-ui, "Apple Color Emoji", "Noto Color Emoji", sans-serif';
      ctx.fillText(r.emoji, r.x, r.y);
    }
    ctx.globalAlpha = 1;
  }

  // ================================================================== loop (30 fps cap)
  var lastFrame = -Infinity, fpsCount = 0, fpsLast = 0, hudTick = 0;
  function loop(now) {
    if (!overlayOpen) { rafId = 0; return; }
    rafId = requestAnimationFrame(loop);
    var elapsed = now - lastFrame;
    if (elapsed < FRAME_MS - 1.5) return;
    var dt = Math.min(0.1, isFinite(lastFrame) ? elapsed / 1000 : FRAME_MS / 1000);
    lastFrame = now;
    update(dt);
    draw();
    if ((hudTick++ % 6) === 0) updateHud();
    fpsCount++;
    if (now - fpsLast >= 1000) { host.dataset.fps = String(Math.round(fpsCount * 1000 / (now - fpsLast))); fpsCount = 0; fpsLast = now; }
  }

  function updateHud() {
    var demo = state.demo || state.autoDemo;
    var status, dot;
    if (demo) { status = state.demo ? 'Demo Fallback' : 'Demo (no Space participants found)'; dot = ' dot demo'; }
    else { status = 'Live from X Space'; dot = state.speakingCount ? ' dot on' : ' dot'; }
    shadow.getElementById('topStatus').textContent = status;
    shadow.getElementById('topDot').className = 'dot' + dot;
    var sp = state.stage.filter(function (p) { return p.speaking; });
    shadow.getElementById('topSpeaker').textContent = '🎙 ' + (sp.length ? sp.map(function (p) { return p.handle ? '@' + p.handle : p.label; }).slice(0, 3).join(', ') : '—');
    shadow.getElementById('counts').textContent = demo
      ? 'Demo cast · Stage ' + state.stage.length + ' · Crowd ' + state.crowd.length
      : 'Stage ' + state.detectedStage + ' · Crowd ' + state.detectedCrowd + (state.detectedCrowd > state.crowd.length ? ' (showing ' + state.crowd.length + ')' : '') + ' · Talking ' + state.speakingCount;
  }

  var resizeTimer = null;
  window.addEventListener('resize', function () {
    if (!overlayOpen) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resize, 80);
  });

  // Debug/testing hook (read-only snapshot).
  Object.defineProperty(window, '__xshtick', {
    value: {
      scan: function () { var s = scanSpace(); var sp = splitRoles(s); return { found: s.found, rolesSeen: s.rolesSeen, people: s.people.map(function (p) { return { name: p.name, handle: p.handle, role: p.role, speaking: p.speaking, reasons: p.reasons, src: p.src }; }), stage: sp.stage.map(function (p) { return p.name; }), crowd: sp.crowd.map(function (p) { return p.name; }) }; },
      diagnostic: buildDiagnostic,
      state: function () { return { open: overlayOpen, demo: state.demo, autoDemo: state.autoDemo, stage: state.stage.map(function (p) { return { label: p.label, speaking: p.speaking, detected: p.detected, talkTime: Math.round(p.talkTime), imgOk: p.imgOk }; }), crowd: state.crowd.length, fps: host ? host.dataset.fps : null }; },
      open: openOverlay,
      close: closeOverlay
    },
    configurable: false
  });

  if (document.body) startPresence();
  else document.addEventListener('DOMContentLoaded', startPresence, { once: true });
})();
