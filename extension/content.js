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
  var MAX_STAGE = 13;
  var MAX_CROWD = 60;
  var VADER_TALK_SEC = 120;      // 2+ min continuous rant earns the Dark Helmet
  var GOLD_VADER_TALK_SEC = 240; // 4+ min upgrades it to the Golden Dark Helmet
  var VADER_HOLD_SEC = 60;       // keep the helmet on for 1 min after they stop
  var SLEEP_SILENCE_SEC = 600;   // 10 min silent on stage -> drifting Zzz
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

  var NAME_FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, "Twemoji Mozilla", "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  var graphemeSeg = (typeof Intl !== 'undefined' && Intl.Segmenter) ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

  function cleanSurrogates(s) {
    if (!s) return '';
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF) {
        if (i + 1 < s.length) {
          var n = s.charCodeAt(i + 1);
          if (n >= 0xDC00 && n <= 0xDFFF) { out += s[i] + s[i + 1]; i++; }
        }
      } else if (c >= 0xDC00 && c <= 0xDFFF) {
        // drop lone low surrogate
      } else {
        out += s[i];
      }
    }
    return out;
  }

  function truncateGraphemes(str, max) {
    str = cleanSurrogates(str);
    if (!str) return '';
    if (graphemeSeg) {
      var segs = [];
      for (var item of graphemeSeg.segment(str)) {
        segs.push(item.segment);
        if (segs.length > max) return segs.slice(0, max - 1).join('') + '…';
      }
      return str;
    }
    var arr = Array.from(str);
    return arr.length > max ? arr.slice(0, max - 1).join('') + '…' : str;
  }

  // Extract inline text including Twemoji <img alt="🔥"> children inside a name/bio element.
  function inlineTextWithEmojis(el) {
    var out = '';
    for (var i = 0; i < el.childNodes.length; i++) {
      var ch = el.childNodes[i];
      if (ch.nodeType === 3) {
        out += ch.nodeValue || '';
      } else if (ch.nodeType === 1) {
        if (ch.tagName === 'IMG') {
          var src = ch.getAttribute('src') || '';
          var alt = ch.getAttribute('alt') || '';
          if (alt && (/\/emoji\/|twemoji/i.test(src) || alt.length <= 6)) out += alt;
        } else if (ch.tagName === 'SPAN' || ch.tagName === 'B' || ch.tagName === 'STRONG' || ch.tagName === 'EM') {
          out += inlineTextWithEmojis(ch);
        }
      }
    }
    return cleanSurrogates(out.replace(/\s+/g, ' ').trim());
  }

  function ownTextBits(el) {
    var bits = [];
    var seen = new Set();
    var nodes = el.querySelectorAll('span, div, p');
    for (var i = 0; i < nodes.length && i < 100; i++) {
      var n = nodes[i];
      var hasNonEmojiEl = false;
      for (var c = 0; c < n.children.length; c++) {
        var kid = n.children[c];
        if (kid.tagName === 'IMG' && /\/emoji\/|twemoji/i.test(kid.getAttribute('src') || '')) continue;
        hasNonEmojiEl = true;
        break;
      }
      if (hasNonEmojiEl) continue;
      var t = inlineTextWithEmojis(n);
      if (t && !seen.has(t)) { seen.add(t); bits.push(t); }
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
    var alt = cleanSurrogates((img.getAttribute('alt') || '').trim());
    var all = ownTextBits(tile);
    var bits = all.filter(function (t) { return !ROLE_RE.test(t) && !/^@/.test(t) && t.length < 60; });
    var handle = '';
    for (var i = 0; i < all.length; i++) { var m = /^@([A-Za-z0-9_]{1,15})$/.exec(all[i]); if (m) { handle = m[1]; break; } }
    if (!handle) {
      var lab = (tile.getAttribute('aria-label') || '') + ' ' + (img.getAttribute('aria-label') || '');
      var hm = /@([A-Za-z0-9_]{1,15})/.exec(lab);
      if (hm) handle = hm[1];
    }
    if (!handle) {
      var link = tile.querySelector('a[href^="/"]');
      if (link) {
        var href = link.getAttribute('href') || '';
        var lm = /^\/([A-Za-z0-9_]{1,15})(?:[/?#]|$)/.exec(href);
        if (lm && !/^(i|home|explore|notifications|messages|search|settings|compose|hashtag)$/i.test(lm[1])) handle = lm[1];
      }
    }
    var name = bits[0] || (alt && !/^avatar$/i.test(alt) ? alt : '') || handle || 'Guest';
    var bio = '';
    for (var b = 0; b < all.length; b++) {
      var s = all[b];
      if (s === name || ROLE_RE.test(s) || /^@/.test(s) || /^\d+$/.test(s) || s.length < 8) continue;
      if (/^(Follow|Following|Mute|Unmute|Remove|Speaker|Listener|Host|Co-?host|Speaking|Talking)$/i.test(s)) continue;
      bio = s;
      break;
    }
    if (!bio) {
      var tTitle = cleanSurrogates((tile.getAttribute('title') || '').trim());
      if (tTitle && tTitle !== name && tTitle.length >= 6) bio = tTitle;
    }
    return { name: cleanSurrogates(name), handle: handle, bio: cleanSurrogates(bio) };
  }

  function findPageBio(handle) {
    if (!handle) return '';
    var lc = handle.toLowerCase();
    var cells = document.querySelectorAll('[data-testid="HoverCard"], [data-testid="UserCell"]');
    for (var i = 0; i < cells.length; i++) {
      var cell = cells[i];
      if (cell.closest('#xshtick-host')) continue;
      var txt = (cell.textContent || '').toLowerCase();
      if (txt.indexOf('@' + lc) === -1) continue;
      var desc = cell.querySelector('[data-testid="UserDescription"]');
      if (desc) {
        var b = inlineTextWithEmojis(desc);
        if (b) return b;
      }
    }
    return '';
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
        bio: nm.bio || '',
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
      bio: '',
      detected: false,   // X says this person is speaking
      speaking: false,
      talkTime: 0,
      silence: 0,
      vaderHold: 0,
      vaderGold: false,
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
    var s = cleanSurrogates((p.label || p.handle || '?').replace(/^@/, ''));
    var parts = s.split(/[\s_]+/).filter(Boolean);
    var t = parts.length > 1 ? Array.from(parts[0])[0] + Array.from(parts[1])[0] : Array.from(s).slice(0, 2).join('');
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
    host.style.cssText = 'position:fixed!important;left:0!important;bottom:0!important;width:0!important;height:0!important;z-index:20!important;pointer-events:none!important;';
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
      mkEl('div', { 'class': 'counts-pill', id: 'counts' }, ['Stage 0 · Crowd 0']),
      mkEl('div', { 'class': 'hover-card', id: 'hoverCard' }, [
        mkEl('div', { 'class': 'hc-head' }, [
          mkEl('img', { 'class': 'hc-pfp', id: 'hcPfp', alt: '' }),
          mkEl('div', { 'class': 'hc-meta' }, [
            mkEl('div', { 'class': 'hc-name', id: 'hcName' }),
            mkEl('div', { 'class': 'hc-handle', id: 'hcHandle' })
          ])
        ]),
        mkEl('div', { 'class': 'hc-badges', id: 'hcBadges' }),
        mkEl('div', { 'class': 'hc-bio', id: 'hcBio' })
      ])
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
    ui.hoverCard = shadow.getElementById('hoverCard');
    ui.hcPfp = shadow.getElementById('hcPfp');
    ui.hcName = shadow.getElementById('hcName');
    ui.hcHandle = shadow.getElementById('hcHandle');
    ui.hcBadges = shadow.getElementById('hcBadges');
    ui.hcBio = shadow.getElementById('hcBio');
    shadow.getElementById('closeX').addEventListener('click', closeOverlay);
    canvas.addEventListener('pointermove', onCanvasHover);
    canvas.addEventListener('pointerleave', hideHoverCard);

    // Keep our own key presses from reaching X's keyboard shortcuts while the overlay is open.
    ['keydown', 'keyup', 'keypress'].forEach(function (type) {
      ui.overlay.addEventListener(type, function (e) { e.stopPropagation(); });
    });
  }

  // ------------------------------------------------------------------ open / close
  var liftedLayerAncestors = [];
  function elevateXLayers() {
    if (!document.getElementById('xshtick-layer-fix')) {
      var st = document.createElement('style');
      st.id = 'xshtick-layer-fix';
      st.textContent = '#react-root { z-index: auto !important; } #layers { z-index: 30 !important; }';
      (document.head || document.documentElement).appendChild(st);
    }
    var layers = document.getElementById('layers');
    if (layers) {
      // Unwrap any intermediate stacking context between #layers and body so #layers floats above our stage
      var cur = layers.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        var cs = getComputedStyle(cur);
        if (cs.zIndex !== 'auto') {
          liftedLayerAncestors.push({ el: cur, prev: cur.style.zIndex });
          cur.style.setProperty('z-index', 'auto', 'important');
        }
        cur = cur.parentElement;
      }
    }
  }
  function restoreXLayers() {
    var st = document.getElementById('xshtick-layer-fix');
    if (st && st.parentNode) st.parentNode.removeChild(st);
    for (var i = 0; i < liftedLayerAncestors.length; i++) {
      var item = liftedLayerAncestors[i];
      if (item.prev) item.el.style.zIndex = item.prev;
      else item.el.style.removeProperty('z-index');
    }
    liftedLayerAncestors = [];
  }

  function openOverlay() {
    buildHost();
    if (overlayOpen) return;
    overlayOpen = true;
    elevateXLayers();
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
    restoreXLayers();
    ui.overlay.classList.remove('open');
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    state.reactions.length = 0;
    state.reactByPerson.clear();
    state.crowdSlots.length = 0;
    state.mosh = 0;
    hadLiveSpace = false;
    sawEndedCard = false;
    missedPolls = 0;
    people.forEach(function (p) { p.talkTime = 0; p.silence = 0; p.vaderHold = 0; p.vaderGold = false; p.speaking = false; p.detected = false; });
    hideHoverCard();
    releaseAudioTap();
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
    if (d.bio) p.bio = d.bio;
    if (d.src && d.src !== p.imgUrl && !p.imgOk) { p.imgUrl = d.src; p.origUrl = d.img ? (d.img.currentSrc || d.img.src) : d.src; loadImage(p); }
    p.role = d.role;
    return p;
  }

  var missedPolls = 0, hadLiveSpace = false, sawEndedCard = false;
  var ENDED_SPACE_RE = /\b(this space has ended|space has ended|space ended|ended|play recording|listen to recording)\b/i;

  function findEndedSpaceCard() {
    var layers = document.getElementById('layers');
    var roots = layers ? [layers] : [];
    var dialogs = document.querySelectorAll('[role="dialog"], [data-testid="sheetDialog"]');
    for (var d = 0; d < dialogs.length; d++) {
      if (!dialogs[d].closest('#xshtick-host') && (!layers || !layers.contains(dialogs[d]))) roots.push(dialogs[d]);
    }
    var best = null, bestArea = Infinity;
    for (var ri = 0; ri < roots.length; ri++) {
      var cands = roots[ri].querySelectorAll('[role="dialog"], [data-testid="sheetDialog"], section, div');
      for (var i = 0; i < cands.length; i++) {
        var el = cands[i];
        if (el.closest('#xshtick-host')) continue;
        var txt = el.textContent || '';
        if (txt.length < 5 || txt.length > 1000 || !ENDED_SPACE_RE.test(txt)) continue;
        var r = el.getBoundingClientRect();
        if (r.width < 180 || r.height < 90 || r.width > 720) continue;
        var area = r.width * r.height;
        if (area < bestArea) { bestArea = area; best = el; }
      }
    }
    return best;
  }

  document.addEventListener('click', function (e) {
    if (!overlayOpen || !hadLiveSpace || state.demo) return;
    var t = e.target;
    if (!t || (t.closest && t.closest('#xshtick-host'))) return;
    var btn = t.closest ? t.closest('button, [role="button"]') : null;
    if (!btn) return;
    var card = findEndedSpaceCard();
    if (!card || !card.contains(btn)) return;
    var aria = (btn.getAttribute('aria-label') || '').trim();
    var tid = (btn.getAttribute('data-testid') || '').trim();
    var txt = (btn.textContent || '').trim();
    var isCloseBtn = /close|dismiss/i.test(aria) || /close/i.test(tid) || /^(x|×|✕|close)$/i.test(txt) || (!txt && !!btn.querySelector('svg'));
    if (isCloseBtn) {
      // Wait a tick so X processes the close click normally, then shut the stage
      setTimeout(function () { if (overlayOpen) closeOverlay(); }, 0);
    }
  }, true);

  function applyScan(scan) {
    scan = scan || { found: false, people: [], rolesSeen: false };
    state.found = !!scan.found && scan.people.length > 0;
    if (!state.demo && !state.found && hadLiveSpace) {
      var endedCard = findEndedSpaceCard();
      if (endedCard) {
        sawEndedCard = true;
        missedPolls = 0;
        return;
      }
      if (sawEndedCard) {
        closeOverlay();
        return;
      }
      if (missedPolls < 12) {
        missedPolls++;
        return;
      }
      // Space panel disappeared after a live Space -> close cleanly instead of falling back to demo mode
      closeOverlay();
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
    sawEndedCard = false;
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
      if (want && p.talkTime >= GOLD_VADER_TALK_SEC) {
        p.vaderHold = VADER_HOLD_SEC;
        p.vaderGold = true;
      } else if (want && p.talkTime >= VADER_TALK_SEC) {
        p.vaderHold = VADER_HOLD_SEC;
      } else if (p.vaderHold > 0) {
        p.vaderHold = Math.max(0, p.vaderHold - dt);
        if (p.vaderHold === 0) p.vaderGold = false;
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
    // Only audience members count toward the moshpit (stage speakers never trigger it)
    if (!p || !isCrowd) return;
    state.reactByPerson.set(p.key, state.time);
    // Single reactions jump in place without changing seats; 3+ unique listeners trigger the swirling moshpit
    p.excited = 2.6;
    p.hop = 1.0;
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
    }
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
      if (p.vaderHold > 0) { p.vaderHold = Math.max(0, p.vaderHold - dt); if (p.vaderHold === 0) p.vaderGold = false; }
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
  var audioCtx = null, analyser = null, freqData = null, tappedMedia = null, tappedSrcNode = null, lastAudioTry = 0, realAudioSeen = false, lastRealAudioAt = 0;

  function releaseAudioTap() {
    if (tappedSrcNode) { try { tappedSrcNode.disconnect(); } catch (e) {} tappedSrcNode = null; }
    analyser = null;
    freqData = null;
    tappedMedia = null;
    realAudioSeen = false;
  }

  function hasOtherActiveAudio(current) {
    var audios = document.querySelectorAll('audio');
    for (var i = 0; i < audios.length; i++) {
      var a = audios[i];
      if (a !== current && a.isConnected && !a.paused && !a.muted && a.volume > 0) return true;
    }
    return false;
  }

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
        releaseAudioTap();
        var src = audioCtx.createMediaStreamSource(stream);
        var an = audioCtx.createAnalyser();
        an.fftSize = 128;
        an.smoothingTimeConstant = 0.72;
        src.connect(an);
        tappedSrcNode = src;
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
        // Only release if the tapped element died/paused/muted or a different active <audio> appeared;
        // never repeatedly call mozCaptureStream() on the same live <audio> during quiet pauses.
        if (!tappedMedia || !tappedMedia.isConnected || tappedMedia.paused || tappedMedia.muted || hasOtherActiveAudio(tappedMedia)) {
          releaseAudioTap();
        }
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
      ctx.font = '700 ' + Math.round(r * 0.85) + 'px ' + NAME_FONT_FAMILY;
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


  function drawDarkHelmetBack(cx, cy, r, active, gold) {
    ctx.save();
    ctx.translate(cx, cy);

    if (active) {
      ctx.shadowColor = gold ? 'rgba(255, 212, 72, 0.72)' : 'rgba(255, 45, 45, 0.58)';
      ctx.shadowBlur = r * (gold ? 0.65 : 0.55);
    }

    // Oversized Spaceballs Dark Helmet sitting behind/around the full PFP
    // Dome rises above the top rim (-1.0r -> -2.02r); flared wings frame the sides & neck
    ctx.beginPath();
    ctx.moveTo(-r * 1.30, -r * 0.36);
    ctx.bezierCurveTo(-r * 1.38, -r * 1.48, -r * 0.78, -r * 2.02, 0, -r * 2.02);
    ctx.bezierCurveTo(r * 0.78, -r * 2.02, r * 1.38, -r * 1.48, r * 1.30, -r * 0.36);
    // Wide flared neck/shoulder skirts
    ctx.bezierCurveTo(r * 1.66, r * 0.24, r * 1.88, r * 0.74, r * 1.72, r * 1.06);
    ctx.quadraticCurveTo(r * 1.30, r * 1.24, r * 0.86, r * 1.04);
    ctx.quadraticCurveTo(0, r * 1.16, -r * 0.86, r * 1.04);
    ctx.quadraticCurveTo(-r * 1.30, r * 1.24, -r * 1.72, r * 1.06);
    ctx.bezierCurveTo(-r * 1.88, r * 0.74, -r * 1.66, r * 0.24, -r * 1.30, -r * 0.36);
    ctx.closePath();

    var backGrad = ctx.createLinearGradient(-r * 1.6, -r * 2.0, r * 1.6, r * 1.1);
    if (gold) {
      backGrad.addColorStop(0, '#fff2b0');
      backGrad.addColorStop(0.25, '#e8ad2a');
      backGrad.addColorStop(0.62, '#8c5808');
      backGrad.addColorStop(1, '#f0c44d');
    } else {
      backGrad.addColorStop(0, '#3a404d');
      backGrad.addColorStop(0.28, '#161921');
      backGrad.addColorStop(0.65, '#090a0e');
      backGrad.addColorStop(1, '#252a36');
    }
    ctx.fillStyle = backGrad;
    ctx.fill();
    ctx.shadowBlur = 0;

    ctx.lineWidth = Math.max(1.3, r * 0.055);
    ctx.strokeStyle = gold ? 'rgba(255, 240, 175, 0.72)' : 'rgba(195, 208, 232, 0.38)';
    ctx.stroke();

    // Dark recessed interior circle just outside the full PFP so the PFP pops cleanly
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.12, 0, Math.PI * 2);
    ctx.fillStyle = '#07080b';
    ctx.fill();

    // Metallic rim highlights along the flared lower wings
    ctx.strokeStyle = gold ? 'rgba(255, 246, 195, 0.50)' : 'rgba(205, 218, 240, 0.26)';
    ctx.lineWidth = Math.max(1.0, r * 0.045);
    ctx.beginPath();
    ctx.moveTo(-r * 1.28, -r * 0.30);
    ctx.bezierCurveTo(-r * 1.56, r * 0.26, -r * 1.72, r * 0.70, -r * 1.58, r * 0.96);
    ctx.moveTo(r * 1.28, -r * 0.30);
    ctx.bezierCurveTo(r * 1.56, r * 0.26, r * 1.72, r * 0.70, r * 1.58, r * 0.96);
    ctx.stroke();

    // Big glossy specular shine on the oversized upper dome
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(-r * 0.48, -r * 1.46, r * 0.40, r * 0.18, -0.50, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.26)';
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(r * 0.58, -r * 1.28, r * 0.15, r * 0.07, 0.55, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.fill();
    ctx.restore();

    // Center crest ridge running down the upper dome (stays above PFP)
    ctx.strokeStyle = gold ? 'rgba(255, 245, 190, 0.62)' : 'rgba(185, 198, 222, 0.34)';
    ctx.lineWidth = Math.max(1.3, r * 0.065);
    ctx.beginPath();
    ctx.moveTo(0, -r * 1.98);
    ctx.lineTo(0, -r * 1.06);
    ctx.stroke();

    ctx.restore();
  }

  function drawDarkHelmetFront(cx, cy, r, gold) {
    ctx.save();
    ctx.translate(cx, cy);

    // Wide overhanging Spaceballs brow brim perched right ABOVE the PFP rim (leaves 100% of PFP visible)
    ctx.beginPath();
    ctx.moveTo(-r * 1.34, -r * 0.38);
    ctx.quadraticCurveTo(0, -r * 1.26, r * 1.34, -r * 0.38);
    ctx.quadraticCurveTo(0, -r * 0.98, -r * 1.34, -r * 0.38);
    ctx.closePath();
    ctx.fillStyle = gold ? '#d99a1e' : '#2a2f3b';
    ctx.fill();
    ctx.strokeStyle = gold ? 'rgba(255, 245, 190, 0.78)' : 'rgba(218, 228, 248, 0.42)';
    ctx.lineWidth = Math.max(1.0, r * 0.04);
    ctx.stroke();

    ctx.restore();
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

  function drawSleepZzz(cx, headCy, r, s, t) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    var letters = ['z', 'Z', 'Z'];
    for (var i = 0; i < 3; i++) {
      var prog = (t * 0.42 + i / 3) % 1;
      var alpha = prog < 0.18 ? prog / 0.18 : prog > 0.72 ? (1 - prog) / 0.28 : 1;
      var zx = cx + r * 0.55 + prog * 22 * s + Math.sin(prog * Math.PI * 2 + i) * 3.5 * s;
      var zy = headCy - r * 0.75 - prog * 34 * s;
      var sz = Math.round((10 + prog * 8) * Math.max(0.8, s));
      ctx.font = '800 ' + sz + 'px system-ui, sans-serif';
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = 'rgba(12, 10, 22, ' + (alpha * 0.78).toFixed(3) + ')';
      ctx.fillStyle = 'rgba(210, 228, 255, ' + (alpha * 0.95).toFixed(3) + ')';
      ctx.strokeText(letters[i], zx, zy);
      ctx.fillText(letters[i], zx, zy);
    }
    ctx.restore();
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
    if (p.vaderHold > 0) drawDarkHelmetBack(cx, headCy, r, active, p.vaderGold);
    drawHead(p, cx, headCy, r, active);
    if (p.vaderHold > 0) drawDarkHelmetFront(cx, headCy, r, p.vaderGold);

    if (talking) drawSpeechArcs(p, mx, headCy + r * 0.45, r, s);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    var nameFont = Math.round(13 * Math.max(0.8, s));
    ctx.font = '600 ' + nameFont + 'px ' + NAME_FONT_FAMILY;
    var label = truncateGraphemes(p.handle ? '@' + p.handle : p.label, 16);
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
      var ws = wave === 2 ? 'Ranting!' : wave === 1 ? 'Yammering' : (talking ? 'Speaking' : 'breath');
      var txt = fmtTime(p.talkTime) + ' · ' + ws;
      ctx.font = '700 ' + Math.round(12 * Math.max(0.8, s)) + 'px system-ui, sans-serif';
      var tw = ctx.measureText(txt).width + 14;
      var ly = headCy - r - (p.vaderHold > 0 ? Math.round(r * 1.12) + 26 : 26);
      ctx.fillStyle = 'rgba(10, 6, 12, 0.7)';
      roundRect(ctx, cx - tw / 2, ly, tw, 19, 9); ctx.fill();
      ctx.strokeStyle = 'rgba(226,178,90,0.6)'; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = wave === 2 ? '#ff9a6b' : '#ffd98a';
      ctx.fillText(txt, cx, ly + 3);
    }
    if (!active && p.silence >= SLEEP_SILENCE_SEC) {
      drawSleepZzz(cx, headCy, r, s, t);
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

    if (p.vaderHold > 0) drawDarkHelmetBack(cx, headCy, r, false, p.vaderGold);
    drawHead(p, cx, headCy, r, false);
    if (p.vaderHold > 0) drawDarkHelmetFront(cx, headCy, r, p.vaderGold);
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

  // ================================================================== hover profile card
  var hoveredKey = '', hoveredBadgeSig = '';
  function hideHoverCard() {
    hoveredKey = '';
    hoveredBadgeSig = '';
    if (ui.hoverCard) ui.hoverCard.classList.remove('show');
  }

  function hitTestPerson(x, y) {
    for (var i = state.stage.length - 1; i >= 0; i--) {
      var p = state.stage[i];
      var headCy = p.headCy != null ? p.headCy : p.y - 100 * p.scale;
      var top = headCy - p.r - 8, bottom = p.y + 22;
      if (Math.abs(x - p.x) <= Math.max(p.r + 12, 28) && y >= top && y <= bottom) {
        return { person: p, onStage: true };
      }
    }
    var crowdSorted = state.crowd.slice().sort(function (a, b) { return b.y - a.y; });
    for (var j = 0; j < crowdSorted.length; j++) {
      var c = crowdSorted[j];
      var cTop = c.y - 62 * c.scale - c.r * 2;
      var cBot = c.y + 8;
      if (Math.abs(x - c.x) <= Math.max(c.r + 8, 18) && y >= cTop && y <= cBot) {
        return { person: c, onStage: false };
      }
    }
    return null;
  }

  function renderHoverCard(hit, cx, cy) {
    if (!ui.hoverCard) return;
    var p = hit.person;
    if (hoveredKey !== p.key) {
      hoveredKey = p.key;
      if (p.imgUrl) {
        ui.hcPfp.src = p.imgUrl;
        ui.hcPfp.style.display = '';
      } else {
        ui.hcPfp.removeAttribute('src');
        ui.hcPfp.style.display = 'none';
      }
      ui.hcName.textContent = cleanSurrogates(p.label || (p.handle ? '@' + p.handle : 'Guest'));
      ui.hcHandle.textContent = p.handle ? '@' + p.handle : '';
      ui.hcHandle.style.display = p.handle ? '' : 'none';

      var bio = p.bio || findPageBio(p.handle);
      if (bio && !p.bio) p.bio = bio;
      ui.hcBio.textContent = bio || (hit.onStage ? 'Speaking in this X Space.' : 'Listening in this X Space.');
      hoveredBadgeSig = '';
    }
    var asleep = hit.onStage && !p.speaking && p.talkTime === 0 && p.silence >= SLEEP_SILENCE_SEC;
    var badgeSig = [p.role, hit.onStage ? 1 : 0, p.speaking ? 1 : 0, Math.floor(p.talkTime), p.vaderHold > 0 ? (p.vaderGold ? 2 : 1) : 0, asleep ? 1 : 0].join('|');
    if (badgeSig !== hoveredBadgeSig) {
      hoveredBadgeSig = badgeSig;
      while (ui.hcBadges.firstChild) ui.hcBadges.removeChild(ui.hcBadges.firstChild);
      var roleLabel = p.role === 'host' ? 'Host' : p.role === 'cohost' ? 'Co-host' : p.role === 'speaker' ? 'Speaker' : (hit.onStage ? 'On Stage' : 'Listener');
      ui.hcBadges.appendChild(mkEl('span', { 'class': 'hc-badge' }, [roleLabel]));
      if (p.speaking) {
        ui.hcBadges.appendChild(mkEl('span', { 'class': 'hc-badge live' }, ['🎙 Speaking · ' + fmtTime(p.talkTime)]));
      } else if (hit.onStage && p.talkTime > 0) {
        ui.hcBadges.appendChild(mkEl('span', { 'class': 'hc-badge' }, ['🎙 ' + fmtTime(p.talkTime)]));
      }
      if (p.vaderHold > 0) {
        ui.hcBadges.appendChild(mkEl('span', { 'class': 'hc-badge' }, [p.vaderGold ? '👑 Golden Helmet' : '🪖 Dark Helmet']));
      }
      if (asleep) {
        ui.hcBadges.appendChild(mkEl('span', { 'class': 'hc-badge' }, ['💤 Asleep']));
      }
    }
    ui.hoverCard.classList.add('show');
    var cw = ui.hoverCard.offsetWidth || 248;
    var ch = ui.hoverCard.offsetHeight || 110;
    var left = cx + 16;
    if (left + cw > W - 10) left = cx - cw - 16;
    left = Math.max(10, Math.min(W - cw - 10, left));
    var top = cy - ch - 12;
    if (top < 46) top = cy + 16;
    top = Math.max(10, Math.min(H - ch - 10, top));
    ui.hoverCard.style.left = Math.round(left) + 'px';
    ui.hoverCard.style.top = Math.round(top) + 'px';
  }

  function onCanvasHover(e) {
    if (!overlayOpen || !canvas) return;
    var rect = canvas.getBoundingClientRect();
    var x = e.clientX - rect.left, y = e.clientY - rect.top;
    var hit = hitTestPerson(x, y);
    if (!hit) { hideHoverCard(); return; }
    renderHoverCard(hit, x, y);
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
