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
  var GOLD_VADER_TALK_SEC = 180; // 3+ min upgrades it to the Golden Dark Helmet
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
    r = Math.min(r, w / 2, h / 2);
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
  var SPACE_BTN_TEXT_RE = /^(Leave|End|Mute|Unmute|Request|Play|Pause|Replay|1x|1\.25x|1\.5x|2x)$/i;
  var SPACE_BTN_ARIA_RE = /^(Leave|End Space|Mute|Unmute|Request to speak|Play|Pause|Skip|Rewind|Forward|Seek|Playback speed|Replay)/i;
  function hasSpaceControl(el) {
    if (el.querySelector('[role="slider"], input[type="range"]')) return true;
    var btns = el.querySelectorAll('button, [role="button"]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.closest && b.closest('#xshtick-host')) continue;
      var t = (b.textContent || '').trim();
      var al = (b.getAttribute('aria-label') || '').trim();
      if (SPACE_BTN_TEXT_RE.test(t) || SPACE_BTN_ARIA_RE.test(al)) return true;
    }
    return false;
  }
  function isReplayRoot(el) {
    if (!el || !el.isConnected) return false;
    var hasLiveBtn = false, hasReplayBtn = !!el.querySelector('[role="slider"], input[type="range"]');
    var btns = el.querySelectorAll('button, [role="button"]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.closest && b.closest('#xshtick-host')) continue;
      var t = (b.textContent || '').trim();
      var al = (b.getAttribute('aria-label') || '').trim();
      if (/^(Leave|End|Request)$/i.test(t) || /^(Leave|End Space|Request to speak)/i.test(al)) hasLiveBtn = true;
      if (/^(Play|Pause|Replay|1x|1\.25x|1\.5x|2x)$/i.test(t) || /^(Play|Pause|Skip|Rewind|Forward|Seek|Playback speed|Replay)/i.test(al)) hasReplayBtn = true;
    }
    return hasReplayBtn && !hasLiveBtn;
  }
  function hasSpaceRole(el) {
    // Check leaf text nodes directly — el.textContent concatenates adjacent <div>s with no spaces
    // (e.g. "VictorHostK9"), which breaks \b word-boundary regexes!
    var nodes = el.querySelectorAll('span, div');
    for (var i = 0; i < nodes.length && i < 1500; i++) {
      var n = nodes[i];
      if (n.children.length > 0) continue;
      var t = (n.textContent || '').trim();
      if (/^(Host|Co-?host|Speaker|Listener|Listening)$/i.test(t) || /\b\d[\d.,KMB]*\s+(listening|tuned in)\b/i.test(t)) return true;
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
        if (!(/\b(Host|Co-?host|Speaker|Listener)\b/i.test(quickTxt) && /\b(Leave|Request|Listening|Live|Replay|Ended|Play|Pause|tuned in)\b/i.test(quickTxt))) return;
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
      if (SPACE_BTN_TEXT_RE.test(t) || SPACE_BTN_ARIA_RE.test(al)) {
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
  var scanTileCounts = null;
  // Profile images that belong to embedded posts (the "Shared by <user>" pinned-post carousel
  // inside SpaceDockExpanded) are not Space participants.
  var NON_PARTICIPANT_SEL = '[data-testid^="ScrollSnap"], [data-testid="Tweet-User-Avatar"], [data-testid="tweetText"], [data-testid="tweet"], [data-testid="User-Name"], [role="tablist"], article[data-testid="tweet"], [data-testid="cellInnerDiv"] article';
  function isEmbeddedPostImage(img, root) {
    try {
      var hit = img.closest(NON_PARTICIPANT_SEL);
      if (hit && (!root || root.contains(hit))) return true;
      // a post card: ancestor that also holds tweet text or a status link
      var el = img.parentElement;
      for (var d = 0; d < 12 && el && el !== root; d++) {
        if (el.querySelector && el.querySelector('[data-testid="tweetText"], a[href*="/status/"]')) return true;
        el = el.parentElement;
      }
    } catch (e) {}
    return false;
  }
  function isAvatarSized(im) {
    var r = im.getBoundingClientRect();
    return r.width >= 24 && r.width <= 220;
  }
  function avatarCount(el) {
    if (scanTileCounts && scanTileCounts.has(el)) return scanTileCounts.get(el);
    var list = el.querySelectorAll('img[src*="profile_images"], img[src*="default_profile"]');
    var n = 0;
    for (var i = 0; i < list.length; i++) if (isAvatarSized(list[i])) n++;
    if (scanTileCounts) scanTileCounts.set(el, n);
    return n;
  }
  function hasLeafText(el) {
    if (!el || !el.querySelectorAll) return false;
    var nodes = el.querySelectorAll('span, div, p');
    for (var i = 0; i < nodes.length && i < 60; i++) {
      var n = nodes[i];
      if (n.children.length === 0 && (n.textContent || '').trim()) return true;
    }
    return false;
  }
  function tileFor(img, root) {
    var el = img, best = img.parentElement || img;
    for (var depth = 0; depth < 7 && el && el !== root; depth++) {
      el = el.parentElement;
      if (!el) break;
      var imgs = avatarCount(el);
      if (imgs > 1) break; // reached a container holding several people
      best = el;
      var tr = el.getBoundingClientRect();
      if (tr.width > 340 || tr.height > 260) break;
    }
    // If the tile is only the avatar (e.g. a small badge image or overlay made the walk stop early),
    // grow it to the largest ancestor that still holds just this one avatar and stays tile-sized.
    if (!hasLeafText(best)) {
      var up = best, grown = best;
      for (var u = 0; u < 6 && up && up !== root; u++) {
        up = up.parentElement;
        if (!up || up === root) break;
        if (avatarCount(up) > 1) break;
        var ur = up.getBoundingClientRect();
        if (ur.width > 340 || ur.height > 260) break;
        grown = up;
        if (hasLeafText(grown)) break;
      }
      best = grown;
    }
    return best;
  }

  var NAME_FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, "Twemoji Mozilla", "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  var graphemeSeg = (typeof Intl !== 'undefined' && Intl.Segmenter) ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

  function cleanSurrogates(s) {
    if (!s) return '';
    if (!/[\uD800-\uDFFF]/.test(s)) return s;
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

  var truncatedLabels = new Map();
  function truncateGraphemes(str, max) {
    var cacheKey = max + ':' + str;
    var cached = truncatedLabels.get(cacheKey);
    if (cached !== undefined) return cached;
    var result = truncateGraphemesUncached(str, max);
    if (truncatedLabels.size >= 256) truncatedLabels.clear();
    truncatedLabels.set(cacheKey, result);
    return result;
  }
  function truncateGraphemesUncached(str, max) {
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
      if (hasNonEmojiEl) {
        // Container whose text sits directly beside an icon (e.g. <div><svg/>Host</div>):
        // collect its own direct text nodes so role labels and names are not lost.
        var direct = '';
        for (var k = 0; k < n.childNodes.length; k++) {
          if (n.childNodes[k].nodeType === 3) direct += n.childNodes[k].nodeValue;
        }
        direct = cleanSurrogates(direct.replace(/\s+/g, ' ').trim());
        if (direct && direct.length < 80 && !seen.has(direct)) { seen.add(direct); bits.push(direct); }
        continue;
      }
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
  // X's host/co-host "Guests" management list uses singular "Host" and plural
  // "Co-hosts" / "Speakers" / "Listeners" headings (h3), and the Co-hosts and
  // Speakers headings carry a subtitle ("1 co-host · 1 open spot"), so the
  // heading container's combined text can be long. Read heading elements too.
  var HEADING_SEL = 'h1, h2, h3, h4, h5, h6, [role="heading"]';
  function headingRole(t) {
    t = (t || '').trim();
    if (!t || t.length > 60) return '';
    if (/^requests?(\s+to\s+speak)?\b/i.test(t)) return 'requests';
    if (/^listeners?\b/i.test(t)) return 'listeners';
    if (/^co-?hosts?\b/i.test(t)) return 'cohost';
    if (/^hosts?\b/i.test(t)) return 'host';
    if (/^speakers?\b/i.test(t)) return 'speaker';
    return '';
  }
  function headingRoleOf(el) {
    if (!el || el.nodeType !== 1) return '';
    var hs = el.matches && el.matches(HEADING_SEL) ? [el] : [];
    if (el.querySelectorAll) hs = hs.concat(Array.prototype.slice.call(el.querySelectorAll(HEADING_SEL), 0, 4));
    for (var i = 0; i < hs.length; i++) {
      var hr = headingRole(hs[i].textContent);
      if (hr) return hr;
    }
    var t = (el.textContent || '').trim();
    if (t.length < 40) return headingRole(t);
    return '';
  }
  function sectionFor(tile, root) {
    var el = tile;
    for (var depth = 0; depth < 8 && el && el !== root; depth++) {
      var sib = el.previousElementSibling;
      var hops = 0;
      while (sib && hops < 3) {
        var hr = headingRoleOf(sib);
        if (hr) return hr;
        sib = sib.previousElementSibling; hops++;
      }
      var tid = el.getAttribute('data-testid') || '';
      if (/listener/i.test(tid)) return 'listeners';
      if (/speaker|host/i.test(tid)) return 'speaker';
      el = el.parentElement;
    }
    return '';
  }
  // Role headings rendered inside the tile itself (e.g. when the tile grew to the whole section).
  function headingRoleInside(tile, img) {
    if (!tile || !tile.querySelectorAll) return '';
    var hs = tile.querySelectorAll(HEADING_SEL);
    for (var i = 0; i < hs.length; i++) {
      if (img && hs[i].contains(img)) continue;
      var hr = headingRole(hs[i].textContent);
      if (hr) return hr;
    }
    return '';
  }

  // Section headings/subtitles and buttons from X's host manage list are not names.
  function isSectionCaption(t) {
    t = (t || '').trim();
    return /^(hosts?|co-?hosts?|speakers?|listeners?|requests?( to speak)?)\b/i.test(t) ||
      /\b\d+\s+open\s+spots?\b/i.test(t) || /^invite\b/i.test(t) || /^manage$/i.test(t);
  }

  function nameFor(tile, img, textBits) {
    var alt = cleanSurrogates((img.getAttribute('alt') || '').trim());
    var all = textBits || ownTextBits(tile);
    var bits = all.filter(function (t) { return !ROLE_RE.test(t) && !/^@/.test(t) && t.length < 60 && !isSectionCaption(t); });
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
    // X's avatar alt text is "@screenName" when no alt is given; use it as the handle.
    if (!handle) {
      var am = /^@([A-Za-z0-9_]{1,15})$/.exec(alt);
      if (am) handle = am[1];
    }
    if (!handle) {
      var anc = img.closest ? img.closest('a[href^="/"]') : null;
      if (anc && tile && (tile.contains(anc) || anc.contains(tile) || anc === tile)) {
        var alm = /^\/([A-Za-z0-9_]{1,15})(?:[/?#]|$)/.exec(anc.getAttribute('href') || '');
        if (alm && !/^(i|home|explore|notifications|messages|search|settings|compose|hashtag)$/i.test(alm[1])) handle = alm[1];
      }
    }
    var name = bits[0] || (alt && !/^avatar$/i.test(alt) && !/^@[A-Za-z0-9_]{1,15}$/.test(alt) ? alt : '') || handle || 'Guest';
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
  // Parsed CSS colors are immutable; bound the cache to avoid retaining animated color values.
  var rgbCache = new Map();
  function parseRGB(str) {
    if (!str) return null;
    if (str === 'transparent') return null;
    if (str === 'rgba(0, 0, 0, 0)') return transparentRGB;
    if (rgbCache.has(str)) return rgbCache.get(str);
    var m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/.exec(str);
    var parsed = m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] } : null;
    if (rgbCache.size >= 256) rgbCache.clear();
    rgbCache.set(str, parsed);
    return parsed;
  }
  var transparentRGB = { r: 0, g: 0, b: 0, a: 0 };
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

  // Purple used by X's speaking bars (#7856ff = rgb(120,86,255)); tolerate theme shifts.
  function isSpeakingPurple(c) {
    if (!c || c.a < 0.25) return false;
    return c.b > 170 && c.b - c.g > 70 && c.r - c.g > 12 && c.r < 200 && !(c.g > c.r);
  }
  function colorOf(str) { try { return parseRGB(str); } catch (e) { return null; } }
  // Returns a reason string when the tile's role row shows the speaking bars, else ''.
  function roleRowSpeaking(tile, img, styleOf) {
    if (!tile || !tile.querySelectorAll) return '';
    var ir = img.getBoundingClientRect();
    var below = ir.bottom - 2; // role row sits under the avatar and the name line
    var bars = 0, dots = 0;
    var els = tile.querySelectorAll('span, div, i, svg, rect, path');
    for (var i = 0; i < els.length && i < 200; i++) {
      var e = els[i];
      var r = e.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.top < below) continue; // skip avatar area and verified badge beside the name
      var tag = e.tagName.toLowerCase();
      var cs = styleOf(e);
      if (tag === 'svg') {
        var col = colorOf(cs.color) || colorOf(cs.fill);
        if (!isSpeakingPurple(col)) continue;
        if (r.width > 40 || r.height > 40) continue;
        // purple svg in the role row: audio-bars icon
        var shapes = e.querySelectorAll('rect, line, path');
        if (shapes.length >= 1) return 'role-svg-bars';
        continue;
      }
      if (tag === 'rect' || tag === 'path') continue; // handled via their svg
      if (e.children.length) continue;
      var bg = colorOf(cs.backgroundColor);
      var fg = colorOf(cs.color);
      if (!isSpeakingPurple(bg) && !isSpeakingPurple(fg)) continue;
      if (r.width > 8) continue;
      if (r.height >= r.width * 1.6 && r.height <= 30) bars++;
      else if (Math.abs(r.width - r.height) <= 2 && r.width <= 8) dots++;
    }
    if (bars >= 2) return 'role-bars';
    if (dots >= 3) return 'role-dots';
    return '';
  }


  // Live X dock (Dec 31): a canvas replaces the red mic-slash when the participant is unmuted.
  function tileCanvasSpeaking(tile, img, styleOf) {
    if (!tile || !tile.querySelectorAll) return null;
    var canvases = tile.querySelectorAll('canvas');
    if (!canvases.length) return null;
    var ir = img.getBoundingClientRect();
    var found = null;
    for (var i = 0; i < canvases.length; i++) {
      var c = canvases[i];
      var r = c.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.bottom <= ir.top) continue;
      if (c.closest && c.closest('#xshtick-host')) continue;
      var cs = styleOf(c);
      if (cs.visibility === 'hidden' || cs.visibility === 'collapse' || parseFloat(cs.opacity) === 0) continue;
      found = c;
      break;
    }
    if (!found) return null;
    function red(c) { return !!c && c.a >= 0.25 && c.r >= 100 && c.r - c.g >= 60 && c.r - c.b >= 35; }
    var svgs = tile.querySelectorAll('svg');
    for (var j = 0; j < svgs.length; j++) {
      var sv = svgs[j];
      var sr = sv.getBoundingClientRect();
      if (sr.width <= 0 || sr.height <= 0 || sr.top < ir.bottom - 2) continue;
      var sc = styleOf(sv);
      if (sc.visibility === 'hidden' || parseFloat(sc.opacity) === 0) continue;
      if (red(colorOf(sc.color)) || red(colorOf(sc.fill))) return null;
    }
    return found;
  }

  // Sample only stage canvases, on the existing polling cycle. Draw into our own small canvas
  // so X's canvas context is never created or changed.
  var canvasSamples = new Map();
  var canvasScratch = null, canvasScratchCtx = null;
  function sampleStageCanvases(stage) {
    var now = performance.now();
    var next = new Map();
    for (var i = 0; i < stage.length && i < 13; i++) {
      var d = stage[i];
      var c = d.speakCanvas;
      if (!c) continue;
      var rec = canvasSamples.get(c);
      if (!rec) rec = { at: -Infinity, hash: null, changedAt: -Infinity, status: 'static' };
      next.set(c, rec);
      if (now - rec.at >= 200) {
        if (now - rec.at > 1500) { rec.hash = null; rec.changedAt = -Infinity; }
        rec.at = now;
        try {
          if (!c.width || !c.height) throw new Error('empty canvas');
          if (!canvasScratch) {
            canvasScratch = document.createElement('canvas');
            canvasScratch.width = 16; canvasScratch.height = 16;
            canvasScratchCtx = canvasScratch.getContext('2d', { willReadFrequently: true });
          }
          if (!canvasScratchCtx) throw new Error('no context');
          canvasScratchCtx.clearRect(0, 0, 16, 16);
          canvasScratchCtx.drawImage(c, 0, 0, 16, 16);
          var data = canvasScratchCtx.getImageData(0, 0, 16, 16).data;
          var hash = 2166136261, content = false;
          for (var k = 0; k < data.length; k += 4) {
            if (data[k + 3] !== 0) content = true;
            for (var q = 0; q < 4; q++) { hash ^= data[k + q]; hash = Math.imul(hash, 16777619) >>> 0; }
          }
          if (!content) {
            rec.status = 'unreadable';
            rec.hash = null;
            rec.changedAt = -Infinity;
          } else {
            if (rec.hash !== null && rec.hash !== hash) rec.changedAt = now;
            rec.hash = hash;
            rec.status = 'static';
          }
        } catch (e) {
          rec.status = 'unreadable';
          rec.hash = null;
          rec.changedAt = -Infinity;
          // Reset the scratch bitmap so a tainted canvas cannot affect other tiles.
          try { if (canvasScratch) canvasScratch.width = 16; } catch (e2) {}
        }
      }
      // Bridge short breaths so the microphone and speaking clock stay active through a sentence.
      var changing = rec.status !== 'unreadable' && now - rec.changedAt <= 1300;
      var idx = d.reasons.indexOf('tile-canvas');
      if (idx >= 0) d.reasons.splice(idx, 1);
      var canvasLit = changing || rec.status === 'unreadable';
      if (canvasLit) d.reasons.push('tile-canvas');
      d.speaking = canvasLit || !!d.otherSpeaking;
    }
    canvasSamples = next;
  }

  function canvasAnimFor(tile) {
    var cs = tile.querySelectorAll('canvas');
    if (!cs.length) return 'none';
    for (var i = 0; i < cs.length; i++) {
      var rec = canvasSamples.get(cs[i]);
      if (rec) {
        if (rec.status === 'unreadable') return 'unreadable';
        return performance.now() - rec.changedAt <= 600 ? 'changing' : 'static';
      }
    }
    return 'static';
  }

  // Short, anonymous fingerprint of a tile's speaking candidates, for diagnostics.
  function speakFingerprint(tile, img) {
    try {
      if (!tile || !img) return '';
      function h(str) { var x = 5381; for (var i = 0; i < str.length; i++) x = ((x << 5) + x + str.charCodeAt(i)) >>> 0; return x.toString(16).slice(0, 6); }
      function col(c) { var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c || ''); return m ? [m[1], m[2], m[3]].map(function (v) { return (+v).toString(16).padStart(2, '0'); }).join('') : '-'; }
      var ir = img.getBoundingClientRect();
      var chain = [], el = img, cls = 0, anims = [], shadow = false, depth = 0;
      while (el && el !== tile && depth < 8) {
        cls += el.classList ? el.classList.length : 0;
        var cs = getComputedStyle(el);
        if (cs.animationName && cs.animationName !== 'none') anims.push(cs.animationName.split(',')[0].trim());
        if (cs.boxShadow && cs.boxShadow !== 'none') shadow = true;
        el = el.parentElement; depth++;
      }
      try {
        if (tile.getAnimations) tile.getAnimations({ subtree: true }).forEach(function (a) { var n = a.animationName || a.transitionProperty || 'anim'; if (anims.indexOf(n) < 0) anims.push(n); });
      } catch (e) {}
      var role = [];
      var svgs = tile.querySelectorAll('svg');
      for (var i = 0; i < svgs.length; i++) {
        var sr = svgs[i].getBoundingClientRect();
        if (sr.top < ir.bottom - 2) continue;
        var d = Array.prototype.map.call(svgs[i].querySelectorAll('path, rect, line, circle'), function (q) { return (q.getAttribute('d') || '') + (q.getAttribute('width') || '') + (q.getAttribute('height') || ''); }).join('|');
        var scs = getComputedStyle(svgs[i]);
        role.push('svg#' + h(d) + '/' + col(scs.color) + '/' + Math.round(sr.width) + 'x' + Math.round(sr.height) + (svgs[i].querySelector('animate, animateTransform') ? '/anim' : ''));
      }
      var bars = [];
      var leaves = tile.querySelectorAll('span, div');
      for (var j = 0; j < leaves.length; j++) {
        var n = leaves[j];
        if (n.children.length) continue;
        var nr = n.getBoundingClientRect();
        if (nr.top < ir.bottom - 2 || nr.width <= 0 || nr.width > 8) continue;
        var ncs = getComputedStyle(n);
        bars.push(Math.round(nr.width) + 'x' + Math.round(nr.height) + '/' + col(ncs.backgroundColor) + (ncs.animationName && ncs.animationName !== 'none' ? '/' + ncs.animationName : ''));
      }
      return 'cls=' + cls + ' anim=[' + anims.slice(0, 4).join(',') + '] shadow=' + (shadow ? 'Y' : 'n') +
        ' roleIcon=[' + role.join(';') + '] bars=[' + bars.slice(0, 4).join(';') + '] canvas=' + (tile.querySelector('canvas') ? 'Y' : 'n') + ' canvasAnim=' + canvasAnimFor(tile);
    } catch (e) { return 'fp-error'; }
  }

  function detectSpeaking(tile, img) {
    var reasons = [];
    var nodes = [tile].concat(Array.prototype.slice.call(tile.querySelectorAll('*'), 0, 160));
    var sigParts = [];
    var ringFound = false, svgWave = false, textFlag = false, eqBars = 0;

    var styles = new Map();
    var imgParent = img.parentElement;
    var imgGrandparent = imgParent && imgParent.parentElement;
    function styleOf(n) {
      var cs = styles.get(n);
      if (!cs) { cs = getComputedStyle(n); styles.set(n, cs); }
      return cs;
    }
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var ariaLabel = n.getAttribute ? n.getAttribute('aria-label') : null;
      var titleLabel = n.getAttribute ? n.getAttribute('title') : null;
      var aria = (ariaLabel || titleLabel) ? ((ariaLabel || '') + ' ' + (titleLabel || '')).toLowerCase() : ' ';
      if (aria.length > 1 && /\b(speaking|talking)\b/.test(aria) && !/\bnot\s+(speaking|talking)\b/.test(aria) && !/start speaking|request/.test(aria)) {
        textFlag = true;
      }
      if (n !== tile && n.children.length === 0) {
        var rawText = n.textContent || '';
        if (rawText.length >= 7) {
          var t = rawText.trim().toLowerCase();
          if (t === 'speaking' || t === 'talking') textFlag = true;
        }
        if (n.tagName === 'SPAN' || n.tagName === 'DIV') {
          var bcs = styleOf(n);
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
        var scs = styleOf(n);
        var scol = parseRGB(scs.color) || parseRGB(scs.fill);
        if (bars >= 3 && scol && scol.a > 0.2 && saturation(scol) > 0.35) svgWave = true;
      }

      // ring / pulse around the avatar: colored border, outline, box-shadow, or pulsing colored circle
      if (n === img || n.contains(img) || (imgParent && imgParent.contains(n)) || (imgGrandparent && imgGrandparent.contains(n))) {
        var cs = styleOf(n);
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
    // New X Space tiles: speaking is shown by
    //  - expanded grid: 3 small purple bars (span.animate-pulse, bg-current) beside the role label;
    //  - dock tiles: purple rings (.spaces-voice-rings) behind the avatar, animated only while
    //    the wrapper has data-pulsing (rings stay in the DOM, transparent, when not speaking).
    var pulseBars = 0, voiceRing = false;
    for (var q = 0; q < nodes.length; q++) {
      var e = nodes[q];
      if (!e.classList) continue;
      if (e.classList.contains('spaces-voice-rings')) {
        var rcs = styleOf(e);
        if (e.hasAttribute('data-pulsing') && parseFloat(rcs.opacity) > 0.05) voiceRing = true;
        continue;
      }
      if (e.classList.contains('animate-pulse') && e.children.length === 0) {
        var pr = e.getBoundingClientRect();
        if (pr.width >= 1 && pr.width <= 8 && pr.height >= 2 && pr.height <= 26) pulseBars++;
      }
    }
    var newWave = pulseBars >= 2 || voiceRing;
    var barWave = eqBars >= 2;
    if (newWave) reasons.push(voiceRing ? 'voice-rings' : 'pulse-bars');
    if (textFlag) reasons.push('text');
    if (svgWave) reasons.push('svg-wave');
    if (barWave) reasons.push('eq-bars');
    if (ringFound) reasons.push('ring');
    // Role-row icon (live X dock, Dec 31): idle/muted speakers show the red mic-slash svg, but while
    // someone talks X swaps in purple (#7856ff) audio bars (three thin bars, or three dots at the low
    // point of the pulse). Detect those by colour + shape, independent of class names or animation.
    var canvasWave = tileCanvasSpeaking(tile, img, styleOf);
    var roleWave = roleRowSpeaking(tile, img, styleOf);
    if (roleWave) reasons.push(roleWave);
    return { speaking: textFlag || svgWave || barWave || ringFound || newWave || !!roleWave, canvas: canvasWave, reasons: reasons, signature: sigParts.join('|') };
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
      // (Leave without a React/Request button is not reliable: hosts and some layouts lack it too.)
    } catch (e) {}
    return false;
  }

  // Full scan. Returns { root, found, people: [...] }
  var prevSig = new Map(); // key -> { sig, changes: [timestamps] }
  function scanSpace() {
    scanTileCounts = new Map();
    try { return scanSpaceContents(); }
    finally { scanTileCounts = null; }
  }
  function scanSpaceContents() {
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
      if (r.width < 24 || r.width > 220) continue; // skip tiny icons (e.g. 16px affiliation badges) and big banners
      if (img.closest('#xshtick-host')) continue;
      if (isEmbeddedPostImage(img, root)) continue;
      var tile = tileFor(img, root);
      var src = img.currentSrc || img.src || '';
      var textBits = ownTextBits(tile);
      var nm = nameFor(tile, img, textBits);
      var key = pfpKey(src) || ('name:' + nm.name);
      // Everyone with X's default egg avatar shares one image URL; key them by identity instead.
      if (/default_profile/.test(src)) key = 'default:' + (nm.handle ? 'h:' + nm.handle.toLowerCase() : 'n:' + nm.name);
      if (byKey.has(key)) continue;

      var bits = textBits;
      var role = roleFromText(bits);
      var roleRule = role ? 'label' : '';
      var ariaAll = ((tile.getAttribute('aria-label') || '') + ' ' + (img.getAttribute('aria-label') || '')).toLowerCase();
      if (!role) {
        if (/\bco-?host\b/.test(ariaAll)) role = 'cohost';
        else if (/\bhost\b/.test(ariaAll)) role = 'host';
        else if (/\bspeaker\b/.test(ariaAll)) role = 'speaker';
        else if (/\blistener\b/.test(ariaAll)) role = 'listener';
        if (role) roleRule = 'label';
      }
      // A heading inside the tile (tile grew to its whole section) beats a heading found before the tile.
      var section = headingRoleInside(tile, img) || sectionFor(tile, root);
      if (!role && section === 'listeners') role = 'listener';
      if (!role && section === 'requests') role = 'listener';
      if (!role && (section === 'speaker' || section === 'speakers')) role = 'speaker';
      if (!role && section === 'host') role = 'host';
      if (!role && section === 'cohost') role = 'cohost';
      if (role && !roleRule) roleRule = 'heading';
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
        roleRule: roleRule || 'none',
        section: section,
        speaking: sp.speaking,
        otherSpeaking: sp.speaking,
        speakCanvas: sp.canvas,
        pulsing: pulsing,
        reasons: sp.reasons.concat(pulsing ? ['pulse'] : []),
        tile: tile,
        img: img,
        order: i
      });
    }
    result.people = Array.from(byKey.values());
    inferStageFromLayout(result);
    if (canvasSamples.size || result.people.some(function (p) { return !!p.speakCanvas; })) {
      sampleStageCanvases(splitRoles(result).stage);
    }
    if (prevSig.size > 400) prevSig.clear();
    return result;
  }


  // Layout-based stage inference (role-agnostic fallback).
  // Some X layouts do not print a role under every stage participant: the dock grid labels only
  // Host and Co-host, and the host "Guests" list labels nobody (roles are section headings).
  // If stage people carry no role, they used to fall into the audience. Use structure instead:
  //  - participants placed before the "Listeners" heading / "N listening" divider are on stage;
  //  - participants in the same grid/list container as a known Host or Co-host are on stage.
  function isBefore(a, b) {
    return !!(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
  }
  function listenerBoundary(root, people) {
    var best = null;
    var nodes = root.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"], button, [role="button"], span, div');
    for (var i = 0; i < nodes.length && i < 4000; i++) {
      var n = nodes[i];
      if (n.closest('#xshtick-host')) continue;
      var t = (n.textContent || '').trim();
      if (!t || t.length > 48) continue;
      var isHeading = /^listeners\b/i.test(t);
      var isCount = /\b\d[\d.,]*\s*[KMB]?\s+(listening|tuned in)\b/i.test(t);
      if (!isHeading && !isCount) continue;
      // A "N listening" count at the very top of the panel (before every participant) is a header, not a divider.
      var anyBefore = false;
      for (var p = 0; p < people.length; p++) {
        if (people[p].img && isBefore(people[p].img, n)) { anyBefore = true; break; }
      }
      if (!anyBefore) continue;
      if (!best || isBefore(n, best)) best = n;
    }
    return best;
  }
  function inferStageFromLayout(result) {
    var ppl = result.people;
    if (!ppl.length || !result.root) return;
    var root = result.root;
    var stageKnown = ppl.filter(function (p) { return p.role === 'host' || p.role === 'cohost' || p.role === 'speaker'; });
    var unlabeled = ppl.filter(function (p) { return !p.role; });
    if (!unlabeled.length) return;
    var boundary = listenerBoundary(root, ppl);
    // Containers that hold a known stage person and no listener-labelled person.
    var stageContainers = [];
    stageKnown.forEach(function (sp) {
      var el = sp.tile;
      for (var d = 0; d < 4 && el && el !== root; d++) {
        el = el.parentElement;
        if (!el || el === root) break;
        var members = ppl.filter(function (p) { return p.tile && el.contains(p.img || p.tile); });
        if (members.length < 2) continue;
        if (members.some(function (p) { return p.role === 'listener'; })) break;
        if (boundary && el.contains(boundary)) break;
        stageContainers.push(el);
        break;
      }
    });
    var promoted = 0;
    unlabeled.forEach(function (p) {
      if (p.section === 'requests' || p.section === 'listeners') return;
      var node = p.img || p.tile;
      var onStage = false;
      for (var c = 0; c < stageContainers.length; c++) {
        if (node && stageContainers[c].contains(node)) { onStage = true; break; }
      }
      if (!onStage && boundary && node && isBefore(node, boundary)) onStage = true;
      if (onStage) { p.role = 'speaker'; p.inferred = true; p.roleRule = 'position'; promoted++; }
    });
    if (promoted) result.rolesSeen = true;
    result.stageInferred = promoted;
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
      if (n.children.length > 0) continue;
      var t = (n.textContent || '').trim();
      if (!t || t.length > 6 || !EMOJI_CHAR_RE.test(t) || /[A-Za-z0-9]/.test(t)) continue;
      if (!visible(n)) continue;
      if (n.closest('[role="menu"], [role="menuitem"]')) continue;
      found.push({ emoji: t, node: n });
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
    var allStage = stage.slice();
    if (stage.length > MAX_STAGE) { crowd = stage.slice(MAX_STAGE).concat(crowd); stage = stage.slice(0, MAX_STAGE); }
    return { stage: stage, allStage: allStage, crowd: crowd.slice(0, MAX_CROWD), baseCrowd: crowd, crowdTotal: crowd.length };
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
    out.push('eq: ' + getEqDiagnostic());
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
  var renderScale = 1, qualityTime = 0, qualityFrames = 0, qualityGoodTime = 0;
  var qualityRecoveryDelay = 15000;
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
    isReplay: false,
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
  function releasePersonImage(p) {
    var img = p.pendingImg || p.img;
    if (img) {
      img.onload = null;
      img.onerror = null;
      if (p.pendingImg) { try { img.removeAttribute('src'); } catch (e) {} }
    }
    p.pendingImg = null;
    p.img = null;
    p.imgOk = false;
    if (p.headCache) {
      p.headCache.canvas.width = 0;
      p.headCache.canvas.height = 0;
      p.headCache = null;
    }
  }

  function loadImage(p) {
    releasePersonImage(p);
    if (!p.imgUrl) return;
    var img = new Image();
    img.decoding = 'async';
    p.pendingImg = img;
    img.onload = function () {
      if (p.pendingImg !== img) return;
      p.pendingImg = null;
      img.onload = null; img.onerror = null;
      if (img.naturalWidth > 1) { p.img = img; p.imgOk = true; }
    };
    img.onerror = function () {
      if (p.pendingImg !== img) return;
      p.pendingImg = null;
      img.onload = null; img.onerror = null;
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
      mkEl('div', { 'class': 'top-actions' }, [
        mkEl('button', { 'class': 'size-btn', id: 'sizeBtn', type: 'button', title: 'Gutter mode (dock in left margin)', 'aria-label': 'Toggle Gutter or Full stage mode' }, ['◧']),
        mkEl('button', { 'class': 'sfx-btn', id: 'sfxBtn', type: 'button', title: 'Mute stage sounds', 'aria-label': 'Mute stage sounds', 'aria-pressed': 'false' }, ['🔊']),
        mkEl('button', { 'class': 'close-x', id: 'closeX', type: 'button', title: 'Close (Esc)' }, ['✕ Close'])
      ]),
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
    ui.sizeBtn = shadow.getElementById('sizeBtn');
    ui.closeX = shadow.getElementById('closeX');
    ui.sfxBtn = shadow.getElementById('sfxBtn');
    updateSfxBtn();
    updateSizeBtn();
    ui.sizeBtn.addEventListener('click', toggleWindowMode);
    ui.sfxBtn.addEventListener('click', toggleSfxMute);
    ui.closeX.addEventListener('click', closeOverlay);
    canvas.addEventListener('pointermove', onCanvasHover);
    canvas.addEventListener('pointerleave', hideHoverCard);

    // Keep our own key presses from reaching X's keyboard shortcuts while the overlay is open.
    ['keydown', 'keyup', 'keypress'].forEach(function (type) {
      ui.overlay.addEventListener(type, function (e) { e.stopPropagation(); });
    });
  }

  // ------------------------------------------------------------------ Two-mode layout: Full or Gutter
  var LAYOUT_KEY = 'xshtick_layout_v1';
  var winMode = 'full'; // 'full' | 'sidebar' (Gutter)
  try {
    var savedLay = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
    if (savedLay && (savedLay.mode === 'full' || savedLay.mode === 'sidebar')) {
      winMode = savedLay.mode;
    }
  } catch (e) {}

  function saveWindowLayout() {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ mode: winMode })); } catch (e) {}
  }

  function updateSizeBtn() {
    if (!ui.sizeBtn) return;
    if (winMode === 'full') {
      ui.sizeBtn.textContent = '◧';
      ui.sizeBtn.title = 'Gutter mode (dock in left margin)';
    } else {
      ui.sizeBtn.textContent = '⤢';
      ui.sizeBtn.title = 'Full stage mode';
    }
  }

  function computeGutterRect() {
    var vw = window.innerWidth || 1280;
    var vh = window.innerHeight || 800;

    // Always dock in the left margin to the left of X's Home / Explore nav column.
    var navLeft = 0;
    var probes = [
      'header[role="banner"] a[aria-label="X"]',
      '[data-testid="AppTabBar_Home_Link"]',
      'header[role="banner"] a[href="/home"]',
      'header[role="banner"] nav[aria-label="Primary"]',
      'header[role="banner"] nav'
    ];
    for (var i = 0; i < probes.length; i++) {
      var el = document.querySelector(probes[i]);
      if (el) {
        var r = el.getBoundingClientRect();
        if (r && r.left > 80) { navLeft = r.left; break; }
      }
    }
    if (!navLeft) {
      var mainCol = document.querySelector('[data-testid="primaryColumn"], main[role="main"]');
      if (mainCol) {
        var mr = mainCol.getBoundingClientRect();
        if (mr && mr.left > 360) navLeft = mr.left - 275;
      }
    }

    var width = navLeft >= 260
      ? Math.round(Math.min(480, Math.max(280, navLeft - 24)))
      : Math.round(Math.min(420, Math.max(300, vw * 0.22)));

    return {
      left: 10,
      top: 10,
      width: width,
      height: Math.max(360, vh - 20)
    };
  }
  function applyWindowLayout() {
    if (!ui.overlay) return;
    if (winMode === 'full') {
      ui.overlay.classList.remove('custom-rect');
      ui.overlay.style.left = '';
      ui.overlay.style.top = '';
      ui.overlay.style.width = '';
      ui.overlay.style.height = '';
    } else {
      var rect = computeGutterRect();
      ui.overlay.classList.add('custom-rect');
      ui.overlay.style.left = rect.left + 'px';
      ui.overlay.style.top = rect.top + 'px';
      ui.overlay.style.width = rect.width + 'px';
      ui.overlay.style.height = rect.height + 'px';
    }
    updateSizeBtn();
    resize();
  }

  function toggleWindowMode(e) {
    if (e) e.stopPropagation();
    winMode = (winMode === 'full') ? 'sidebar' : 'full';
    saveWindowLayout();
    applyWindowLayout();
  }

  // ------------------------------------------------------------------ Wilhelm scream synth (from Artillery)
  var WIL_G = 0.12;
  var SFX_MUTE_KEY = 'xshtick_sfx_muted';
  var sfxCtx = null, wilV = null, lastWilhelmAt = 0;
  var sfxMuted = false;
  try { sfxMuted = localStorage.getItem(SFX_MUTE_KEY) === '1'; } catch (e) {}

  function updateSfxBtn() {
    if (!ui.sfxBtn) return;
    ui.sfxBtn.textContent = sfxMuted ? '🔇' : '🔊';
    ui.sfxBtn.classList.toggle('muted', sfxMuted);
    var lbl = sfxMuted ? 'Unmute stage sounds' : 'Mute stage sounds';
    ui.sfxBtn.title = lbl;
    ui.sfxBtn.setAttribute('aria-label', lbl);
    ui.sfxBtn.setAttribute('aria-pressed', sfxMuted ? 'true' : 'false');
  }

  function toggleSfxMute(e) {
    if (e) e.stopPropagation();
    sfxMuted = !sfxMuted;
    try { localStorage.setItem(SFX_MUTE_KEY, sfxMuted ? '1' : '0'); } catch (err) {}
    if (sfxMuted) wilStop();
    else ensureSfxCtx();
    updateSfxBtn();
  }

  function ensureSfxCtx() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!sfxCtx) {
      try { sfxCtx = new AC(); } catch (e) { return null; }
    }
    if (sfxCtx.state === 'suspended') {
      try { sfxCtx.resume(); } catch (e) {}
    }
    return sfxCtx;
  }

  function wilStop() {
    var v = wilV;
    wilV = null;
    if (!v) return;
    try {
      var t = v.a.currentTime;
      v.out.gain.cancelScheduledValues(t);
      v.out.gain.setValueAtTime(v.out.gain.value, t);
      v.out.gain.linearRampToValueAtTime(0, t + 0.05);
      v.src.forEach(function (x) { try { x.stop(t + 0.07); } catch (e) {} });
      setTimeout(function () { try { v.out.disconnect(); } catch (e) {} }, 200);
    } catch (e) {}
  }

  function sfxWilhelm() {
    if (sfxMuted) return;
    var now = performance.now();
    if (now - lastWilhelmAt < 1200) return;
    var a = ensureSfxCtx();
    if (!a || a.state === 'closed') return;
    lastWilhelmAt = now;
    try {
      wilStop();
      var sr = a.sampleRate, d = 1.15;
      if (!a._wil) {
        var s = 42;
        var rnd = function () { s = (s * 16807) % 2147483647; return s / 2147483647; };
        var K = [[0, 230], [0.07, 500], [0.30, 600], [0.42, 470], [0.75, 360], [1.15, 250]];
        var N = Math.ceil(d * 200), cur = new Float32Array(N);
        var jv = 0;
        for (var i = 0; i < N; i++) {
          var t = i / 200;
          var k = 0;
          while (k < K.length - 2 && t > K[k + 1][0]) k++;
          var p = K[k], q = K[k + 1];
          var u = Math.min(1, Math.max(0, (t - p[0]) / (q[0] - p[0])));
          var e = u * u * (3 - 2 * u);
          var f = p[1] * Math.pow(q[1] / p[1], e);
          f *= Math.pow(1.32, Math.max(0, Math.min(1, (t - 0.32) / 0.025)) * Math.max(0, Math.min(1, (0.44 - t) / 0.05)));
          jv = jv * 0.85 + (rnd() - 0.5) * 0.5;
          f *= Math.pow(2, (jv + 0.45 * Math.min(1, t / 0.35) * Math.sin(2 * Math.PI * 6.5 * t)) / 12);
          cur[i] = f;
        }
        var L = Math.ceil(sr * d), rb = a.createBuffer(1, L, sr), rc = rb.getChannelData(0);
        var v = 0, h = 0, per = sr / 75;
        for (var i2 = 0; i2 < L; i2++) {
          if (++h >= per) { h = 0; per = sr / (60 + rnd() * 40); v = rnd(); }
          rc[i2] = v * 2 - 1;
        }
        var nb = a.createBuffer(1, L, sr), nc = nb.getChannelData(0);
        for (var i3 = 0; i3 < L; i3++) nc[i3] = rnd() * 2 - 1;
        var C = new Float32Array(1024);
        for (var i4 = 0; i4 < 1024; i4++) {
          var x = i4 / 511.5 - 1;
          C[i4] = Math.tanh(2.2 * x) / Math.tanh(2.2);
        }
        a._wil = { cur: cur, rb: rb, nb: nb, C: C };
      }
      var W = a._wil, t0 = a.currentTime + 0.08;
      var G = function (g) { var n = a.createGain(); n.gain.value = g; return n; };
      var BQ = function (ty, f, q) { var b = a.createBiquadFilter(); b.type = ty; b.frequency.value = f; if (q) b.Q.value = q; return b; };
      var src = [];
      var voice = G(1);
      [[0, 1], [9, 0.35]].forEach(function (pair) {
        var o = a.createOscillator();
        o.type = 'sawtooth';
        o.detune.value = pair[0];
        o.frequency.setValueAtTime(W.cur[0], t0);
        o.frequency.setValueCurveAtTime(W.cur, t0, d);
        o.start(t0);
        o.stop(t0 + d + 0.05);
        o.connect(G(pair[1])).connect(voice);
        src.push(o);
      });
      var rasp = G(1);
      voice.connect(rasp);
      var rs = a.createBufferSource();
      rs.buffer = W.rb;
      var amt = G(0);
      amt.gain.setValueAtTime(0, t0);
      amt.gain.linearRampToValueAtTime(0.55, t0 + 0.12);
      amt.gain.setValueAtTime(0.55, t0 + 0.45);
      amt.gain.linearRampToValueAtTime(0.22, t0 + d);
      rs.connect(BQ('lowpass', 300)).connect(amt).connect(rasp.gain);
      rs.start(t0);
      rs.stop(t0 + d);
      src.push(rs);
      var sh = a.createWaveShaper();
      sh.curve = W.C;
      rasp.connect(G(0.5)).connect(sh);
      var out = G(0), mix = G(1);
      [[800, 700, 6, 1], [1200, 1080, 8, 0.55], [2550, 2450, 10, 0.28], [3400, 3300, 12, 0.12]].forEach(function (f) {
        var b = BQ('bandpass', f[0], f[2]);
        b.frequency.setValueAtTime(f[0], t0);
        b.frequency.setValueAtTime(f[0], t0 + 0.4);
        b.frequency.linearRampToValueAtTime(f[1], t0 + d);
        sh.connect(b).connect(G(f[3] * 3)).connect(mix);
      });
      mix.connect(BQ('highpass', 180)).connect(out);
      var ns = a.createBufferSource();
      ns.buffer = W.nb;
      var bg = G(0);
      bg.gain.setValueAtTime(0, t0);
      bg.gain.linearRampToValueAtTime(0.08, t0 + 0.03);
      bg.gain.linearRampToValueAtTime(0.028, t0 + 0.25);
      bg.gain.linearRampToValueAtTime(0.048, t0 + d * 0.85);
      bg.gain.linearRampToValueAtTime(0, t0 + d);
      ns.connect(BQ('bandpass', 1800, 0.8)).connect(bg).connect(out);
      ns.start(t0);
      ns.stop(t0 + d);
      src.push(ns);
      var A = out.gain, g = WIL_G;
      A.setValueAtTime(0, t0);
      A.linearRampToValueAtTime(g, t0 + 0.05);
      A.linearRampToValueAtTime(g * 0.95, t0 + 0.3);
      A.linearRampToValueAtTime(g * 0.6, t0 + 0.34);
      A.linearRampToValueAtTime(g * 0.85, t0 + 0.4);
      A.linearRampToValueAtTime(g * 0.55, t0 + d * 0.8);
      A.linearRampToValueAtTime(0, t0 + d);
      out.connect(a.destination);
      var me = { a: a, out: out, src: src };
      wilV = me;
      src[0].onended = function () {
        if (wilV === me) wilV = null;
        try { out.disconnect(); } catch (e) {}
      };
    } catch (e) {}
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
    notifyAudioHook(true);
    ensureSfxCtx();
    elevateXLayers();
    ui.overlay.classList.add('open');
    ui.pill.classList.remove('show');
    applyWindowLayout();
    poll();
    pollTimer = setInterval(poll, POLL_MS);
    lastFrame = -Infinity;
    qualityTime = 0; qualityFrames = 0; qualityGoodTime = 0;
    rafId = requestAnimationFrame(loop);
  }

  function closeOverlay() {
    if (!overlayOpen) return;
    overlayOpen = false;
    restoreXLayers();
    ui.overlay.classList.remove('open');
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (resizeTimer) { clearTimeout(resizeTimer); resizeTimer = null; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    state.reactions.length = 0;
    state.reactByPerson.clear();
    state.crowdSlots.length = 0;
    state.mosh = 0;
    hadLiveSpace = false;
    sawEndedCard = false;
    missedPolls = 0;
    prevStageKeys.clear();
    replayStageSlots = [];
    state.isReplay = false;
    replayBall = null;
    wilStop();
    people.forEach(function (p) {
      p.talkTime = 0; p.silence = 0; p.vaderHold = 0; p.vaderGold = false;
      p.speaking = false; p.detected = false; releasePersonImage(p);
    });
    people.clear();
    resetRosterMemory();
    state.stage.length = 0;
    state.crowd.length = 0;
    prevSig.clear();
    tileBaseEmojis.clear();
    tilePrevEmojis.clear();
    recentReactAt.clear();
    lastScan = null;
    hideHoverCard();
    if (ui.hcPfp) ui.hcPfp.removeAttribute('src');
    ['hcBadges', 'hcName', 'hcHandle', 'hcBio'].forEach(function (id) {
      if (ui[id]) ui[id].textContent = '';
    });
    notifyAudioHook(false);
    releaseAudioTap();
    attachReactionObserver(null);
    clearPollScanCache();
    rgbCache.clear();
    cachedSpaceRoot = null;
    truncatedLabels.clear();
    if (demoStage) demoStage.forEach(releasePersonImage);
    if (demoCrowd) demoCrowd.forEach(releasePersonImage);
    stageCat = null;
    eqVals.fill(0);
    state.crowdTotal = 0;
    state.detectedStage = 0;
    state.detectedCrowd = 0;
    state.speakingCount = 0;
    state.level = 0;
    state.anySpeaking = false;
    // Free the full-size backing stores while the overlay is hidden.
    if (canvas) { canvas.width = 0; canvas.height = 0; }
    if (bg) { bg.width = 0; bg.height = 0; }
    suspendAudioContext(audioCtx);
    suspendAudioContext(sfxCtx);
    updatePill();
  }

  function suspendAudioContext(ac) {
    if (!ac || ac.state !== 'running') return;
    try {
      var result = ac.suspend();
      if (result && result.then) {
        result.then(function () {
          // A quick reopen can happen before the asynchronous suspend finishes.
          if (overlayOpen && ac.state === 'suspended') {
            var resumed = ac.resume();
            if (resumed && resumed.catch) resumed.catch(function () {});
          }
        }).catch(function () {});
      }
    } catch (e) {}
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

  function pruneTransientCaches() {
    var activeKeys = null;
    if (people.size > 180 || prevSig.size > 180 || tileBaseEmojis.size > 180) {
      activeKeys = new Set();
      for (var si = 0; si < state.stage.length; si++) activeKeys.add(state.stage[si].key);
      for (var ci = 0; ci < state.crowd.length; ci++) activeKeys.add(state.crowd[ci].key);
    }
    if (activeKeys && people.size > 180) {
      people.forEach(function (p, k) {
        if (!activeKeys.has(k)) { releasePersonImage(p); people.delete(k); }
      });
    }
    if (activeKeys && prevSig.size > 180) {
      prevSig.forEach(function (_v, k) { if (!activeKeys.has(k)) prevSig.delete(k); });
    }
    if (activeKeys && tileBaseEmojis.size > 180) {
      tileBaseEmojis.forEach(function (_v, k) { if (!activeKeys.has(k)) tileBaseEmojis.delete(k); });
      tilePrevEmojis.forEach(function (_v, k) { if (!activeKeys.has(k)) tilePrevEmojis.delete(k); });
    }
    if (recentReactAt.size > 120) {
      var cutoff = performance.now() - 10000;
      recentReactAt.forEach(function (ts, k) { if (ts < cutoff) recentReactAt.delete(k); });
    }
  }

  // Reuse a recent scan only while the Space DOM is unchanged.
  // Periodic full scans also catch changes caused solely by CSS animations.
  var pollScanCache = null, pollScanAt = 0, pollScanUrl = '', pollScanObserver = null;

  function clearPollScanCache() {
    if (pollScanObserver) { pollScanObserver.disconnect(); pollScanObserver = null; }
    pollScanCache = null;
    pollScanAt = 0;
    pollScanUrl = '';
  }

  function scanMutationsAffectCache(records) {
    if (!pollScanCache || !pollScanCache.root) return false;
    var root = pollScanCache.root;
    for (var i = 0; i < records.length; i++) {
      var m = records[i], t = m.target;
      if (root === t || root.contains(t)) return true;
      if (m.type === 'attributes' && t.contains && t.contains(root)) return true;
      if (t === document.head || (document.head && document.head.contains(t))) return true;
    }
    return false;
  }

  function refreshCachedSpeaking(scan, now) {
    // Keep the stage selection with this scan; clearing the scan cache releases it too.
    if (!scan.pollStage) scan.pollStage = splitRoles(scan).stage.slice(0, MAX_STAGE);
    var stage = scan.pollStage;
    for (var i = 0; i < stage.length; i++) {
      var d = stage[i];
      if (!d.tile || !d.img || !d.tile.isConnected || !d.img.isConnected) {
        d.speaking = false;
        d.speakCanvas = null;
        d.pulsing = false;
        continue;
      }
      var sp = detectSpeaking(d.tile, d.img);
      d.speakCanvas = sp.canvas;
      d.otherSpeaking = sp.speaking;
      var ps = prevSig.get(d.key);
      if (!ps) { ps = { sig: sp.signature, changes: [] }; prevSig.set(d.key, ps); }
      if (ps.sig !== sp.signature) { ps.changes.push(now); ps.sig = sp.signature; }
      ps.changes = ps.changes.filter(function (t) { return now - t < 2500; });
      d.speaking = sp.speaking;
      d.pulsing = ps.changes.length >= 3;
      d.reasons = sp.reasons.concat(d.pulsing ? ['pulse'] : []);
    }
    if (canvasSamples.size || stage.some(function (p) { return !!p.speakCanvas; })) sampleStageCanvases(stage);
  }


  // ---- stable roster: grace period, current user, empty-stage watch ----------
  var GRACE_MS = 3000;          // keep someone drawn this long after they vanish from a scan (panel re-render / virtualization flicker)
  var rosterMem = new Map();    // key -> { d, group: 'stage'|'crowd', at }
  var rosterSpace = '';
  var selfInfo = { handle: '', pfp: '', at: 0 };
  var selfSeen = null;          // { d, group, at } last time the current user was parsed in this Space
  var stageWatch = { since: 0, tries: 0, last: 0 };

  function resetRosterMemory() {
    rosterMem.clear();
    selfSeen = null;
    rosterSpace = '';
    stageWatch.since = 0; stageWatch.tries = 0;
  }

  // The logged-in user, read from X's own account switcher / profile link (read-only).
  function currentUser() {
    var now = performance.now();
    if (selfInfo.at && now - selfInfo.at < 5000) return selfInfo;
    selfInfo.at = now;
    var handle = '', pfp = '';
    var btn = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    if (btn) {
      var m = /@([A-Za-z0-9_]{1,15})/.exec(btn.textContent || '');
      if (m) handle = m[1];
      var im = btn.querySelector('img[src*="profile_images"], img[src*="default_profile"]');
      if (im) pfp = pfpKey(im.currentSrc || im.src || '');
    }
    if (!handle) {
      var link = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
      var lm = link && /^\/([A-Za-z0-9_]{1,15})$/.exec(link.getAttribute('href') || '');
      if (lm) handle = lm[1];
    }
    selfInfo.handle = handle ? handle.toLowerCase() : '';
    selfInfo.pfp = pfp && !/default_profile/.test(pfp) ? pfp : '';
    return selfInfo;
  }
  function isSelf(d) {
    var me = currentUser();
    if (!me.handle && !me.pfp) return false;
    if (me.handle && d.handle && d.handle.toLowerCase() === me.handle) return true;
    if (me.pfp && d.src && pfpKey(d.src) === me.pfp) return true;
    return false;
  }

  // Keep people who briefly drop out of a scan, and keep the current user while the Space panel is up.
  function stabilizeRoster(stageData, crowdAll, scan) {
    var now = performance.now();
    var space = location.pathname;
    if (space !== rosterSpace) { resetRosterMemory(); rosterSpace = space; }
    var present = new Set();
    stageData.forEach(function (d) { present.add(d.key); rosterMem.set(d.key, { d: d, group: 'stage', at: now }); if (isSelf(d)) selfSeen = { d: d, group: 'stage', at: now }; });
    crowdAll.forEach(function (d) { present.add(d.key); rosterMem.set(d.key, { d: d, group: 'crowd', at: now }); if (isSelf(d)) selfSeen = { d: d, group: 'crowd', at: now }; });
    var keptStage = [], keptCrowd = [];
    rosterMem.forEach(function (m, k) {
      if (present.has(k)) return;
      // Anonymous listeners are not listed in the grid, so never pin the current user there.
      var isMe = selfSeen && selfSeen.d.key === k && !(scan && scan.anonymous);
      if (now - m.at <= GRACE_MS || isMe) {
        (m.group === 'stage' ? keptStage : keptCrowd).push(m.d);
        present.add(k);
      } else if (now - m.at > 60000) {
        rosterMem.delete(k);
      }
    });
    // Current user seen earlier in this Space but not kept above (e.g. their key changed): restore them.
    if (selfSeen && !present.has(selfSeen.d.key) && !(scan && scan.anonymous)) {
      var already = stageData.concat(crowdAll).some(isSelf);
      if (!already) (selfSeen.group === 'stage' ? keptStage : keptCrowd).push(selfSeen.d);
    }
    var stage = stageData.concat(keptStage);
    var crowd = crowdAll.concat(keptCrowd);
    // Make sure the current user is not cut off by the audience cap or the narrow (30) visible limit.
    var limit = Math.min(MAX_CROWD, 30);
    var selfIdx = -1;
    for (var i = 0; i < crowd.length; i++) if (isSelf(crowd[i])) { selfIdx = i; break; }
    if (selfIdx >= limit) {
      var me = crowd.splice(selfIdx, 1)[0];
      crowd.splice(Math.max(0, limit - 1), 0, me);
    }
    return { stage: stage, crowd: crowd };
  }

  // If the Space panel shows people but nobody is on stage, keep rescanning (with backoff) instead of
  // staying stuck on an empty stage, e.g. when the panel renders late on a slow first load.
  function updateStageWatch(scan, stageCount) {
    var now = performance.now();
    var stuck = scan && scan.found && scan.people.length > 0 && stageCount === 0;
    if (!stuck) { stageWatch.since = 0; stageWatch.tries = 0; return; }
    if (!stageWatch.since) stageWatch.since = now;
    var wait = Math.min(4000, 250 * Math.pow(2, Math.min(stageWatch.tries, 4)));
    if (now - stageWatch.last >= wait) {
      stageWatch.last = now;
      stageWatch.tries++;
      pollScanAt = -Infinity;
    }
  }

  // Sanitized outline of X's Space panel for debugging host/co-host layouts.
  // Only structure: tags, roles, data-testids, heading tags, image counts and sizes. No names, handles or text.
  function panelDiag() {
    var scan;
    try { scan = scanSpace(); } catch (e) { return 'scan failed'; }
    var root = scan.root || findSpaceRoot();
    if (!root) return 'No Space panel found.';
    var split = splitRoles(scan);
    var lines = [];
    var rr = root.getBoundingClientRect();
    var ver = '?';
    try { ver = chrome.runtime.getManifest().version; } catch (e) {}
    function tag(el) {
      var t = el.tagName.toLowerCase();
      if (el.getAttribute('role')) t += '[role=' + el.getAttribute('role') + ']';
      if (el.getAttribute('data-testid')) t += '[testid=' + el.getAttribute('data-testid') + ']';
      return t;
    }
    function size(el) { var r = el.getBoundingClientRect(); return Math.round(r.width) + 'x' + Math.round(r.height); }
    lines.push('Xshtick panel diag v' + ver + ' root=' + tag(root) + ' ' + size(root) + ' viewport=' + window.innerWidth + 'x' + window.innerHeight);
    lines.push('people=' + scan.people.length + ' rolesSeen=' + scan.rolesSeen + ' stage=' + split.stage.length + ' crowd=' + split.crowdTotal +
      ' inferred=' + (scan.stageInferred || 0) + ' anonymous=' + !!scan.anonymous);
    var counts = {};
    scan.people.forEach(function (p) { var k = (p.role || 'none') + (p.section ? '/' + p.section : '') + (p.inferred ? '(inferred)' : ''); counts[k] = (counts[k] || 0) + 1; });
    lines.push('roles: ' + Object.keys(counts).map(function (k) { return k + '=' + counts[k]; }).join(', '));
    var embedded = 0;
    var allImgs = root.querySelectorAll('img[src*="profile_images"], img[src*="default_profile"]');
    for (var ei = 0; ei < allImgs.length; ei++) if (isEmbeddedPostImage(allImgs[ei], root)) embedded++;
    lines.push('profile images=' + allImgs.length + ' in embedded posts (ignored)=' + embedded);
    var SAFE = /^(host|co-?hosts?|speakers?|listeners?|requests?( to speak)?|requested|muted|leave|end|request|listening)$/i;
    function safeText(el) {
      var out = [];
      var nodes = el.querySelectorAll('span, div, p');
      for (var i = 0; i < nodes.length && out.length < 4; i++) {
        var n = nodes[i];
        var direct = '';
        for (var k = 0; k < n.childNodes.length; k++) if (n.childNodes[k].nodeType === 3) direct += n.childNodes[k].nodeValue;
        direct = direct.trim();
        if (direct && SAFE.test(direct)) out.push(direct);
      }
      return out;
    }
    lines.push('-- participant tiles (first 16) --');
    scan.people.slice(0, 16).forEach(function (p, idx) {
      var img = p.img;
      var chain = [], el = img;
      for (var d = 0; d < 4 && el && el !== p.tile; d++) { el = el.parentElement; if (el) chain.push(tag(el) + ' ' + size(el)); }
      var alt = (img.getAttribute('alt') || '');
      var altKind = !alt ? 'none' : /^avatar$/i.test(alt) ? 'Avatar' : /^@/.test(alt) ? '@handle' : 'other(' + alt.length + ')';
      var bits = ownTextBits(p.tile);
      var speakingBits = [];
      if (p.tile.querySelector('.spaces-voice-rings')) speakingBits.push('rings' + (p.tile.querySelector('.spaces-voice-rings[data-pulsing]') ? '+pulsing' : ''));
      if (p.tile.querySelector('.animate-pulse')) speakingBits.push('pulse');
      if (p.tile.querySelector('svg')) speakingBits.push('svg');
      lines.push('#' + (idx + 1) + ' role=' + (p.role || 'none') + ' name=' + (p.name === 'Guest' ? 'Guest' : 'yes') + ' handle=' + (p.handle ? 'yes' : 'no') +
        ' alt=' + altKind + ' img=' + size(img) + ' tile=' + tag(p.tile) + ' ' + size(p.tile) + ' bits=' + bits.length +
        ' safe=[' + safeText(p.tile).join(',') + '] speak=' + (p.speaking ? 'Y' : 'n') + ' [' + (p.reasons || []).join(',') + '] ' + speakingBits.join('+') +
        ' up: ' + chain.join(' < '));
    });
    lines.push('-- outline (structural, depth<=9, max 70) --');
    var nodes = root.querySelectorAll('*');
    var shown = 0;
    for (var i = 0; i < nodes.length && shown < 70; i++) {
      var n = nodes[i];
      if (n.closest('#xshtick-host')) continue;
      var t = n.tagName.toLowerCase();
      var interesting = /^(h[1-6]|section|nav|ul|li|button|img)$/.test(t) || n.getAttribute('role') || n.getAttribute('data-testid');
      if (!interesting) continue;
      var depth = 0, q = n;
      while (q && q !== root && depth < 20) { depth++; q = q.parentElement; }
      if (depth > 9) continue;
      var bits2 = tag(n);
      if (t === 'img') {
        var src = n.getAttribute('src') || n.getAttribute('srcset') || '';
        bits2 += /profile_images/.test(src) ? '[pfp]' : /default_profile/.test(src) ? '[default-pfp]' : '[img]';
        if (isEmbeddedPostImage(n, root)) bits2 += '[post]';
      } else if (t === 'button' || /^h[1-6]$/.test(t)) {
        var tx = (n.textContent || '').trim();
        if (SAFE.test(tx)) bits2 += ' "' + tx + '"';
      }
      lines.push(new Array(depth + 1).join(' ') + bits2 + ' ' + size(n));
      shown++;
    }
    var out = lines.join('\n');
    try { console.log(out); } catch (e) {}
    return out;
  }

  function scanForPoll() {
    var now = performance.now();
    if (pollScanObserver && scanMutationsAffectCache(pollScanObserver.takeRecords())) pollScanAt = -Infinity;
    if (pollScanCache && pollScanCache.root && pollScanCache.root.isConnected &&
        pollScanUrl === location.href && now - pollScanAt < 1000) {
      refreshCachedSpeaking(pollScanCache, now);
      return pollScanCache;
    }
    var scan = scanSpace();
    // Never cache a scan that found people but nobody on stage: keep rescanning so late or
    // re-rendered speaker tiles are picked up on the very next poll.
    var cacheStage = 0;
    if (scan.found && scan.people.length) { try { cacheStage = splitRoles(scan).stage.length; } catch (e) { cacheStage = 0; } }
    pollScanCache = scan.found && scan.people.length && cacheStage > 0 ? scan : null;
    updateStageWatch(scan, cacheStage);
    pollScanAt = now;
    pollScanUrl = location.href;
    if (pollScanCache && !pollScanObserver && typeof MutationObserver !== 'undefined') {
      pollScanObserver = new MutationObserver(function (records) {
        if (scanMutationsAffectCache(records)) pollScanAt = -Infinity;
      });
      pollScanObserver.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, characterData: true
      });
    }
    return scan;
  }

  function poll() {
    if (!overlayOpen) return;
    var scan;
    try { scan = scanForPoll(); } catch (e) { clearPollScanCache(); scan = { root: null, found: false, people: [], rolesSeen: false }; }
    lastScan = scan;
    applyScan(scan);
    pruneTransientCaches();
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

  var missedPolls = 0, hadLiveSpace = false, sawEndedCard = false, prevStageKeys = new Set(), replayStageSlots = [];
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
    if (!overlayOpen || !hadLiveSpace || !sawEndedCard || state.demo) return;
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
        if (!sawEndedCard) sfxWilhelm();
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
    var isReplay = isReplayRoot(scan.root);
    var stageData = split.stage;
    var crowdData = split.crowd;
    var crowdTotal = split.crowdTotal;
    if (!isReplayRoot(scan.root)) {
      var stable = stabilizeRoster(stageData, split.baseCrowd || crowdData, scan);
      stageData = stable.stage.slice(0, MAX_STAGE);
      crowdData = stable.crowd.slice(0, MAX_CROWD);
      crowdTotal = Math.max(crowdTotal, stable.crowd.length);
    }

    var prevReplay = state.isReplay;
    state.isReplay = isReplay;
    if (prevReplay !== isReplay && W > 0 && H > 0) renderBackdrop();

    if (isReplay) {
      // On replays: Host sits in a chair center stage (gets speech time & helmets);
      // all other speakers wander around the extended stage like little kids.
      var hostD = null;
      for (var hi = 0; hi < split.allStage.length; hi++) {
        if (split.allStage[hi].role === 'host') { hostD = split.allStage[hi]; break; }
      }
      if (!hostD && split.allStage.length) hostD = split.allStage[0];
      var hostKey = hostD ? personFor(hostD).key : null;
      stageData = hostD ? [hostD] : [];
      var otherSpeakers = split.allStage.filter(function (d) { return personFor(d).key !== hostKey; });
      var seenOther = new Set(otherSpeakers.map(function (d) { return personFor(d).key; }));
      if (hostKey) seenOther.add(hostKey);
      var extraCrowd = (split.baseCrowd || []).filter(function (d) { return !seenOther.has(personFor(d).key); });
      var fullKids = otherSpeakers.concat(extraCrowd);
      crowdData = fullKids.slice(0, MAX_CROWD);
      crowdTotal = fullKids.length;
    } else {
      replayStageSlots = [];
      replayBall = null;
    }

    var nextStageKeys = new Set();
    state.stage = stageData.map(function (d) {
      var p = personFor(d);
      p.detected = d.speaking;
      p.seenAt = now;
      nextStageKeys.add(p.key);
      return p;
    });
    if (!isReplay && prevStageKeys.size > 0 && nextStageKeys.size > 0) {
      var someoneLeft = false;
      prevStageKeys.forEach(function (k) { if (!nextStageKeys.has(k)) someoneLeft = true; });
      if (someoneLeft) sfxWilhelm();
    }
    prevStageKeys = nextStageKeys;
    state.crowd = crowdData.map(function (d) { var p = personFor(d); p.detected = false; p.seenAt = now; return p; });
    state.crowdTotal = crowdTotal;
    state.detectedStage = state.stage.length;
    state.detectedCrowd = crowdTotal;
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
    DPR = Math.min(window.devicePixelRatio || 1, 1.5) * renderScale;
    W = (ui.overlay && ui.overlay.clientWidth) ? ui.overlay.clientWidth : window.innerWidth;
    VH = (ui.overlay && ui.overlay.clientHeight) ? ui.overlay.clientHeight : window.innerHeight;
    H = VH;
    canvas.style.height = H + 'px';
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    bg.width = canvas.width; bg.height = canvas.height;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    bgCtx.setTransform(DPR, 0, 0, DPR, 0, 0);

    var narrow = W < 560;
    var portrait = H > W * 1.1;
    L.narrow = narrow;
    if (ui.overlay) ui.overlay.classList.toggle('compact', narrow);
    if (ui.closeX) ui.closeX.textContent = narrow ? '✕' : '✕ Close';
    L.stageTop = H * (narrow ? 0.50 : (portrait ? 0.50 : 0.56));
    L.stageBack = H * (narrow ? 0.30 : (portrait ? 0.43 : 0.48));
    L.curtainW = narrow ? Math.max(18, W * 0.065) : Math.max(40, W * (portrait ? 0.10 : 0.13));
    L.trussY = H * (narrow ? 0.06 : 0.07);
    L.stageScale = narrow
      ? Math.max(0.46, Math.min(0.86, Math.min(W / 620, H / 720)))
      : Math.max(0.55, Math.min(1.35, Math.min(W / 1100, H / 680)));
    L.crowdScale = L.stageScale * (narrow ? 0.78 : 0.72);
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

    if (state.isReplay) {
      // Extended warm wooden stage floor all the way to the bottom of the screen
      var rFloor = c.createLinearGradient(0, L.stageBack, 0, H);
      rFloor.addColorStop(0, '#5a3418');
      rFloor.addColorStop(0.35, '#7a4a22');
      rFloor.addColorStop(0.8, '#663c1b');
      rFloor.addColorStop(1, '#43250f');
      c.fillStyle = rFloor;
      c.fillRect(0, L.stageBack, W, H - L.stageBack);
      // Perspective wood-plank seams extending to the bottom
      c.strokeStyle = 'rgba(0,0,0,0.16)';
      c.lineWidth = 1;
      var cxMid = W / 2;
      for (var rbx = -W * 0.2; rbx <= W * 1.2; rbx += 64) {
        var botX = cxMid + (rbx - cxMid) * 1.45;
        c.beginPath(); c.moveTo(rbx, L.stageBack); c.lineTo(botX, H); c.stroke();
      }
      c.strokeStyle = 'rgba(0,0,0,0.10)';
      for (var rby = L.stageBack + 36; rby < H; rby += 44) {
        c.beginPath(); c.moveTo(0, rby); c.lineTo(W, rby); c.stroke();
      }
      // Subtle back-of-stage baseboard trim
      c.strokeStyle = 'rgba(226,178,90,0.45)';
      c.lineWidth = 2;
      c.beginPath(); c.moveTo(L.curtainW * 0.5, L.stageBack); c.lineTo(W - L.curtainW * 0.5, L.stageBack); c.stroke();
    } else {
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
    }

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
    if (state.isReplay) updateReplayStage(dt);
    else updateCrowd(dt);
    updateStageCat(dt);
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
    var left = L.curtainW + W * (L.narrow ? 0.05 : 0.06);
    var right = W - L.curtainW - W * (L.narrow ? 0.05 : 0.06);
    if (L.narrow && n > 4) {
      var rows = n > 8 ? 3 : 2;
      var perRow = Math.ceil(n / rows);
      var yBack = L.stageBack + (L.stageTop - L.stageBack) * 0.22;
      var yFront = L.stageTop - 8 * L.stageScale;
      for (var i = 0; i < n; i++) {
        var p = state.stage[i];
        var row = Math.min(rows - 1, Math.floor(i / perRow));
        var col = i - row * perRow;
        var rowCount = Math.min(perRow, n - row * perRow);
        // Put row 0 (Host, Co-host, primary speakers) in the front row (frac = 1) and overflow speakers behind them
        var frac = rows === 1 ? 1 : 1 - row / (rows - 1);
        var inset = row * 10;
        var rL = left + inset, rR = right - inset;
        p.x = rowCount === 1 ? W / 2 : rL + (rR - rL) * (col + 0.5) / rowCount;
        p.y = yBack + (yFront - yBack) * frac;
        p.scale = L.stageScale * (0.80 + 0.16 * frac) * (perRow >= 5 ? 0.84 : 0.94);
        p.r = 25 * p.scale;
      }
      return;
    }
    for (var j = 0; j < n; j++) {
      var sp = state.stage[j];
      sp.x = n === 1 ? W / 2 : left + (right - left) * (j + 0.5) / n;
      sp.y = L.stageTop - 8 * L.stageScale;
      sp.scale = L.stageScale * (n > 8 ? 0.7 : n > 6 ? 0.8 : n > 4 ? 0.9 : 1);
      sp.r = 26 * sp.scale;
    }
  }

  function visibleCrowdLimit() {
    return L.narrow ? 30 : MAX_CROWD;
  }

  function placeCrowd() {
    var n = Math.min(state.crowd.length, visibleCrowdLimit());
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

    var rows = L.narrow ? (n > 20 ? 5 : n > 14 ? 4 : n > 8 ? 3 : n > 4 ? 2 : 1) : (n > 42 ? 4 : n > 24 ? 3 : n > 8 ? 2 : 1);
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
      var maxRows = L.narrow ? 5 : 4;
      var frontFrac = 0.22;
      var backFrac = Math.min(0.88, frontFrac + (rows - 1) * ((0.88 - frontFrac) / Math.max(1, maxRows - 1)));
      p.homeY = rows === 1 ? top + avail * frontFrac : top + avail * (frontFrac + (backFrac - frontFrac) * depthT);
      p.row = row;
      // Keep crowd heads below the stage apron (stageTop + frontH) with a small margin.
      // Head top is about 59*scale + 2*r above the feet, plus bob; the old fixed fraction put the
      // nearest row heads a few pixels into the apron on large screens.
      var apronBottom = L.stageTop + H * 0.045;
      var headRise = 59 * p.scale + 2 * p.r + 6 * p.scale;
      var minFeet = apronBottom + headRise + Math.max(6, H * 0.008);
      if (p.homeY < minFeet) p.homeY = minFeet;
      if (!p.placed) {
        p.x = p.homeX;
        p.y = p.homeY;
        p.placed = true;
      }
    }
  }

  // ------------------------------------------------------------------ Secret wandering cat easter egg (every 30–60 min)
  var stageCat = null;
  var nextCatIn = 1800 + Math.random() * 1800; // 30 to 60 minutes in seconds
  var CAT_COATS = [
    { body: '#1a1a22', belly: '#f2f2f5', eye: '#7dff9a' }, // tuxedo cat
    { body: '#d97a2b', belly: '#f7c58a', eye: '#6ee07a' }, // orange tabby
    { body: '#6e7380', belly: '#bfc4cf', eye: '#ffd966' }  // smoky gray
  ];

  function updateStageCat(dt) {
    if (!W || !H) return;
    if (!stageCat) {
      nextCatIn -= dt;
      if (nextCatIn <= 0) {
        var dir = Math.random() < 0.5 ? 1 : -1;
        var coat = CAT_COATS[Math.floor(Math.random() * CAT_COATS.length)];
        var yBase = state.isReplay
          ? (L.stageBack + 60 + Math.random() * Math.max(40, H - L.stageBack - 110))
          : (L.stageTop - 10 * L.stageScale);
        stageCat = {
          x: dir > 0 ? L.curtainW * 0.55 : W - L.curtainW * 0.55,
          y: yBase,
          dir: dir,
          speed: (44 + Math.random() * 20) * L.stageScale,
          phase: 0,
          pauseT: 0,
          pausedOnce: false,
          pauseX: W * (0.3 + Math.random() * 0.4),
          coat: coat
        };
      }
      return;
    }
    var c = stageCat;
    if (c.pauseT > 0) {
      c.pauseT -= dt;
      return;
    }
    if (!c.pausedOnce && ((c.dir > 0 && c.x >= c.pauseX) || (c.dir < 0 && c.x <= c.pauseX))) {
      c.pausedOnce = true;
      c.pauseT = 1.6 + Math.random() * 1.8; // brief curious pause mid-stage
      return;
    }
    c.x += c.dir * c.speed * dt;
    c.phase += dt * 10;
    if ((c.dir > 0 && c.x > W - L.curtainW * 0.45) || (c.dir < 0 && c.x < L.curtainW * 0.45)) {
      stageCat = null;
      nextCatIn = 1800 + Math.random() * 1800;
    }
  }

  function drawStageCat() {
    if (!stageCat) return;
    var c = stageCat;
    var s = Math.max(0.7, L.stageScale * 0.92);
    var moving = c.pauseT <= 0;
    var step = moving ? Math.sin(c.phase) : 0;
    var bob = moving ? Math.abs(Math.cos(c.phase)) * 1.8 * s : 0;

    ctx.save();
    ctx.translate(c.x, c.y - bob);
    ctx.scale(c.dir, 1);

    // Shadow
    ctx.fillStyle = 'rgba(0,0,0,0.32)';
    ctx.beginPath();
    ctx.ellipse(0, bob + 2 * s, 17 * s, 4 * s, 0, 0, Math.PI * 2);
    ctx.fill();

    // Swishing curved tail
    var swish = Math.sin(state.time * 4.2) * 5 * s;
    ctx.strokeStyle = c.coat.body;
    ctx.lineWidth = 3.2 * s;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-12 * s, -12 * s);
    ctx.bezierCurveTo(-22 * s, -16 * s, -24 * s, -28 * s + swish * 0.5, -18 * s + swish, -31 * s);
    ctx.stroke();

    // Four animated trotting legs
    ctx.strokeStyle = c.coat.body;
    ctx.lineWidth = 2.6 * s;
    ctx.beginPath();
    // Back legs
    ctx.moveTo(-9 * s, -10 * s); ctx.lineTo((-10 + step * 5) * s, 0);
    ctx.moveTo(-6 * s, -10 * s); ctx.lineTo((-6 - step * 5) * s, 0);
    // Front legs
    ctx.moveTo(7 * s, -10 * s); ctx.lineTo((7 - step * 5) * s, 0);
    ctx.moveTo(10 * s, -10 * s); ctx.lineTo((10 + step * 5) * s, 0);
    ctx.stroke();

    // Sleek cat body
    ctx.fillStyle = c.coat.body;
    ctx.beginPath();
    ctx.ellipse(0, -13 * s, 14 * s, 6.8 * s, 0, 0, Math.PI * 2);
    ctx.fill();
    // Subtle belly/chest patch
    ctx.fillStyle = c.coat.belly;
    ctx.beginPath();
    ctx.ellipse(7 * s, -11.5 * s, 5 * s, 3.6 * s, -0.2, 0, Math.PI * 2);
    ctx.fill();

    // Head
    var hx = 14 * s, hy = -20 * s;
    ctx.fillStyle = c.coat.body;
    ctx.beginPath();
    ctx.arc(hx, hy, 6.5 * s, 0, Math.PI * 2);
    ctx.fill();
    // Pointy ears
    ctx.beginPath();
    ctx.moveTo(hx - 5 * s, hy - 4 * s); ctx.lineTo(hx - 3 * s, hy - 12 * s); ctx.lineTo(hx, hy - 5 * s);
    ctx.moveTo(hx + 1 * s, hy - 5 * s); ctx.lineTo(hx + 5 * s, hy - 12 * s); ctx.lineTo(hx + 6 * s, hy - 4 * s);
    ctx.fill();
    // Glowing eyes & tiny pink nose
    ctx.fillStyle = c.coat.eye;
    ctx.beginPath();
    ctx.arc(hx + 2.2 * s, hy - 1.2 * s, 1.3 * s, 0, Math.PI * 2);
    ctx.arc(hx + 5.0 * s, hy - 1.0 * s, 1.1 * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ff9eb5';
    ctx.beginPath();
    ctx.arc(hx + 6.2 * s, hy + 1.2 * s, 1.0 * s, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  // ------------------------------------------------------------------ Replay stage mode (Host in chair + wandering kid speakers + ball + gibberish bubbles)
  var replayBall = null;
  var replayBubbleCooldown = 0;

  function replayChairPos() {
    var floorTop = L.stageBack + 36;
    var floorBot = H - 34;
    return {
      x: W * 0.5,
      y: floorTop + (floorBot - floorTop) * (L.narrow ? 0.34 : 0.44)
    };
  }

  function isReplayAudioPlaying() {
    // Check live equalizer energy first, then fallback to unpaused <audio> elements
    var sum = 0;
    for (var i = 0; i < EQ_N; i++) sum += eqVals[i];
    if (sum / EQ_N > 0.025) return true;
    var audios = document.querySelectorAll('audio');
    for (var a = 0; a < audios.length; a++) {
      if (audios[a].isConnected && !audios[a].paused && !audios[a].muted && audios[a].volume > 0) return true;
    }
    return false;
  }

  function pickReplayTarget(xMin, xMax, yMin, yMax, chair) {
    for (var tries = 0; tries < 10; tries++) {
      var tx = xMin + Math.random() * (xMax - xMin);
      var ty = yMin + Math.random() * (yMax - yMin);
      var dx = tx - chair.x, dy = (ty - chair.y) * 1.45;
      if (dx * dx + dy * dy > 110 * 110) return { x: tx, y: ty };
    }
    return { x: xMin + Math.random() * (xMax - xMin), y: yMax - 20 };
  }

  function updateReplayStage(dt) {
    if (!W || !H) return;
    var xMin = L.curtainW + (L.narrow ? 18 : 34);
    var xMax = W - L.curtainW - (L.narrow ? 18 : 34);
    var yMin = L.stageBack + 44;
    var yMax = H - 36;
    if (xMax <= xMin + 20 || yMax <= yMin + 20) return;
    var chair = replayChairPos();

    // Initialize or update the little stage ball
    if (!replayBall) {
      replayBall = {
        x: Math.min(xMax - 30, chair.x + 120),
        y: Math.min(yMax - 24, chair.y + 56),
        vx: -48,
        vy: 24,
        rot: 0,
        r: Math.max(9, Math.round(12 * L.stageScale))
      };
    }
    var b = replayBall;
    b.r = Math.max(9, Math.round(12 * L.stageScale));
    b.x += b.vx * dt;
    b.y += b.vy * dt;
    var damp = Math.pow(0.45, dt);
    b.vx *= damp;
    b.vy *= damp;
    b.rot += (b.vx * dt) / Math.max(8, b.r);
    // Bounce off stage bounds
    if (b.x < xMin + b.r) { b.x = xMin + b.r; b.vx = Math.abs(b.vx) * 0.8 + 18; }
    if (b.x > xMax - b.r) { b.x = xMax - b.r; b.vx = -Math.abs(b.vx) * 0.8 - 18; }
    if (b.y < yMin + b.r) { b.y = yMin + b.r; b.vy = Math.abs(b.vy) * 0.8 + 14; }
    if (b.y > yMax - b.r) { b.y = yMax - b.r; b.vy = -Math.abs(b.vy) * 0.8 - 14; }
    // Bounce off the Host's chair zone
    var bdx = b.x - chair.x, bdy = b.y - chair.y;
    var bdist = Math.hypot(bdx, bdy * 1.35);
    var chairRad = 90 * L.stageScale;
    if (bdist < chairRad && bdist > 0.01) {
      var nx = bdx / bdist, ny = bdy / bdist;
      b.x = chair.x + nx * (chairRad + 2);
      b.y = chair.y + ny * (chairRad / 1.35 + 2);
      var spd = Math.max(60, Math.hypot(b.vx, b.vy));
      b.vx = nx * spd * 0.9;
      b.vy = ny * spd * 0.7;
    }

    var kids = state.crowd;
    var hostSpeaking = state.stage.length > 0 && state.stage[0].speaking;
    var audioOn = isReplayAudioPlaying();
    var activeBubbles = 0;

    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      if (!k.rkInit) {
        var pos = pickReplayTarget(xMin, xMax, yMin, yMax, chair);
        k.rkX = pos.x; k.rkY = pos.y;
        var tgt = pickReplayTarget(xMin, xMax, yMin, yMax, chair);
        k.rkTx = tgt.x; k.rkTy = tgt.y;
        k.rkPause = Math.random() * 1.8;
        k.rkWalkPhase = Math.random() * Math.PI * 2;
        k.rkMoving = false;
        k.rkDir = 1;
        k.rkKickCd = 0;
        k.rkHop = 0;
        k.rkBubT = 0;
        k.rkBubSeed = (hashStr(k.key) % 997) + 1;
        k.rkInit = true;
      }
      if (k.rkKickCd > 0) k.rkKickCd = Math.max(0, k.rkKickCd - dt);
      if (k.rkHop > 0) k.rkHop = Math.max(0, k.rkHop - dt * 2.8);
      if (k.rkBubT > 0) {
        // Fade out quickly if Host takes the floor or audio stops
        k.rkBubT = Math.max(0, k.rkBubT - dt * (hostSpeaking || !audioOn ? 3.5 : 1));
        if (k.rkBubT > 0) activeBubbles++;
      }

      // Clamp to stage if window resized
      k.rkX = Math.max(xMin, Math.min(xMax, k.rkX));
      k.rkY = Math.max(yMin, Math.min(yMax, k.rkY));

      if (k.rkPause > 0) {
        k.rkPause -= dt;
        k.rkMoving = false;
        if (k.rkPause <= 0) {
          // ~28% chance a kid decides to walk over and kick the ball!
          if (Math.random() < 0.28) {
            k.rkTx = b.x;
            k.rkTy = b.y;
          } else {
            var nt = pickReplayTarget(xMin, xMax, yMin, yMax, chair);
            k.rkTx = nt.x; k.rkTy = nt.y;
          }
        }
      } else {
        var dx = k.rkTx - k.rkX, dy = k.rkTy - k.rkY;
        var dist = Math.hypot(dx, dy);
        if (dist < 10) {
          k.rkPause = 0.7 + Math.random() * 2.6;
          k.rkMoving = false;
        } else {
          var speed = (34 + (hashStr(k.key) % 24)) * L.stageScale;
          var step = Math.min(dist, speed * dt);
          var nx2 = k.rkX + (dx / dist) * step;
          var ny2 = k.rkY + (dy / dist) * step;
          // Steer smoothly around the Host's throne & push out if ever inside after resize
          var exR = 112 * L.stageScale;
          var cdx0 = k.rkX - chair.x, cdy0 = (k.rkY - chair.y) * 1.35;
          var d0 = Math.hypot(cdx0, cdy0);
          var cdx = nx2 - chair.x, cdy = (ny2 - chair.y) * 1.35;
          var d1 = Math.hypot(cdx, cdy);
          if (d0 < exR) {
            // Walk straight outward until clear of the throne
            var ux = d0 > 0.01 ? cdx0 / d0 : (k.rkX >= chair.x ? 1 : -1);
            var uy = d0 > 0.01 ? cdy0 / d0 : 0.6;
            k.rkX = Math.max(xMin, Math.min(xMax, k.rkX + ux * speed * dt * 1.25));
            k.rkY = Math.max(yMin, Math.min(yMax, k.rkY + (uy / 1.35) * speed * dt * 1.25));
            k.rkMoving = true;
            k.rkDir = ux >= 0 ? 1 : -1;
            k.rkWalkPhase += dt * 8.5;
          } else if (d1 < exR) {
            // Step tangentially around the throne and pick a fresh open target
            var tx = -cdy / Math.max(1, d1), ty = (cdx / Math.max(1, d1)) / 1.35;
            k.rkX = Math.max(xMin, Math.min(xMax, k.rkX + tx * step));
            k.rkY = Math.max(yMin, Math.min(yMax, k.rkY + ty * step));
            k.rkMoving = true;
            k.rkWalkPhase += dt * 8.5;
            var nt2 = pickReplayTarget(xMin, xMax, yMin, yMax, chair);
            k.rkTx = nt2.x; k.rkTy = nt2.y;
          } else {
            k.rkX = nx2; k.rkY = ny2;
            k.rkMoving = true;
            k.rkDir = dx >= 0 ? 1 : -1;
            k.rkWalkPhase += dt * 8.5;
          }
        }
      }

      // Kick the ball if close enough!
      var kbDx = b.x - k.rkX, kbDy = b.y - k.rkY;
      var kbDist = Math.hypot(kbDx, kbDy);
      if (kbDist < b.r + 18 * L.stageScale && k.rkKickCd <= 0) {
        var ang = Math.atan2(kbDy, kbDx) + (Math.random() - 0.5) * 0.9;
        var kickSpd = (135 + Math.random() * 110) * L.stageScale;
        b.vx = Math.cos(ang) * kickSpd;
        b.vy = Math.sin(ang) * kickSpd * 0.75;
        k.rkKickCd = 1.4;
        k.rkHop = 1;
        k.rkPause = 0.4 + Math.random() * 0.9;
      }
    }

    // Pop random indiscernible speech bubbles over wandering kids while anyone other than the Host is speaking
    replayBubbleCooldown = Math.max(0, replayBubbleCooldown - dt);
    if (audioOn && !hostSpeaking && kids.length > 0 && activeBubbles < 2 && replayBubbleCooldown <= 0) {
      var pick = kids[Math.floor(Math.random() * kids.length)];
      if (pick && pick.rkBubT <= 0) {
        pick.rkBubT = 1.6 + Math.random() * 1.6;
        pick.rkBubSeed = (pick.rkBubSeed + 37) % 997;
        replayBubbleCooldown = 0.45 + Math.random() * 0.65;
      }
    }
  }

  function chromeGrad(x0, y0, x1, y1) {
    var g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0.00, '#ffffff');
    g.addColorStop(0.14, '#d3dce8');
    g.addColorStop(0.28, '#4a535e');
    g.addColorStop(0.42, '#f2f7fc');
    g.addColorStop(0.54, '#191e24');
    g.addColorStop(0.70, '#a2aebd');
    g.addColorStop(0.84, '#ffffff');
    g.addColorStop(1.00, '#39414c');
    return g;
  }
  function mirrorGoldGrad(x0, y0, x1, y1) {
    var g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0.00, '#fffbe0');
    g.addColorStop(0.16, '#f8d463');
    g.addColorStop(0.32, '#7d510a');
    g.addColorStop(0.46, '#fff3b0');
    g.addColorStop(0.58, '#4a2e04');
    g.addColorStop(0.74, '#e5b238');
    g.addColorStop(0.88, '#fff9cc');
    g.addColorStop(1.00, '#6e4708');
    return g;
  }

  function drawDiamondSparkle(x, y, rad, phase) {
    var lit = state.isReplay && state.stage.length > 0 && (state.stage[0].speaking || state.stage[0].talkTime > 0);
    var speed = lit ? 7.6 : 4.6;
    var pulse = 0.55 + 0.45 * Math.sin(state.time * speed + phase);
    var glint = lit ? Math.pow(0.5 + 0.5 * Math.sin(state.time * 11.5 + phase * 1.7), 3) : 0;
    var boost = lit ? (1.45 + 0.85 * glint) : 1.0;
    var sz = rad * (0.78 + 0.55 * pulse) * boost;
    ctx.save();
    ctx.translate(x, y);
    // Soft icy diamond halo
    var hg = ctx.createRadialGradient(0, 0, 0, 0, 0, sz * 1.45);
    hg.addColorStop(0, 'rgba(255,255,255,' + (0.85 * pulse).toFixed(2) + ')');
    hg.addColorStop(0.45, 'rgba(190,235,255,' + (0.35 * pulse).toFixed(2) + ')');
    hg.addColorStop(1, 'rgba(190,235,255,0)');
    ctx.fillStyle = hg;
    ctx.beginPath(); ctx.arc(0, 0, sz * 1.45, 0, Math.PI * 2); ctx.fill();
    // Crisp 4-point star flare
    ctx.strokeStyle = 'rgba(255,255,255,' + (0.95 * pulse).toFixed(2) + ')';
    ctx.lineWidth = Math.max(1, rad * 0.18);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-sz, 0); ctx.lineTo(sz, 0);
    ctx.moveTo(0, -sz); ctx.lineTo(0, sz);
    ctx.stroke();
    // Subtle diagonal cross glint
    var d = sz * 0.45;
    ctx.lineWidth = Math.max(0.8, rad * 0.11);
    ctx.beginPath();
    ctx.moveTo(-d, -d); ctx.lineTo(d, d);
    ctx.moveTo(-d, d); ctx.lineTo(d, -d);
    ctx.stroke();
    ctx.restore();
  }

  function drawReplayChairBack(cx, chairY, s) {
    ctx.save();
    var cMetal = chromeGrad(cx - 72 * s, chairY - 145 * s, cx + 72 * s, chairY + 25 * s);
    var cHoriz = chromeGrad(cx - 86 * s, chairY, cx + 86 * s, chairY);
    var gMetal = mirrorGoldGrad(cx - 72 * s, chairY - 145 * s, cx + 72 * s, chairY + 25 * s);
    var gHoriz = mirrorGoldGrad(cx - 86 * s, chairY, cx + 86 * s, chairY);

    // --- Glossy black obsidian stepped dais + mirror-chrome trim ---
    var daisW = 172 * s;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.beginPath();
    ctx.ellipse(cx, chairY + 29 * s, 98 * s, 21 * s, 0, 0, Math.PI * 2);
    ctx.fill();

    // Lower obsidian step with subtle glass sheen
    var d1 = ctx.createLinearGradient(cx - daisW / 2, chairY + 6 * s, cx + daisW / 2, chairY + 30 * s);
    d1.addColorStop(0, '#181c22');
    d1.addColorStop(0.45, '#07080b');
    d1.addColorStop(0.75, '#252b34');
    d1.addColorStop(1, '#090b0e');
    ctx.fillStyle = d1;
    roundRect(ctx, cx - daisW / 2, chairY + 6 * s, daisW, 24 * s, 8 * s);
    ctx.fill();
    ctx.strokeStyle = cHoriz;
    ctx.lineWidth = 2.4 * s;
    ctx.stroke();

    // Upper glossy black platform (mirror-gold rim contrasting lower mirror-chrome rim)
    var upW = 140 * s;
    var d2 = ctx.createLinearGradient(cx - upW / 2, chairY - 6 * s, cx + upW / 2, chairY + 14 * s);
    d2.addColorStop(0, '#2a303a');
    d2.addColorStop(0.35, '#0a0c10');
    d2.addColorStop(0.7, '#1d222a');
    d2.addColorStop(1, '#060709');
    ctx.fillStyle = d2;
    roundRect(ctx, cx - upW / 2, chairY - 6 * s, upW, 20 * s, 7 * s);
    ctx.fill();
    ctx.strokeStyle = gHoriz;
    ctx.lineWidth = 2.1 * s;
    ctx.stroke();

    // Sleek glossy black leather runner down the center with chrome stair bars
    var carpW = 62 * s;
    var cg = ctx.createLinearGradient(cx - carpW / 2, chairY - 4 * s, cx + carpW / 2, chairY + 36 * s);
    cg.addColorStop(0, '#1f242c');
    cg.addColorStop(0.35, '#0a0b0e');
    cg.addColorStop(0.65, '#191d24');
    cg.addColorStop(1, '#050608');
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.moveTo(cx - carpW / 2, chairY - 4 * s);
    ctx.lineTo(cx + carpW / 2, chairY - 4 * s);
    ctx.lineTo(cx + carpW * 0.62, chairY + 36 * s);
    ctx.lineTo(cx - carpW * 0.62, chairY + 36 * s);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#dce5f0';
    ctx.lineWidth = 1.8 * s;
    ctx.stroke();
    // Mirror-gold stair rods on black leather runner
    ctx.strokeStyle = gHoriz;
    ctx.lineWidth = 2.6 * s;
    ctx.beginPath();
    ctx.moveTo(cx - carpW * 0.52, chairY + 12 * s); ctx.lineTo(cx + carpW * 0.52, chairY + 12 * s);
    ctx.moveTo(cx - carpW * 0.58, chairY + 26 * s); ctx.lineTo(cx + carpW * 0.58, chairY + 26 * s);
    ctx.stroke();

    // --- Gangster Chrome-Silver & Glossy Black Leather Throne ---
    var cw = 108 * s, ch = 134 * s;
    var bx = cx - cw / 2, by = chairY - ch - 6 * s;

    // Heavy chrome legs
    ctx.fillStyle = cMetal;
    ctx.strokeStyle = '#181d24';
    ctx.lineWidth = 1.4 * s;
    roundRect(ctx, bx + 6 * s, chairY - 12 * s, 13 * s, 26 * s, 4 * s); ctx.fill(); ctx.stroke();
    roundRect(ctx, bx + cw - 19 * s, chairY - 12 * s, 13 * s, 26 * s, 4 * s); ctx.fill(); ctx.stroke();

    // Sculpted polished chrome side wings / gothic blades
    ctx.fillStyle = cMetal;
    ctx.strokeStyle = '#1c2129';
    ctx.lineWidth = 1.6 * s;
    [-1, 1].forEach(function (dir) {
      ctx.beginPath();
      ctx.moveTo(cx + dir * (cw * 0.45), by + 20 * s);
      ctx.bezierCurveTo(cx + dir * (cw * 0.74), by + 4 * s, cx + dir * (cw * 0.76), by + 44 * s, cx + dir * (cw * 0.58), by + 56 * s);
      ctx.bezierCurveTo(cx + dir * (cw * 0.72), by + 68 * s, cx + dir * (cw * 0.68), by + 100 * s, cx + dir * (cw * 0.48), by + 106 * s);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // Razor specular edge glint
      ctx.strokeStyle = 'rgba(255,255,255,0.75)';
      ctx.lineWidth = 1.1 * s;
      ctx.beginPath();
      ctx.moveTo(cx + dir * (cw * 0.54), by + 16 * s);
      ctx.quadraticCurveTo(cx + dir * (cw * 0.69), by + 34 * s, cx + dir * (cw * 0.58), by + 52 * s);
      ctx.stroke();
      ctx.strokeStyle = '#1c2129';
      ctx.lineWidth = 1.6 * s;
    });

    // Heavy beveled mirror-chrome outer frame
    ctx.fillStyle = cMetal;
    ctx.beginPath();
    ctx.moveTo(bx - 7 * s, chairY - 14 * s);
    ctx.lineTo(bx - 7 * s, by + 28 * s);
    ctx.quadraticCurveTo(bx - 7 * s, by - 4 * s, cx, by - 15 * s);
    ctx.quadraticCurveTo(bx + cw + 7 * s, by - 4 * s, bx + cw + 7 * s, by + 28 * s);
    ctx.lineTo(bx + cw + 7 * s, chairY - 14 * s);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#15191f';
    ctx.lineWidth = 2 * s;
    ctx.stroke();
    // Bright white specular bevel highlight along upper arch
    ctx.strokeStyle = 'rgba(255,255,255,0.82)';
    ctx.lineWidth = 1.4 * s;
    ctx.beginPath();
    ctx.moveTo(bx - 4 * s, by + 26 * s);
    ctx.quadraticCurveTo(bx - 3 * s, by - 1 * s, cx, by - 12 * s);
    ctx.quadraticCurveTo(bx + cw + 3 * s, by - 1 * s, bx + cw + 4 * s, by + 26 * s);
    ctx.stroke();

    // Chrome spike finials on top corners
    [-1, 1].forEach(function (dir) {
      var fx = cx + dir * (cw * 0.52);
      ctx.fillStyle = cMetal;
      ctx.strokeStyle = '#181d24';
      ctx.lineWidth = 1.4 * s;
      ctx.beginPath(); ctx.arc(fx, by + 8 * s, 7.8 * s, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Glossy chrome orb specular dot
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.beginPath(); ctx.arc(fx - 2.3 * s, by + 5.5 * s, 2.2 * s, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = cMetal;
      ctx.beginPath();
      ctx.moveTo(fx - 4.2 * s, by + 3 * s);
      ctx.lineTo(fx, by - 15 * s);
      ctx.lineTo(fx + 4.2 * s, by + 3 * s);
      ctx.closePath();
      ctx.fill(); ctx.stroke();
    });

    // Two-tone Mirror-Gold & Iced-Out Diamond Crown Crest!
    var crY = by - 13 * s;
    ctx.fillStyle = gMetal;
    ctx.strokeStyle = '#181d24';
    ctx.lineWidth = 1.6 * s;
    ctx.beginPath();
    ctx.moveTo(cx - 28 * s, crY + 4 * s);
    ctx.lineTo(cx - 34 * s, crY - 19 * s);
    ctx.lineTo(cx - 14 * s, crY - 6 * s);
    ctx.lineTo(cx, crY - 28 * s);
    ctx.lineTo(cx + 14 * s, crY - 6 * s);
    ctx.lineTo(cx + 34 * s, crY - 19 * s);
    ctx.lineTo(cx + 28 * s, crY + 4 * s);
    ctx.closePath();
    ctx.fill(); ctx.stroke();
    // Chrome sphere tips on crown peaks
    [[-34, -20], [0, -30], [34, -20]].forEach(function (pt) {
      ctx.fillStyle = '#f5f9ff';
      ctx.beginPath(); ctx.arc(cx + pt[0] * s, crY + pt[1] * s, 3.8 * s, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    });
    // Center faceted ice diamond + side diamonds
    ctx.fillStyle = '#e8f6ff';
    ctx.strokeStyle = '#5c7c99';
    ctx.lineWidth = 1.1 * s;
    ctx.beginPath();
    ctx.moveTo(cx, crY - 15 * s);
    ctx.lineTo(cx + 6.5 * s, crY - 7 * s);
    ctx.lineTo(cx, crY + 1 * s);
    ctx.lineTo(cx - 6.5 * s, crY - 7 * s);
    ctx.closePath();
    ctx.fill(); ctx.stroke();
    // Star glint on center diamond
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.3 * s;
    ctx.beginPath();
    ctx.moveTo(cx - 5 * s, crY - 9 * s); ctx.lineTo(cx + 5 * s, crY - 9 * s);
    ctx.moveTo(cx, crY - 14 * s); ctx.lineTo(cx, crY - 4 * s);
    ctx.stroke();
    // Side ice gems
    [-16, 16].forEach(function (ox) {
      ctx.fillStyle = '#d9f0ff';
      ctx.beginPath(); ctx.arc(cx + ox * s, crY - 4 * s, 3.4 * s, 0, Math.PI * 2); ctx.fill();
    });

    // --- Glossy Shiny Black Diamond-Tufted Leather Backrest ---
    var lg = ctx.createRadialGradient(cx - 14 * s, by + ch * 0.25, 6 * s, cx, by + ch * 0.52, ch * 0.78);
    lg.addColorStop(0.00, '#3a414d');
    lg.addColorStop(0.22, '#1a1e24');
    lg.addColorStop(0.55, '#0b0d11');
    lg.addColorStop(1.00, '#030406');
    ctx.fillStyle = lg;
    ctx.beginPath();
    ctx.moveTo(bx + 4 * s, chairY - 18 * s);
    ctx.lineTo(bx + 4 * s, by + 30 * s);
    ctx.quadraticCurveTo(bx + 4 * s, by + 6 * s, cx, by - 2 * s);
    ctx.quadraticCurveTo(bx + cw - 4 * s, by + 6 * s, bx + cw - 4 * s, by + 30 * s);
    ctx.lineTo(bx + cw - 4 * s, chairY - 18 * s);
    ctx.closePath();
    ctx.fill();

    // Leather diamond tufting: soft puff specular highlights + deep creases + mirror-chrome studs
    ctx.save();
    ctx.clip();
    // Diagonal glossy leather sheen sweep across the backrest
    var sheen = ctx.createLinearGradient(bx, by, bx + cw, by + ch * 0.65);
    sheen.addColorStop(0.00, 'rgba(255,255,255,0.00)');
    sheen.addColorStop(0.32, 'rgba(220,235,255,0.16)');
    sheen.addColorStop(0.45, 'rgba(255,255,255,0.28)');
    sheen.addColorStop(0.58, 'rgba(200,220,245,0.07)');
    sheen.addColorStop(1.00, 'rgba(255,255,255,0.00)');
    ctx.fillStyle = sheen;
    ctx.fillRect(bx, by - 10 * s, cw, ch + 10 * s);

    // Individual puffy leather gloss highlights inside each diamond cell
    for (var py = by + 18 * s; py < chairY - 18 * s; py += 24 * s) {
      for (var px = cx - 36 * s; px <= cx + 36 * s; px += 24 * s) {
        var puff = ctx.createRadialGradient(px - 3 * s, py - 14 * s, 1 * s, px, py - 10 * s, 11 * s);
        puff.addColorStop(0, 'rgba(255,255,255,0.20)');
        puff.addColorStop(0.5, 'rgba(180,200,225,0.05)');
        puff.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = puff;
        ctx.beginPath(); ctx.arc(px, py - 10 * s, 11 * s, 0, Math.PI * 2); ctx.fill();
      }
    }

    // Deep tufted leather creases
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.78)';
    ctx.lineWidth = 1.6 * s;
    for (var d = -140; d <= 140; d += 24) {
      ctx.beginPath();
      ctx.moveTo(cx + d * s, by - 10 * s);
      ctx.lineTo(cx + (d + 110) * s, by + ch + 10 * s);
      ctx.moveTo(cx + d * s, by - 10 * s);
      ctx.lineTo(cx + (d - 110) * s, by + ch + 10 * s);
      ctx.stroke();
    }
    // Sparkly faceted Emerald button studs at every leather tuft intersection!
    for (var ty = by + 18 * s; ty < chairY - 22 * s; ty += 24 * s) {
      for (var tx = cx - 36 * s; tx <= cx + 36 * s; tx += 24 * s) {
        var lit = state.isReplay && state.stage.length > 0 && (state.stage[0].speaking || state.stage[0].talkTime > 0);
        var ph = (tx * 0.11 + ty * 0.15);
        var tw = 0.55 + 0.45 * Math.sin(state.time * (lit ? 7.2 : 4.5) + ph);
        var flash = lit ? Math.pow(0.5 + 0.5 * Math.sin(state.time * 10.5 + ph * 1.9), 3) : 0;
        // Subtle gold prong bezel
        ctx.fillStyle = '#e5b73b';
        ctx.beginPath(); ctx.arc(tx, ty, 3.8 * s, 0, Math.PI * 2); ctx.fill();
        // Rich faceted emerald gem
        var eg = ctx.createRadialGradient(tx - 1.0 * s, ty - 1.0 * s, 0.3 * s, tx, ty, 3.3 * s);
        eg.addColorStop(0.00, '#d6ffea');
        eg.addColorStop(0.32, '#1ce67d');
        eg.addColorStop(0.72, '#068f48');
        eg.addColorStop(1.00, '#023b1e');
        ctx.fillStyle = eg;
        ctx.beginPath();
        ctx.moveTo(tx, ty - 3.2 * s);
        ctx.lineTo(tx + 2.9 * s, ty);
        ctx.lineTo(tx, ty + 3.2 * s);
        ctx.lineTo(tx - 2.9 * s, ty);
        ctx.closePath();
        ctx.fill();
        // Animated emerald star sparkle glint (pops brilliantly under the Host's spotlight!)
        var sp = (2.8 + 2.8 * tw + (lit ? (3.2 + 5.0 * flash) : 0)) * s;
        if (lit) {
          var eh = ctx.createRadialGradient(tx, ty, 0, tx, ty, (5.5 + 5.5 * flash) * s);
          eh.addColorStop(0, 'rgba(180,255,215,' + (0.55 + 0.4 * flash).toFixed(2) + ')');
          eh.addColorStop(0.5, 'rgba(30,240,130,' + (0.28 + 0.25 * flash).toFixed(2) + ')');
          eh.addColorStop(1, 'rgba(30,240,130,0)');
          ctx.fillStyle = eh;
          ctx.beginPath(); ctx.arc(tx, ty, (5.5 + 5.5 * flash) * s, 0, Math.PI * 2); ctx.fill();
        }
        ctx.strokeStyle = 'rgba(225,255,240,' + Math.min(1, 0.50 + 0.50 * tw + (lit ? 0.25 : 0)).toFixed(2) + ')';
        ctx.lineWidth = Math.max(0.9, (lit ? 1.35 : 0.95) * s);
        ctx.beginPath();
        ctx.moveTo(tx - sp, ty); ctx.lineTo(tx + sp, ty);
        ctx.moveTo(tx, ty - sp); ctx.lineTo(tx, ty + sp);
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath(); ctx.arc(tx - 0.8 * s, ty - 0.8 * s, 1.0 * s, 0, Math.PI * 2); ctx.fill();
      }
    }
    ctx.restore();

    // Inner mirror-gold piping along glossy black leather edge
    ctx.strokeStyle = gMetal;
    ctx.lineWidth = 1.9 * s;
    ctx.beginPath();
    ctx.moveTo(bx + 4 * s, chairY - 18 * s);
    ctx.lineTo(bx + 4 * s, by + 30 * s);
    ctx.quadraticCurveTo(bx + 4 * s, by + 6 * s, cx, by - 2 * s);
    ctx.quadraticCurveTo(bx + cw - 4 * s, by + 6 * s, bx + cw - 4 * s, by + 30 * s);
    ctx.lineTo(bx + cw - 4 * s, chairY - 18 * s);
    ctx.stroke();

    // Glossy black leather seat cushion with chrome rim & silver rivet studs
    var sg = ctx.createLinearGradient(bx, chairY - 26 * s, bx, chairY + 2 * s);
    sg.addColorStop(0.00, '#444c59');
    sg.addColorStop(0.22, '#1c2027');
    sg.addColorStop(0.60, '#090b0e');
    sg.addColorStop(1.00, '#030405');
    ctx.fillStyle = sg;
    roundRect(ctx, bx - 8 * s, chairY - 24 * s, cw + 16 * s, 24 * s, 9 * s);
    ctx.fill();
    // Crisp specular leather highlight bar across top of seat
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    roundRect(ctx, bx - 2 * s, chairY - 21 * s, cw + 4 * s, 5 * s, 3 * s);
    ctx.fill();
    ctx.strokeStyle = cHoriz;
    ctx.lineWidth = 2.4 * s;
    roundRect(ctx, bx - 8 * s, chairY - 24 * s, cw + 16 * s, 24 * s, 9 * s);
    ctx.stroke();
    // Chrome rivet studs along front edge of cushion
    for (var rx = bx - 1 * s; rx <= bx + cw + 1 * s; rx += 9 * s) {
      ctx.fillStyle = '#dce6f2';
      ctx.beginPath(); ctx.arc(rx, chairY - 4 * s, 2.0 * s, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath(); ctx.arc(rx - 0.6 * s, chairY - 4.6 * s, 0.8 * s, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  function drawReplayChairArms(cx, chairY, s) {
    // Heavy mirror-chrome scrolled armrests with glossy black leather pads
    var cw = 108 * s;
    var bx = cx - cw / 2;
    var cArm = chromeGrad(bx - 18 * s, chairY - 54 * s, bx + cw + 18 * s, chairY);
    [-1, 1].forEach(function (dir) {
      var ax = dir < 0 ? bx - 16 * s : bx + cw - 4 * s;
      ctx.fillStyle = cArm;
      ctx.strokeStyle = '#181d24';
      ctx.lineWidth = 1.6 * s;
      roundRect(ctx, ax, chairY - 50 * s, 20 * s, 36 * s, 8 * s);
      ctx.fill(); ctx.stroke();
      // Mirror-gold orb cap with bright specular reflection
      ctx.fillStyle = mirrorGoldGrad(ax, chairY - 56 * s, ax + 20 * s, chairY - 36 * s);
      ctx.beginPath();
      ctx.arc(ax + 10 * s, chairY - 46 * s, 9.8 * s, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.88)';
      ctx.beginPath(); ctx.arc(ax + 7 * s, chairY - 49 * s, 2.8 * s, 0, Math.PI * 2); ctx.fill();
      // Glossy black leather armrest pad
      var padG = ctx.createLinearGradient(ax + 3 * s, chairY - 42 * s, ax + 17 * s, chairY - 22 * s);
      padG.addColorStop(0, '#3a424e');
      padG.addColorStop(0.35, '#12151a');
      padG.addColorStop(1, '#040507');
      ctx.fillStyle = padG;
      roundRect(ctx, ax + 3 * s, chairY - 42 * s, 14 * s, 20 * s, 5 * s);
      ctx.fill();
      // Iced-out diamond embedded in each gold armrest orb
      drawDiamondSparkle(ax + 10 * s, chairY - 46 * s, 6.5 * s, dir < 0 ? 1.1 : 3.4);
    });
    // Animated sparkling diamonds across the crown, finials, wings, and seat rim
    var ch = 134 * s, by = chairY - ch - 6 * s, crY = by - 13 * s;
    drawDiamondSparkle(cx, crY - 8 * s, 10.5 * s, 0.2);
    drawDiamondSparkle(cx - 16 * s, crY - 4 * s, 6.5 * s, 1.9);
    drawDiamondSparkle(cx + 16 * s, crY - 4 * s, 6.5 * s, 4.1);
    drawDiamondSparkle(cx, crY - 29 * s, 7.5 * s, 2.7);
    drawDiamondSparkle(cx - cw * 0.52, by + 6 * s, 6.5 * s, 0.8);
    drawDiamondSparkle(cx + cw * 0.52, by + 6 * s, 6.5 * s, 3.6);
    drawDiamondSparkle(cx - cw * 0.60, by + 40 * s, 5.5 * s, 2.2);
    drawDiamondSparkle(cx + cw * 0.60, by + 40 * s, 5.5 * s, 5.0);
    drawDiamondSparkle(cx - 28 * s, chairY - 12 * s, 5.0 * s, 1.5);
    drawDiamondSparkle(cx + 30 * s, chairY - 12 * s, 5.0 * s, 4.4);
  }

  function drawReplayHost(p) {
    var chair = replayChairPos();
    var s = L.stageScale * 1.02;
    var r = 27 * s;
    p.x = chair.x;
    p.y = chair.y + 14 * s;
    p.scale = s;
    p.r = r;

    var t = state.time + p.phase;
    var talking = p.speaking;
    var active = p.speaking || p.talkTime > 0;
    var wave = active ? waveState(p) : 0;
    var bob = Math.sin(t * 1.6) * 1.2 * s + (talking ? Math.sin(t * 9) * 2.0 * s : 0);

    var cx = chair.x;
    var seatY = chair.y - 16 * s;
    var feetY = chair.y + 14 * s;
    var hipY = seatY - 4 * s + bob * 0.3;
    var shoulderY = hipY - 38 * s;
    var headCy = shoulderY - r - 4 * s + bob;

    drawReplayChairBack(cx, chair.y, s);

    // Mirror-chrome silver mic stand right beside the throne
    var mx = cx + 72 * s;
    ctx.strokeStyle = '#dce6f2';
    ctx.lineWidth = 2.8 * s;
    ctx.beginPath(); ctx.moveTo(mx, feetY + 6 * s); ctx.lineTo(mx, headCy + r * 0.55); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(mx - 12 * s, feetY + 6 * s); ctx.lineTo(mx + 12 * s, feetY + 6 * s); ctx.stroke();
    ctx.fillStyle = talking ? '#fff6bd' : '#f2c85b';
    ctx.strokeStyle = '#1b2028';
    ctx.lineWidth = 1.3 * s;
    ctx.beginPath(); ctx.ellipse(mx, headCy + r * 0.42, 5.5 * s, 8.5 * s, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.beginPath(); ctx.arc(mx - 1.6 * s, headCy + r * 0.34, 1.8 * s, 0, Math.PI * 2); ctx.fill();

    // Seated Host stick body (knees bent forward over the cushion, feet dangling down)
    var limb = active ? '#fff1dc' : '#e6d6c4';
    ctx.strokeStyle = limb;
    ctx.lineWidth = 3.4 * s;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    // Torso
    ctx.moveTo(cx, hipY); ctx.lineTo(cx, shoulderY + bob * 0.4);
    // Left seated leg (thigh forward -> shin down)
    ctx.moveTo(cx, hipY); ctx.lineTo(cx - 16 * s, seatY + 4 * s); ctx.lineTo(cx - 19 * s, feetY);
    // Right seated leg
    ctx.moveTo(cx, hipY); ctx.lineTo(cx + 16 * s, seatY + 4 * s); ctx.lineTo(cx + 19 * s, feetY);
    ctx.stroke();

    drawReplayChairArms(cx, chair.y, s);

    var shY = shoulderY + 6 * s + bob * 0.4;
    drawArms(cx, shY, s, t, talking, wave, limb);
    if (p.vaderHold > 0) drawDarkHelmetBack(cx, headCy, r, active, p.vaderGold);
    drawHead(p, cx, headCy, r, active);
    if (p.vaderHold > 0) drawDarkHelmetFront(cx, headCy, r, p.vaderGold);

    if (talking) drawSpeechArcs(p, mx, headCy + r * 0.42, r, s);

    // Host name label below chair
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    var nameFont = Math.round(13 * Math.max(0.85, s));
    ctx.font = '700 ' + nameFont + 'px ' + NAME_FONT_FAMILY;
    var label = truncateGraphemes(p.handle ? '@' + p.handle : p.label, 18);
    var labelY = feetY + 26 * s;
    var lw = ctx.measureText(label).width + 14;
    ctx.fillStyle = 'rgba(12, 6, 10, 0.72)';
    roundRect(ctx, cx - lw / 2, labelY - 2, lw, nameFont + 6, 6);
    ctx.fill();
    ctx.fillStyle = active ? '#fff1dc' : '#f0e2d2';
    ctx.fillText(label, cx, labelY + 1);

    // Host talk timer + Psyoping!/Ranting!/Yammering/Speaking pill
    if (active) {
      var ws = (p.vaderHold > 0 && p.vaderGold) ? 'Psyoping!' : wave === 2 ? 'Ranting!' : wave === 1 ? 'Yammering' : (talking ? 'Speaking' : 'breath');
      var txt = fmtTime(p.talkTime) + ' · ' + ws;
      ctx.font = '700 ' + Math.round(12 * Math.max(0.85, s)) + 'px system-ui, sans-serif';
      var tw = ctx.measureText(txt).width + 14;
      var ly = headCy - r - (p.vaderHold > 0 ? Math.round(r * 1.12) + 26 : 26);
      ctx.fillStyle = '#253344';
      roundRect(ctx, cx - tw / 2, ly, tw, 22, 11);
      ctx.fill();
      ctx.strokeStyle = 'rgba(148, 178, 212, 0.75)';
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.fillStyle = (p.vaderHold > 0 && p.vaderGold) ? '#ffe066' : wave === 2 ? '#ff8b7b' : wave === 1 ? '#ffd36b' : '#4fd18b';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt, cx, ly + 11);
    }
  }

  function drawGibberishBubble(cx, topY, s, seed) {
    var bw = Math.round(46 * s), bh = Math.round(24 * s);
    var bx = cx - bw / 2, by = topY - bh - 10 * s;
    ctx.save();
    ctx.fillStyle = 'rgba(255, 252, 245, 0.94)';
    ctx.strokeStyle = '#2a1822';
    ctx.lineWidth = Math.max(1.2, 1.6 * s);
    roundRect(ctx, bx, by, bw, bh, 9 * s);
    ctx.fill();
    ctx.stroke();
    // Little pointer tail
    ctx.beginPath();
    ctx.moveTo(cx - 4 * s, by + bh - 1);
    ctx.lineTo(cx, by + bh + 6 * s);
    ctx.lineTo(cx + 5 * s, by + bh - 1);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(cx - 4 * s, by + bh);
    ctx.lineTo(cx, by + bh + 6 * s);
    ctx.lineTo(cx + 5 * s, by + bh);
    ctx.stroke();
    // Indiscernible comic squiggle lines inside the bubble
    ctx.strokeStyle = '#3a2230';
    ctx.lineWidth = Math.max(1.1, 1.5 * s);
    ctx.lineCap = 'round';
    var tAnim = state.time * 5 + seed;
    for (var row = 0; row < 2; row++) {
      var ry = by + (row === 0 ? bh * 0.36 : bh * 0.68);
      var x0 = bx + 7 * s, x1 = bx + bw - (row === 0 ? 7 : 12) * s;
      ctx.beginPath();
      for (var sx = x0; sx <= x1; sx += 3 * s) {
        var wy = ry + Math.sin(sx * 0.55 + tAnim + row * 2.1) * 2.1 * s;
        if (sx === x0) ctx.moveTo(sx, wy);
        else ctx.lineTo(sx, wy);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawReplayKid(p) {
    var s = L.stageScale * 0.56;
    var r = 18 * s;
    var cx = p.rkX || W * 0.3;
    var feetY = p.rkY || H * 0.75;
    p.x = cx;
    p.y = feetY;
    p.scale = s;
    p.r = r;

    var hop = p.rkHop > 0 ? Math.sin(p.rkHop * Math.PI) * 14 * s : 0;
    var stride = p.rkMoving ? Math.sin(p.rkWalkPhase) : 0;
    var walkBob = p.rkMoving ? Math.abs(Math.cos(p.rkWalkPhase)) * 3.5 * s : Math.sin(state.time * 2 + p.phase) * 1.1 * s;
    var hipY = feetY - 26 * s - hop - walkBob;
    var shoulderY = hipY - 24 * s;
    var headCy = shoulderY - r - 2 * s;

    // Little shadow
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.beginPath();
    ctx.ellipse(cx, feetY + 2, 16 * s, 4 * s, 0, 0, Math.PI * 2);
    ctx.fill();

    // Cute kid stick body + walking legs & swinging arms
    ctx.strokeStyle = '#efe2d2';
    ctx.lineWidth = Math.max(1.8, 2.6 * s);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx, hipY); ctx.lineTo(cx, shoulderY);
    // Legs
    ctx.moveTo(cx, hipY); ctx.lineTo(cx - (7 + stride * 7) * s, feetY - hop * 0.6);
    ctx.moveTo(cx, hipY); ctx.lineTo(cx + (7 - stride * 7) * s, feetY - hop * 0.6);
    // Arms
    var armY = shoulderY + 4 * s;
    ctx.moveTo(cx, armY); ctx.lineTo(cx - 12 * s, armY + (9 - stride * 5) * s);
    ctx.moveTo(cx, armY); ctx.lineTo(cx + 12 * s, armY + (9 + stride * 5) * s);
    ctx.stroke();

    drawHead(p, cx, headCy, r, false);

    // Random indiscernible speech bubble when chattering
    if (p.rkBubT > 0) {
      drawGibberishBubble(cx, headCy - r, Math.max(0.75, L.stageScale * 0.85), p.rkBubSeed || 1);
    }

    // Small kid name tag
    var nf = Math.max(9, Math.round(10.5 * Math.max(0.75, L.stageScale)));
    ctx.font = '600 ' + nf + 'px ' + NAME_FONT_FAMILY;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    var lbl = truncateGraphemes(p.handle ? '@' + p.handle : p.label, 12);
    var lw = ctx.measureText(lbl).width + 8;
    ctx.fillStyle = 'rgba(12, 6, 10, 0.56)';
    roundRect(ctx, cx - lw / 2, feetY + 4, lw, nf + 4, 4);
    ctx.fill();
    ctx.fillStyle = '#e8d8c8';
    ctx.fillText(lbl, cx, feetY + 5);
  }

  function drawReplayBall() {
    if (!replayBall) return;
    var b = replayBall;
    // Shadow
    ctx.fillStyle = 'rgba(0,0,0,0.34)';
    ctx.beginPath();
    ctx.ellipse(b.x, b.y + b.r * 0.85, b.r * 0.95, b.r * 0.35, 0, 0, Math.PI * 2);
    ctx.fill();
    // Classic colorful play ball
    ctx.save();
    ctx.translate(b.x, b.y);
    ctx.rotate(b.rot);
    ctx.beginPath(); ctx.arc(0, 0, b.r, 0, Math.PI * 2); ctx.clip();
    var cols = ['#ff5a5f', '#ffd36b', '#4cc9f0', '#ffffff'];
    for (var i = 0; i < 4; i++) {
      ctx.fillStyle = cols[i];
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, b.r + 1, i * Math.PI / 2, (i + 1) * Math.PI / 2);
      ctx.closePath();
      ctx.fill();
    }
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.beginPath(); ctx.arc(-b.r * 0.28, -b.r * 0.28, b.r * 0.38, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    ctx.strokeStyle = 'rgba(20,10,16,0.55)';
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2); ctx.stroke();
  }

  function draw() {
    ctx.drawImage(bg, 0, 0, W, H);
    if (state.isReplay) {
      drawEqualizer();
      drawSpotlights();
      // Depth-sort the Host in the chair, all wandering kid speakers, and the ball by Y
      var items = [];
      var chair = replayChairPos();
      if (state.stage.length > 0) items.push({ y: chair.y + 14 * L.stageScale, kind: 'host', p: state.stage[0] });
      for (var k = 0; k < state.crowd.length; k++) {
        items.push({ y: state.crowd[k].rkY || H * 0.75, kind: 'kid', p: state.crowd[k] });
      }
      if (replayBall) items.push({ y: replayBall.y + replayBall.r, kind: 'ball' });
      if (stageCat) items.push({ y: stageCat.y, kind: 'cat' });
      items.sort(function (a, b) { return a.y - b.y; });
      for (var ii = 0; ii < items.length; ii++) {
        var it = items[ii];
        if (it.kind === 'host') drawReplayHost(it.p);
        else if (it.kind === 'kid') drawReplayKid(it.p);
        else if (it.kind === 'cat') drawStageCat();
        else drawReplayBall();
      }
      return;
    }
    placeStage();
    placeCrowd();
    drawEqualizer();
    drawSpotlights();
    drawMoshFloor();
    var i;
    var crowdSorted = state.crowd.slice(0, visibleCrowdLimit()).sort(function (a, b) { return a.y - b.y; });
    for (i = 0; i < crowdSorted.length; i++) drawCrowdFigure(crowdSorted[i]);
    var stageSorted = state.stage.slice().sort(function (a, b) { return a.y - b.y; });
    for (i = 0; i < stageSorted.length; i++) drawStageFigure(stageSorted[i]);
    drawStageCat();
    drawReactions();
  }

  var EQ_N = 28;
  var eqVals = new Float32Array(EQ_N);
  var audioCtx = null, analyser = null, freqData = null, lastAudioTry = 0, realAudioSeen = false, lastRealAudioAt = 0;
  var tappedEntries = new Map(); // media element -> { el, src, ownedStream, owned, original }
  var audioScanNow = true;
  var hookReady = false, hookBands = null, hookSum = 0, hookPeak = 0, hookTapped = 0, hookDiagStr = '';

  function notifyAudioHook(isActive) {
    try {
      window.postMessage({ __xshtickEq: 'ctrl', active: !!isActive }, '*');
    } catch (e) {}
  }

  function getEqDiagnostic() {
    if (hookReady && hookDiagStr) return hookDiagStr;
    var att = document.querySelectorAll('audio,video').length;
    var ctxSt = audioCtx ? audioCtx.state : 'none';
    return 'hook=0 pcs=0 remoteTracks=0 localExcluded=0 media=' + att + '(att=' + att + ',det=0) waNodes=0 tapped=' + tappedEntries.size + '(trk=0,med=' + tappedEntries.size + ',wa=0) ctx=' + ctxSt + ' peak=0 sum=0 errs=0';
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data || typeof ev.data.__xshtickEq !== 'string') return;
    if (ev.data.__xshtickEq === 'ready') {
      hookReady = true;
      if (typeof ev.data.diag === 'string') hookDiagStr = ev.data.diag;
      if (overlayOpen) notifyAudioHook(true);
      return;
    }
    if (ev.data.__xshtickEq === 'data') {
      hookReady = true;
      if (Array.isArray(ev.data.bands) && ev.data.bands.length === EQ_N) {
        hookBands = ev.data.bands;
      }
      hookSum = ev.data.sum || 0;
      hookPeak = ev.data.peak || 0;
      hookTapped = ev.data.tapped || 0;
      if (typeof ev.data.diag === 'string') hookDiagStr = ev.data.diag;
      if (hookSum > 12 && hookTapped > 0) {
        realAudioSeen = true;
        lastRealAudioAt = performance.now();
      }
    }
  });

  function stopOwnedCapture(stream) {
    if (!stream) return;
    try { stream.getTracks().forEach(function (track) { try { track.stop(); } catch (e) {} }); } catch (e) {}
  }

  function dropAudioEntry(el) {
    var entry = tappedEntries.get(el);
    if (!entry) return;
    tappedEntries.delete(el);
    if (entry.src) { try { entry.src.disconnect(); } catch (e) {} }
    // Only stop streams created by Xshtick; srcObject streams belong to X.
    if (entry.owned === true) stopOwnedCapture(entry.ownedStream);
    entry.el = null;
    entry.src = null;
    entry.ownedStream = null;
    entry.original = null;
  }

  function releaseAudioTap() {
    Array.from(tappedEntries.keys()).forEach(dropAudioEntry);
    tappedEntries.clear();
    if (analyser) { try { analyser.disconnect(); } catch (e) {} }
    analyser = null;
    freqData = null;
    hookBands = null;
    hookSum = 0;
    hookPeak = 0;
    hookTapped = 0;
    realAudioSeen = false;
    lastRealAudioAt = 0;
    audioScanNow = true;
  }

  function hasLiveSourceAudio(el) {
    var s = el.srcObject;
    return !!(s && s.getAudioTracks && s.getAudioTracks().some(function (t) { return t.readyState === 'live'; }));
  }

  function mediaIsActive(el) {
    return !!(el && el.isConnected && !el.muted && el.volume !== 0 && (!el.paused || hasLiveSourceAudio(el)));
  }

  function pruneAudioTaps() {
    var hadEntries = tappedEntries.size > 0;
    tappedEntries.forEach(function (entry, el) {
      var changed = (entry.original || null) !== (el.srcObject || null);
      if (!mediaIsActive(el) || changed) dropAudioEntry(el);
    });
    if (hadEntries && tappedEntries.size === 0) releaseAudioTap();
  }

  function resumeAudioContext() {
    if (!audioCtx || audioCtx.state !== 'suspended') return;
    try {
      var result = audioCtx.resume();
      if (result && result.catch) result.catch(function () {});
    } catch (e) {}
  }

  function addAudioTap(el) {
    if (tappedEntries.has(el) || !mediaIsActive(el)) return;
    var stream = null;
    var owned = false;
    var src = null;
    try {
      if (el.srcObject && el.srcObject.getAudioTracks && el.srcObject.getAudioTracks().length) {
        stream = el.srcObject;
      } else if (typeof el.captureStream === 'function') {
        stream = el.captureStream();
        owned = true;
      } else if (typeof el.mozCaptureStream === 'function') {
        stream = el.mozCaptureStream();
        owned = true;
      }
      if (!stream) return;
      if (stream.getAudioTracks && stream.getAudioTracks().length === 0) {
        if (owned) stopOwnedCapture(stream);
        return;
      }
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { if (owned) stopOwnedCapture(stream); return; }
      if (!audioCtx) audioCtx = new AC();
      resumeAudioContext();
      if (!analyser) {
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.72;
        freqData = new Uint8Array(analyser.frequencyBinCount);
      }
      src = audioCtx.createMediaStreamSource(stream);
      src.connect(analyser);
      tappedEntries.set(el, {
        el: el,
        src: src,
        ownedStream: owned ? stream : null,
        owned: owned,
        original: el.srcObject || null
      });
      if (tappedEntries.size === 1) lastRealAudioAt = performance.now();
    } catch (e) {
      if (src) { try { src.disconnect(); } catch (ignore) {} }
      if (owned) stopOwnedCapture(stream);
      if (tappedEntries.size === 0) releaseAudioTap();
    }
  }

  function ensureAudioTap() {
    if (hookReady) return;
    var now = performance.now();
    pruneAudioTaps();
    if (tappedEntries.size > 0) resumeAudioContext();
    if (!audioScanNow && now - lastAudioTry < 1500) return;
    audioScanNow = false;
    lastAudioTry = now;

    // Fallback path when page-world hook is not present: mix active <audio> elements, or <video>.
    var audios = document.querySelectorAll('audio');
    for (var i = 0; i < audios.length; i++) {
      if (mediaIsActive(audios[i])) addAudioTap(audios[i]);
    }
    var hasAudio = false;
    tappedEntries.forEach(function (entry, el) {
      if (el.tagName === 'AUDIO') hasAudio = true;
    });
    if (hasAudio) {
      tappedEntries.forEach(function (entry, el) {
        if (el.tagName !== 'AUDIO') dropAudioEntry(el);
      });
    } else if (tappedEntries.size === 0) {
      var videos = document.querySelectorAll('video');
      for (var j = 0; j < videos.length && tappedEntries.size === 0; j++) {
        if (mediaIsActive(videos[j])) addAudioTap(videos[j]);
      }
    }
    audioScanNow = false;
  }

  function drawEqualizer() {
    var isDemo = !!(state.demo || state.autoDemo);
    var useHook = hookReady && !isDemo;
    var useReal = !isDemo;
    var haveLocalSignal = false;
    var now = performance.now();

    if (!isDemo && !useHook) {
      ensureAudioTap();
      if (analyser && freqData) {
        analyser.getByteFrequencyData(freqData);
        var sum = 0;
        for (var k = 0; k < freqData.length; k++) sum += freqData[k];
        if (sum > 12 && tappedEntries.size > 0) {
          realAudioSeen = true;
          lastRealAudioAt = now;
          haveLocalSignal = true;
        }
        if ((now - lastRealAudioAt) >= 4000 && sum <= 12) pruneAudioTaps();
      }
    }

    var x0 = W * 0.23, wTot = W * 0.54;
    var base = L.stageBack - 4;
    var maxH = H * 0.22;
    // Real audio: let loud bars climb the back wall to just under the truss lights.
    // 0.22*H only reaches about halfway up that wall. Demo keeps the old height.
    if (useReal) {
      var wallTop = L.trussY + H * 0.035;
      maxH = Math.max(maxH, base - wallTop);
    }
    var bw = wTot / EQ_N;
    var sr = (audioCtx && audioCtx.sampleRate) ? audioCtx.sampleRate : 48000;
    var fLen = freqData ? freqData.length : 256;
    if (!drawEqualizer._tbl || drawEqualizer._sr !== sr || drawEqualizer._len !== fLen) {
      var nyq = sr * 0.5;
      var fMin = 80, fMax = 3400, logRatio = fMax / fMin;
      var tbl = [];
      for (var j = 0; j < EQ_N; j++) {
        var tj = EQ_N > 1 ? (j / (EQ_N - 1)) : 0.5;
        // Mild center preference (0.78..1.00) so left bass and right treble stay clearly distinct
        var cw = 0.78 + 0.22 * Math.exp(-Math.pow((tj - 0.5) / 0.48, 2));
        var fLo = fMin * Math.pow(logRatio, Math.max(0, (j - 0.5) / EQ_N));
        var fHi = fMin * Math.pow(logRatio, Math.min(1, (j + 0.5) / EQ_N));
        var bLo = Math.max(1, Math.min(fLen - 1, Math.floor((fLo / nyq) * fLen)));
        var bHi = Math.max(bLo, Math.min(fLen - 1, Math.ceil((fHi / nyq) * fLen)));
        // Gentle treble lift so higher voices stand out clearly on the right without pegging the ceiling
        var tilt = (0.58 + 0.78 * Math.pow(tj, 0.95)) * cw;
        tbl.push({ bLo: bLo, bHi: bHi, cw: cw, gain: tilt });
      }
      drawEqualizer._tbl = tbl;
      drawEqualizer._sr = sr;
      drawEqualizer._len = fLen;
    }
    var eqTbl = drawEqualizer._tbl;
    // Pass 1: raw band values (same shaping as v1.0.15 / the audio hook).
    var rawV = drawEqualizer._raw || (drawEqualizer._raw = new Float32Array(EQ_N));
    for (var i = 0; i < EQ_N; i++) {
      var band = eqTbl[i];
      var v;
      if (isDemo) {
        v = (0.25 + 0.75 * Math.abs(Math.sin(state.time * (1.5 + i * 0.13) + i))) * Math.min(1, state.level * 3.2) * band.cw;
      } else if (useHook) {
        v = (hookBands && hookSum > 12) ? hookBands[i] : 0;
      } else if (haveLocalSignal) {
        var peak = 0, avg = 0, cnt = band.bHi - band.bLo + 1;
        for (var b = band.bLo; b <= band.bHi; b++) {
          var val = freqData[b];
          if (val > peak) peak = val;
          avg += val;
        }
        var raw = ((peak * 0.72 + (avg / cnt) * 0.28) / 255);
        // Steeper contrast (raw^2) + softer ceiling keeps bars dancing cleanly without slamming the top
        var shaped = raw * raw * band.gain * 0.92;
        v = shaped / (1 + shaped * 0.35);
      } else {
        // Live Space with silence or no measurable audio: keep bars calm (never fake sine bars).
        v = 0;
      }
      rawV[i] = v;
    }
    // Adaptive gain for real audio: the raw^2 shaping leaves loud speech at about half height.
    // Track a slowly decaying envelope of the loudest band and scale so it lands near a target
    // height (~0.92), with a capped boost for quiet passages and a soft ceiling so loud audio
    // never clips flat. Demo bars keep their own animation.
    var eqGain = 1;
    if (useReal) {
      var frameMax = 0;
      for (var m = 0; m < EQ_N; m++) if (rawV[m] > frameMax) frameMax = rawV[m];
      var env = drawEqualizer._env || 0;
      var dtMs = drawEqualizer._envT ? Math.min(250, now - drawEqualizer._envT) : 16;
      drawEqualizer._envT = now;
      var decay = Math.pow(0.5, dtMs / 2500); // half-life 2.5 s
      env = frameMax > env ? frameMax : env * decay;
      drawEqualizer._env = env;
      if (env > 0.03) eqGain = Math.max(1, Math.min(2.6, 0.92 / env));
    }
    for (var i = 0; i < EQ_N; i++) {
      var band = eqTbl[i];
      var v = rawV[i];
      if (useReal && v > 0) {
        var ti = EQ_N > 1 ? i / (EQ_N - 1) : 0.5;
        var center = 1 + 0.12 * Math.exp(-Math.pow((ti - 0.5) / 0.3, 2));
        var g = v * eqGain * center;
        v = g <= 0.85 ? g : 0.85 + 0.15 * (1 - Math.exp(-(g - 0.85) / 0.15));
        if (v > 1) v = 1;
      }
      eqVals[i] += (v - eqVals[i]) * (useReal ? 0.62 : 0.35);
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
    var image = p.imgOk && p.img ? p.img : null;
    var label = image ? '' : initials(p);
    var c = p.headCache;
    if (!c || c.r !== r || c.dpr !== DPR || c.image !== image ||
        c.ring !== !!ring || c.label !== label || c.hue !== p.hue) {
      if (!c) {
        var cv = document.createElement('canvas');
        c = p.headCache = { canvas: cv, context: cv.getContext('2d') };
      }
      var pixels = Math.max(1, Math.ceil((r + 3) * 2 * DPR));
      c.canvas.width = pixels;
      c.canvas.height = pixels;
      c.size = pixels / DPR;
      c.r = r; c.dpr = DPR; c.image = image;
      c.ring = !!ring; c.label = label; c.hue = p.hue;
      var mainCtx = ctx;
      try {
        ctx = c.context;
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        drawHeadContents(p, c.size / 2, c.size / 2, r, ring);
      } finally {
        ctx = mainCtx;
      }
    }
    ctx.drawImage(c.canvas, cx - c.size / 2, cy - c.size / 2, c.size, c.size);
  }

  function drawHeadContents(p, cx, cy, r, ring) {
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
    var labelY = (L.narrow && state.stage.length > 4) ? (feetY + 4 * s) : Math.max(feetY + 14, L.stageTop + 8);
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
      var ws = (p.vaderHold > 0 && p.vaderGold) ? 'Psyoping!' : wave === 2 ? 'Ranting!' : wave === 1 ? 'Yammering' : (talking ? 'Speaking' : 'breath');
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
      ui.hcBio.textContent = bio || (hit.onStage ? (state.isReplay ? 'Hosted this X space.' : 'Speaking in this X Space.') : (state.isReplay ? 'Spoke in this space.' : 'Listening in this X Space.'));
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
    adaptRenderScale(elapsed);
    update(dt);
    draw();
    if ((hudTick++ % 6) === 0) updateHud();
    fpsCount++;
    if (now - fpsLast >= 1000) { host.dataset.fps = String(Math.round(fpsCount * 1000 / (now - fpsLast))); fpsCount = 0; fpsLast = now; }
  }

  function adaptRenderScale(elapsed) {
    if (!isFinite(elapsed) || elapsed <= 0 || elapsed > 500 || document.hidden) return;
    qualityTime += elapsed;
    qualityFrames++;
    if (qualityTime < 1500) return;
    var avg = qualityTime / qualityFrames;
    var windowTime = qualityTime;
    qualityTime = 0; qualityFrames = 0;
    if (avg > 45 && renderScale > 0.7) {
      renderScale = renderScale > 0.85 ? 0.85 : 0.7;
      qualityGoodTime = 0;
      resize();
    } else if (avg < 37 && renderScale < 1) {
      qualityGoodTime += windowTime;
      if (qualityGoodTime >= qualityRecoveryDelay) {
        renderScale = renderScale < 0.85 ? 0.85 : 1;
        qualityGoodTime = 0;
        qualityRecoveryDelay = Math.min(120000, qualityRecoveryDelay * 2);
        resize();
      }
    } else {
      qualityGoodTime = 0;
    }
  }

  function setHudText(id, text) {
    var el = shadow.getElementById(id);
    if (el && el.textContent !== text) el.textContent = text;
  }

  function updateHud() {
    var demo = state.demo || state.autoDemo;
    var status, dot;
    if (demo) { status = state.demo ? 'Demo Fallback' : 'Demo (no Space participants found)'; dot = ' dot demo'; }
    else { status = (state.isReplay ? 'Replay from X Space' : 'Live from X Space'); dot = state.speakingCount ? ' dot on' : ' dot'; }
    setHudText('topStatus', status);
    var dotEl = shadow.getElementById('topDot');
    if (dotEl.className !== 'dot' + dot) dotEl.className = 'dot' + dot;
    var speakers = [];
    for (var i = 0; i < state.stage.length && speakers.length < 3; i++) {
      var person = state.stage[i];
      if (person.speaking) speakers.push(person.handle ? '@' + person.handle : person.label);
    }
    setHudText('topSpeaker', '🎙 ' + (speakers.length ? speakers.join(', ') : '—'));
    setHudText('counts', demo
      ? 'Demo cast · Stage ' + state.stage.length + ' · Crowd ' + state.crowd.length
      : 'Stage ' + state.detectedStage + ' · Crowd ' + state.detectedCrowd + (state.detectedCrowd > state.crowd.length ? ' (showing ' + state.crowd.length + ')' : '') + ' · Talking ' + state.speakingCount);
  }

  var resizeTimer = null;
  window.addEventListener('resize', function () {
    if (!overlayOpen) return;
    pollScanAt = -Infinity;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      resizeTimer = null;
      if (overlayOpen) applyWindowLayout();
    }, 80);
  });

  // Debug/testing hook (read-only snapshot).
  Object.defineProperty(window, '__xshtick', {
    value: {
      scan: function () { var s = scanSpace(); var sp = splitRoles(s); return { found: s.found, rolesSeen: s.rolesSeen, people: s.people.map(function (p) { return { name: p.name, handle: p.handle, role: p.role, speaking: p.speaking, reasons: p.reasons, src: p.src }; }), stage: sp.stage.map(function (p) { return p.name; }), crowd: sp.crowd.map(function (p) { return p.name; }) }; },
      diagnostic: buildDiagnostic,
      panelDiag: panelDiag,
      state: function () { return { open: overlayOpen, demo: state.demo, autoDemo: state.autoDemo, stage: state.stage.map(function (p) { return { label: p.label, speaking: p.speaking, detected: p.detected, talkTime: Math.round(p.talkTime), imgOk: p.imgOk }; }), crowd: state.crowd.length, fps: host ? host.dataset.fps : null }; },
      open: openOverlay,
      close: closeOverlay
    },
    configurable: false
  });

  // Page-console helper. Content scripts live in an isolated world, so also expose it through a
  // DOM event bridge: in the page console, dispatchEvent(new Event('xshtick-panel-diag')) prints the outline.
  try { Object.defineProperty(window, '__xshtickPanelDiag', { value: panelDiag, configurable: true }); } catch (e) {}
  document.addEventListener('xshtick-panel-diag', function () { panelDiag(); });
  // Page-console bridge: lets the owner run window.__xshtick.panelDiag() from the normal page console.
  // Only the sanitized diag text crosses to the page, via a DOM attribute.
  try {
    document.addEventListener('xshtick-diag-request', function () {
      var text = '';
      try { text = panelDiag(); } catch (e) { text = 'diag failed'; }
      try {
        document.documentElement.setAttribute('data-xshtick-diag', text);
        document.dispatchEvent(new CustomEvent('xshtick-diag-response'));
      } catch (e) {}
    });
    // Firefox: export a wrapper onto the page window directly (no inline script, CSP-safe).
    try {
      if (typeof window.wrappedJSObject !== 'undefined' && typeof exportFunction === 'function') {
        var pw = window.wrappedJSObject;
        var fn = exportFunction(function () {
          var text = '';
          try { text = panelDiag(); } catch (e) { text = 'diag failed'; }
          return text;
        }, pw);
        var obj = pw.__xshtick || new pw.Object();
        obj.panelDiag = fn;
        pw.__xshtick = obj;
        pw.__xshtickPanelDiag = fn;
      }
    } catch (e) {}
    var bridge = document.createElement('script');
    bridge.textContent = '(function(){try{var x=window.__xshtick||{};if(x.panelDiag&&x.__bridged)return;x.panelDiag=function(){document.dispatchEvent(new Event("xshtick-diag-request"));var t=document.documentElement.getAttribute("data-xshtick-diag")||"";document.documentElement.removeAttribute("data-xshtick-diag");return t;};x.__bridged=true;window.__xshtick=x;window.__xshtickPanelDiag=x.panelDiag;}catch(e){}})();';
    (document.documentElement || document.head).appendChild(bridge);
    bridge.remove();
  } catch (e) {}


  // ---- Dev-mode diagnostic readout: Ctrl+Shift+Alt+D while a Space is open ----
  var recentErrors = [];
  function noteError(msg) {
    try {
      var t = String(msg || '').replace(/\s+/g, ' ').slice(0, 160);
      // strip URLs, @handles and quoted strings so nothing personal is kept
      t = t.replace(/https?:\/\/\S+/g, '<url>').replace(/@[A-Za-z0-9_]+/g, '@<handle>').replace(/"[^"]*"|'[^']*'/g, '<str>');
      recentErrors.push(new Date().toTimeString().slice(0, 8) + ' ' + t);
      if (recentErrors.length > 5) recentErrors.shift();
    } catch (e) {}
  }
  window.addEventListener('error', function (e) { noteError((e && e.message) || 'error'); });
  window.addEventListener('unhandledrejection', function (e) { var r = e && e.reason; noteError('unhandledrejection: ' + ((r && r.message) || r || '')); });

  function browserLabel() {
    var ua = navigator.userAgent || '';
    var m;
    if ((m = /Firefox\/([\d.]+)/.exec(ua))) return 'Firefox ' + m[1];
    if ((m = /Edg\/([\d.]+)/.exec(ua))) return 'Edge ' + m[1];
    if ((m = /Chrome\/([\d.]+)/.exec(ua))) return 'Chrome ' + m[1];
    if ((m = /Version\/([\d.]+).*Safari/.exec(ua))) return 'Safari ' + m[1];
    return 'other';
  }

  function buildDevDiag() {
    var lines = [];
    var ver = '?';
    try { ver = chrome.runtime.getManifest().version; } catch (e) {}
    var scan;
    try { scan = scanSpace(); } catch (e) { noteError('scan failed: ' + (e && e.message)); scan = { root: null, people: [], rolesSeen: false }; }
    var split = { stage: [], crowd: [], crowdTotal: 0 };
    try { split = splitRoles(scan); } catch (e) { noteError('split failed: ' + (e && e.message)); }
    var root = scan.root;
    var tid = root ? (root.getAttribute('data-testid') || root.tagName.toLowerCase()) : 'none';
    lines.push('Xshtick diagnostics v' + ver + ' · ' + new Date().toISOString());
    lines.push('browser=' + browserLabel() + ' viewport=' + window.innerWidth + 'x' + window.innerHeight + ' dpr=' + (window.devicePixelRatio || 1));
    lines.push('root=' + tid + (root ? ' ' + Math.round(root.getBoundingClientRect().width) + 'x' + Math.round(root.getBoundingClientRect().height) : ''));
    lines.push('people=' + scan.people.length + ' stage=' + split.stage.length + ' crowd=' + split.crowdTotal +
      ' rolesSeen=' + !!scan.rolesSeen + ' inferred=' + (scan.stageInferred || 0) + ' anonymous=' + !!scan.anonymous +
      ' overlay=' + (overlayOpen ? 'open' : 'closed'));
    // Stable anonymous ids: P1, P2 ... in scan order.
    var ids = new Map();
    scan.people.forEach(function (p, i) { ids.set(p.key, 'P' + (i + 1)); });
    var stageKeys = new Set(split.stage.map(function (p) { return p.key; }));
    lines.push('-- people (role / rule / where / speaking) --');
    scan.people.slice(0, 80).forEach(function (p) {
      var rule = p.roleRule || (p.role ? 'label' : 'none');
      if (!scan.rolesSeen && stageKeys.has(p.key)) rule = rule === 'none' ? 'position' : rule;
      var rs = p.tile ? p.tile.getBoundingClientRect() : null;
      lines.push(ids.get(p.key) + ' role=' + (p.role || 'none') + ' rule=' + rule +
        ' where=' + (stageKeys.has(p.key) ? 'stage' : 'crowd') +
        ' speaking=' + (p.speaking ? 'Y' : 'n') + ' [' + (p.reasons || []).join(',') + ']'
        + (p.name === 'Guest' ? ' name=Guest' : '') + (p.handle ? '' : ' handle=none') +
        (rs ? ' tile=' + Math.round(rs.width) + 'x' + Math.round(rs.height) : '') +
        (stageKeys.has(p.key) && p.tile && p.img ? ' fp{' + speakFingerprint(p.tile, p.img) + '}' : ''));
    });
    if (scan.people.length > 80) lines.push('... ' + (scan.people.length - 80) + ' more');
    var st = null;
    try { st = window.__xshtick && window.__xshtick.state ? window.__xshtick.state() : null; } catch (e) {}
    if (st) {
      var sp = (st.stage || []).filter(function (d) { return d.speaking; }).length;
      lines.push('rendered: open=' + !!st.open + ' stage=' + (st.stage || []).length + ' crowd=' + (st.crowd || 0) + ' talking=' + sp);
    }
    lines.push('-- equalizer --');
    try { lines.push(getEqDiagnostic()); } catch (e) { lines.push('eq diag unavailable'); }
    lines.push('-- panel outline (grid first) --');
    try {
      var pd = panelDiag().split('\n');
      var gi = -1;
      for (var g = 0; g < pd.length; g++) if (/-- participant tiles/.test(pd[g])) { gi = g; break; }
      var oi = -1;
      for (var o = 0; o < pd.length; o++) if (/-- outline/.test(pd[o])) { oi = o; break; }
      if (gi >= 0) lines = lines.concat(pd.slice(gi, oi >= 0 ? oi : undefined));
      lines = lines.concat(pd.slice(0, gi >= 0 ? gi : undefined));
      if (oi >= 0) lines = lines.concat(pd.slice(oi));
    } catch (e) { lines.push('outline unavailable'); }
    lines.push('-- recent errors (' + recentErrors.length + ') --');
    lines = lines.concat(recentErrors.length ? recentErrors : ['none']);
    return lines.join('\n');
  }

  function showDiagToast(msg) {
    try {
      if (!shadow) return;
      var t = shadow.getElementById('xshtick-diag-toast');
      if (!t) {
        t = document.createElement('div');
        t.id = 'xshtick-diag-toast';
        t.setAttribute('role', 'status');
        t.style.cssText = 'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);background:#1d1f23;color:#fff;padding:8px 14px;border-radius:999px;font:600 13px system-ui,sans-serif;z-index:2147483647;pointer-events:none;box-shadow:0 2px 10px rgba(0,0,0,.4);opacity:0;transition:opacity .2s';
        shadow.appendChild(t);
      }
      t.textContent = msg;
      t.style.opacity = '1';
      clearTimeout(t.__hide);
      t.__hide = setTimeout(function () { t.style.opacity = '0'; }, 2500);
    } catch (e) {}
  }

  function downloadDiag(text) {
    try {
      var blob = new Blob([text], { type: 'text/plain' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'xshtick-diagnostics.txt';
      a.style.display = 'none';
      (document.body || document.documentElement).appendChild(a);
      a.click();
      setTimeout(function () { try { a.remove(); URL.revokeObjectURL(url); } catch (e) {} }, 1000);
      return true;
    } catch (e) { return false; }
  }

  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      (document.body || document.documentElement).appendChild(ta);
      ta.select();
      var ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (e) { return false; }
  }

  function deliverDiag(text) {
    var done = function (ok) {
      if (ok) { showDiagToast('Xshtick diagnostics copied'); return; }
      var dl = downloadDiag(text);
      showDiagToast(dl ? 'Xshtick diagnostics saved as xshtick-diagnostics.txt' : 'Xshtick diagnostics could not be copied');
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(legacyCopy(text)); });
        return;
      }
    } catch (e) {}
    done(legacyCopy(text));
  }

  function isTypingTarget(e) {
    var path = e.composedPath ? e.composedPath() : [e.target];
    for (var i = 0; i < path.length; i++) {
      var el = path[i];
      if (!el || el.nodeType !== 1) continue;
      var tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (el.isContentEditable) return true;
      var ce = el.getAttribute && el.getAttribute('contenteditable');
      if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
      if (el.getAttribute && el.getAttribute('role') === 'textbox') return true;
    }
    var a = document.activeElement;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return true;
    return false;
  }

  window.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey && e.shiftKey && e.altKey) || e.metaKey) return;
    if (e.code !== 'KeyD' && String(e.key).toLowerCase() !== 'd') return;
    if (e.repeat) return;
    if (isTypingTarget(e)) return;
    var root = null;
    try { root = findSpaceRoot(); } catch (err) {}
    if (!root) return;
    e.preventDefault();
    e.stopPropagation();
    var text;
    try { text = buildDevDiag(); } catch (err) { noteError('diag failed: ' + (err && err.message)); text = 'Xshtick diagnostics failed'; }
    deliverDiag(text);
  }, true);

  if (document.body) startPresence();
  else document.addEventListener('DOMContentLoaded', startPresence, { once: true });
})();
