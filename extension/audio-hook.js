(() => {
  'use strict';
  if (window.__xshtickAudioHookLoaded) return;
  window.__xshtickAudioHookLoaded = true;

  var EQ_N = 28;
  var MSG_KEY = '__xshtickEq';
  var active = false;
  var hookCtx = null;
  var hookAnalyser = null;
  var hookFreq = null;
  var eqTbl = null, eqTblSr = 0, eqTblLen = 0;

  // Passive registries (no strong refs to detached DOM nodes or closed PCs)
  var pcs = new Set();
  var localTrackIds = new Set();
  var seenMedia = new Set(); // WeakRef<HTMLMediaElement>
  var seenMediaWeak = new WeakSet();
  var waNodeTrackIds = new WeakMap(); // AudioNode -> string[]
  var waDestEntries = new Set(); // { ctxRef: WeakRef, nodeRef: WeakRef }
  var waDestWeak = new WeakSet();

  // Active taps (created only while overlay is open, released on close)
  var tappedTracks = new Map(); // trackId -> { track, src }
  var tappedMedia = new Map();  // el -> { el, src, ownedStream, owned }
  var tappedWa = new Map();     // node -> { ctx, node, analyser, freq }

  var scanTimer = null;
  var tickTimer = null;
  var logTimer = null;
  var lastLogSig = '';
  var errCount = 0;
  var lastDiag = {
    pcs: 0, remoteTracks: 0, localExcluded: 0,
    mediaAtt: 0, mediaDet: 0, waNodes: 0,
    tappedTracks: 0, tappedMedia: 0, tappedWa: 0,
    ctx: 'none', peak: 0, sum: 0, errs: 0
  };

  function noteErr() { errCount++; }

  function recordLocalTrack(track) {
    if (track && track.id) localTrackIds.add(track.id);
  }

  function recordMedia(el) {
    if (!el || typeof el !== 'object' || seenMediaWeak.has(el)) return;
    seenMediaWeak.add(el);
    try {
      if (typeof WeakRef === 'function') seenMedia.add(new WeakRef(el));
    } catch (e) {}
  }

  // --- Passive hooks (never alter, mute, reroute, or stop X's audio) ---
  var OrigRTC = window.RTCPeerConnection;
  function wrapRTC(Ctor) {
    if (typeof Ctor !== 'function') return Ctor;
    return new Proxy(Ctor, {
      construct: function (target, args, newTarget) {
        var pc = Reflect.construct(target, args, newTarget);
        try {
          pcs.add(pc);
          var onTrack = function () { if (active) scanSources(); };
          var onState = function () {
            if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
              pcs.delete(pc);
            }
            if (active) scanSources();
          };
          pc.addEventListener('track', onTrack);
          pc.addEventListener('connectionstatechange', onState);
          pc.addEventListener('signalingstatechange', onState);
        } catch (e) { noteErr(); }
        return pc;
      }
    });
  }
  if (typeof OrigRTC === 'function') {
    try {
      var WrappedRTC = wrapRTC(OrigRTC);
      window.RTCPeerConnection = WrappedRTC;
      if (window.webkitRTCPeerConnection === OrigRTC) {
        window.webkitRTCPeerConnection = WrappedRTC;
      }
    } catch (e) { noteErr(); }
  }
  if (typeof window.webkitRTCPeerConnection === 'function' && window.webkitRTCPeerConnection !== window.RTCPeerConnection) {
    try { window.webkitRTCPeerConnection = wrapRTC(window.webkitRTCPeerConnection); } catch (e) { noteErr(); }
  }

  // Track local outbound sender tracks so user's own mic is never tapped
  if (OrigRTC && OrigRTC.prototype) {
    var origAddTrack = OrigRTC.prototype.addTrack;
    if (typeof origAddTrack === 'function') {
      OrigRTC.prototype.addTrack = function (track) {
        try { recordLocalTrack(track); } catch (e) {}
        return origAddTrack.apply(this, arguments);
      };
    }
    var origAddTransceiver = OrigRTC.prototype.addTransceiver;
    if (typeof origAddTransceiver === 'function') {
      OrigRTC.prototype.addTransceiver = function (trackOrKind) {
        try { if (trackOrKind && typeof trackOrKind === 'object') recordLocalTrack(trackOrKind); } catch (e) {}
        return origAddTransceiver.apply(this, arguments);
      };
    }
  }
  if (typeof window.RTCRtpSender === 'function' && window.RTCRtpSender.prototype) {
    var origReplaceTrack = window.RTCRtpSender.prototype.replaceTrack;
    if (typeof origReplaceTrack === 'function') {
      window.RTCRtpSender.prototype.replaceTrack = function (track) {
        try { recordLocalTrack(track); } catch (e) {}
        return origReplaceTrack.apply(this, arguments);
      };
    }
  }

  // Passively observe detached new Audio() and HTMLMediaElement play/srcObject
  if (typeof window.Audio === 'function') {
    try {
      var OrigAudio = window.Audio;
      window.Audio = new Proxy(OrigAudio, {
        construct: function (target, args, newTarget) {
          var el = Reflect.construct(target, args, newTarget);
          try { recordMedia(el); } catch (e) {}
          return el;
        }
      });
    } catch (e) { noteErr(); }
  }
  if (typeof window.HTMLMediaElement === 'function' && window.HTMLMediaElement.prototype) {
    var origPlay = window.HTMLMediaElement.prototype.play;
    if (typeof origPlay === 'function') {
      window.HTMLMediaElement.prototype.play = function () {
        try { recordMedia(this); } catch (e) {}
        return origPlay.apply(this, arguments);
      };
    }
    try {
      var srcObjDesc = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'srcObject');
      if (srcObjDesc && typeof srcObjDesc.set === 'function') {
        Object.defineProperty(window.HTMLMediaElement.prototype, 'srcObject', {
          configurable: true,
          enumerable: srcObjDesc.enumerable,
          get: srcObjDesc.get,
          set: function (val) {
            try { if (val) recordMedia(this); } catch (e) {}
            return srcObjDesc.set.call(this, val);
          }
        });
      }
    } catch (e) { noteErr(); }
  }

  // Passively observe page Web Audio destination connections
  var origConnect = null;
  if (typeof window.AudioContext === 'function' && window.AudioContext.prototype) {
    var origCreateMSS = window.AudioContext.prototype.createMediaStreamSource;
    if (typeof origCreateMSS === 'function') {
      window.AudioContext.prototype.createMediaStreamSource = function (stream) {
        var node = origCreateMSS.apply(this, arguments);
        try {
          if (this !== hookCtx && stream && typeof stream.getAudioTracks === 'function') {
            var ids = stream.getAudioTracks().map(function (t) { return t.id; }).filter(Boolean);
            if (ids.length) waNodeTrackIds.set(node, ids);
          }
        } catch (e) {}
        return node;
      };
    }
  }
  if (typeof window.AudioNode === 'function' && window.AudioNode.prototype) {
    origConnect = window.AudioNode.prototype.connect;
    if (typeof origConnect === 'function') {
      window.AudioNode.prototype.connect = function (dest) {
        try {
          if (this && this.context && this.context !== hookCtx && dest && dest === this.context.destination) {
            if (!waDestWeak.has(this) && typeof WeakRef === 'function') {
              waDestWeak.add(this);
              waDestEntries.add({ ctxRef: new WeakRef(this.context), nodeRef: new WeakRef(this) });
            }
          }
        } catch (e) {}
        return origConnect.apply(this, arguments);
      };
    }
  }

  // --- Audio graph management ---
  function ensureHookCtx() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    if (!hookCtx) {
      hookCtx = new AC();
    }
    if (hookCtx.state === 'suspended') {
      try {
        var p = hookCtx.resume();
        if (p && p.catch) p.catch(function () {});
      } catch (e) {}
    }
    if (!hookAnalyser) {
      hookAnalyser = hookCtx.createAnalyser();
      hookAnalyser.fftSize = 1024;
      hookAnalyser.smoothingTimeConstant = 0.72;
      hookFreq = new Uint8Array(hookAnalyser.frequencyBinCount);
    }
    return true;
  }

  function stopOwnedStream(stream) {
    if (!stream) return;
    try {
      stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
    } catch (e) {}
  }

  function dropTrackTap(id) {
    var entry = tappedTracks.get(id);
    if (!entry) return;
    tappedTracks.delete(id);
    try { if (entry.src) entry.src.disconnect(); } catch (e) {}
    entry.track = null;
    entry.src = null;
  }

  function dropMediaTap(el) {
    var entry = tappedMedia.get(el);
    if (!entry) return;
    tappedMedia.delete(el);
    try { if (entry.src) entry.src.disconnect(); } catch (e) {}
    if (entry.owned) stopOwnedStream(entry.ownedStream);
    entry.el = null;
    entry.src = null;
    entry.ownedStream = null;
  }

  function dropWaTap(node) {
    var entry = tappedWa.get(node);
    if (!entry) return;
    tappedWa.delete(node);
    try { if (entry.node && entry.analyser) entry.node.disconnect(entry.analyser); } catch (e) {}
    try { if (entry.analyser) entry.analyser.disconnect(); } catch (e) {}
    entry.ctx = null;
    entry.node = null;
    entry.analyser = null;
    entry.freq = null;
  }

  function releaseAllTaps() {
    Array.from(tappedTracks.keys()).forEach(dropTrackTap);
    Array.from(tappedMedia.keys()).forEach(dropMediaTap);
    Array.from(tappedWa.keys()).forEach(dropWaTap);
    if (hookAnalyser) {
      try { hookAnalyser.disconnect(); } catch (e) {}
      hookAnalyser = null;
      hookFreq = null;
    }
    if (hookCtx && hookCtx.state === 'running') {
      try {
        var p = hookCtx.suspend();
        if (p && p.then) p.then(function () { if (!active && hookCtx) lastDiag.ctx = hookCtx.state; }).catch(function () {});
      } catch (e) {}
    }
  }

  function tapSingleTrack(track) {
    if (!track || track.kind !== 'audio' || track.readyState !== 'live') return false;
    var id = track.id;
    if (!id || localTrackIds.has(id) || tappedTracks.has(id)) return false;
    if (!ensureHookCtx()) return false;
    try {
      var single = new MediaStream([track]);
      var src = hookCtx.createMediaStreamSource(single);
      src.connect(hookAnalyser);
      tappedTracks.set(id, { track: track, src: src });
      return true;
    } catch (e) {
      noteErr();
      return false;
    }
  }

  function hasLiveSrcObjectAudio(el) {
    var s = el && el.srcObject;
    return !!(s && typeof s.getAudioTracks === 'function' && s.getAudioTracks().some(function (t) { return t.readyState === 'live'; }));
  }

  function mediaIsActive(el) {
    return !!(el && !el.muted && el.volume !== 0 && (!el.paused || hasLiveSrcObjectAudio(el)));
  }

  function tapCaptureMedia(el) {
    if (!el || tappedMedia.has(el) || !mediaIsActive(el)) return false;
    var stream = null;
    var src = null;
    try {
      if (typeof el.captureStream === 'function') stream = el.captureStream();
      else if (typeof el.mozCaptureStream === 'function') stream = el.mozCaptureStream();
      if (!stream) return false;
      if (typeof stream.getAudioTracks === 'function' && stream.getAudioTracks().length === 0) {
        stopOwnedStream(stream);
        return false;
      }
      if (!ensureHookCtx()) {
        stopOwnedStream(stream);
        return false;
      }
      src = hookCtx.createMediaStreamSource(stream);
      src.connect(hookAnalyser);
      tappedMedia.set(el, { el: el, src: src, ownedStream: stream, owned: true });
      return true;
    } catch (e) {
      noteErr();
      try { if (src) src.disconnect(); } catch (ignore) {}
      stopOwnedStream(stream);
      return false;
    }
  }

  function scanSources() {
    if (!active) return;

    // 1. Collect all local sender track IDs and all live remote WebRTC audio tracks
    var livePcs = 0;
    var remoteTracksList = [];
    var liveRemoteIds = new Set();

    pcs.forEach(function (pc) {
      try {
        if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
          pcs.delete(pc);
          return;
        }
        livePcs++;
        if (typeof pc.getSenders === 'function') {
          var senders = pc.getSenders();
          for (var s = 0; s < senders.length; s++) {
            if (senders[s] && senders[s].track) recordLocalTrack(senders[s].track);
          }
        }
        if (typeof pc.getReceivers === 'function') {
          var receivers = pc.getReceivers();
          for (var r = 0; r < receivers.length; r++) {
            var tr = receivers[r] && receivers[r].track;
            if (tr && tr.kind === 'audio' && tr.readyState === 'live' && !localTrackIds.has(tr.id)) {
              remoteTracksList.push(tr);
              liveRemoteIds.add(tr.id);
            }
          }
        }
      } catch (e) { noteErr(); }
    });

    // 2. Gather all attached & detached media elements
    var allMedia = new Set();
    var mediaAtt = 0, mediaDet = 0;
    try {
      var domMedia = document.querySelectorAll('audio,video');
      for (var d = 0; d < domMedia.length; d++) {
        allMedia.add(domMedia[d]);
      }
    } catch (e) {}
    seenMedia.forEach(function (ref) {
      var el = ref.deref();
      if (!el) { seenMedia.delete(ref); return; }
      allMedia.add(el);
    });

    var liveSrcObjTrackIds = new Set();
    var captureAudioCandidates = [];
    var captureVideoCandidates = [];

    allMedia.forEach(function (el) {
      if (el.isConnected) mediaAtt++;
      else mediaDet++;
      if (!mediaIsActive(el)) return;
      var s = el.srcObject;
      if (s && typeof s.getAudioTracks === 'function') {
        var tracks = s.getAudioTracks();
        for (var i = 0; i < tracks.length; i++) {
          var tr = tracks[i];
          if (tr && tr.readyState === 'live' && !localTrackIds.has(tr.id)) {
            liveSrcObjTrackIds.add(tr.id);
            tapSingleTrack(tr);
          }
        }
      } else if (el.isConnected || !el.paused) {
        if (el.tagName === 'AUDIO') captureAudioCandidates.push(el);
        else if (el.tagName === 'VIDEO') captureVideoCandidates.push(el);
      }
    });

    // 3. Tap all remote WebRTC tracks (deduplicated by track.id)
    for (var rt = 0; rt < remoteTracksList.length; rt++) {
      tapSingleTrack(remoteTracksList[rt]);
    }

    // 4. Prune dead/ended/local/detached track taps
    tappedTracks.forEach(function (entry, id) {
      var alive = entry.track && entry.track.readyState === 'live' && !localTrackIds.has(id) &&
        (liveRemoteIds.has(id) || liveSrcObjTrackIds.has(id));
      if (!alive) dropTrackTap(id);
    });

    // 5. Prune inactive captureStream media taps, then tap active listener/replay media
    tappedMedia.forEach(function (entry, el) {
      if (!mediaIsActive(el) || hasLiveSrcObjectAudio(el)) dropMediaTap(el);
    });
    for (var ca = 0; ca < captureAudioCandidates.length; ca++) {
      tapCaptureMedia(captureAudioCandidates[ca]);
    }
    var hasAudioCapture = false;
    tappedMedia.forEach(function (entry, el) {
      if (el.tagName === 'AUDIO') hasAudioCapture = true;
    });
    if (hasAudioCapture || tappedTracks.size > 0) {
      // Drop fallback video captures once real audio or WebRTC tracks are tapped
      tappedMedia.forEach(function (entry, el) {
        if (el.tagName !== 'AUDIO') dropMediaTap(el);
      });
    } else if (tappedMedia.size === 0) {
      for (var cv = 0; cv < captureVideoCandidates.length && tappedMedia.size === 0; cv++) {
        tapCaptureMedia(captureVideoCandidates[cv]);
      }
    }

    // 6. Passive Web Audio destination taps (only for non-local, non-already-tapped sources)
    var liveWaNodes = 0;
    var activeWaSet = new Set();
    waDestEntries.forEach(function (entry) {
      var ctx = entry.ctxRef.deref();
      var node = entry.nodeRef.deref();
      if (!ctx || !node || ctx.state === 'closed') {
        waDestEntries.delete(entry);
        return;
      }
      liveWaNodes++;
      var srcIds = waNodeTrackIds.get(node);
      if (srcIds && srcIds.length) {
        var allLocalOrTapped = srcIds.every(function (id) {
          return localTrackIds.has(id) || tappedTracks.has(id);
        });
        if (allLocalOrTapped) return;
      }
      activeWaSet.add(node);
      if (!tappedWa.has(node) && ctx.state === 'running' && origConnect) {
        try {
          var an = ctx.createAnalyser();
          an.fftSize = 1024;
          an.smoothingTimeConstant = 0.72;
          origConnect.call(node, an);
          tappedWa.set(node, { ctx: ctx, node: node, analyser: an, freq: new Uint8Array(an.frequencyBinCount) });
        } catch (e) { noteErr(); }
      }
    });
    tappedWa.forEach(function (entry, node) {
      if (!activeWaSet.has(node) || !entry.ctx || entry.ctx.state === 'closed') dropWaTap(node);
    });

    lastDiag.pcs = livePcs;
    lastDiag.remoteTracks = remoteTracksList.length;
    lastDiag.localExcluded = localTrackIds.size;
    lastDiag.mediaAtt = mediaAtt;
    lastDiag.mediaDet = mediaDet;
    lastDiag.waNodes = liveWaNodes;
    lastDiag.tappedTracks = tappedTracks.size;
    lastDiag.tappedMedia = tappedMedia.size;
    lastDiag.tappedWa = tappedWa.size;
    lastDiag.ctx = hookCtx ? hookCtx.state : 'none';
    lastDiag.errs = errCount;
  }

  function ensureEqTable(sr, fLen) {
    if (eqTbl && eqTblSr === sr && eqTblLen === fLen) return eqTbl;
    var nyq = sr * 0.5;
    var fMin = 80, fMax = 3400, logRatio = fMax / fMin;
    var tbl = [];
    for (var j = 0; j < EQ_N; j++) {
      var tj = EQ_N > 1 ? (j / (EQ_N - 1)) : 0.5;
      var cw = 0.78 + 0.22 * Math.exp(-Math.pow((tj - 0.5) / 0.48, 2));
      var fLo = fMin * Math.pow(logRatio, Math.max(0, (j - 0.5) / EQ_N));
      var fHi = fMin * Math.pow(logRatio, Math.min(1, (j + 0.5) / EQ_N));
      var bLo = Math.max(1, Math.min(fLen - 1, Math.floor((fLo / nyq) * fLen)));
      var bHi = Math.max(bLo, Math.min(fLen - 1, Math.ceil((fHi / nyq) * fLen)));
      var tilt = (0.58 + 0.78 * Math.pow(tj, 0.95)) * cw;
      tbl.push({ bLo: bLo, bHi: bHi, gain: tilt });
    }
    eqTbl = tbl;
    eqTblSr = sr;
    eqTblLen = fLen;
    return tbl;
  }

  function formatDiag(d) {
    return 'hook=1 pcs=' + d.pcs +
      ' remoteTracks=' + d.remoteTracks +
      ' localExcluded=' + d.localExcluded +
      ' media=' + (d.mediaAtt + d.mediaDet) + '(att=' + d.mediaAtt + ',det=' + d.mediaDet + ')' +
      ' waNodes=' + d.waNodes +
      ' tapped=' + (d.tappedTracks + d.tappedMedia + d.tappedWa) +
      '(trk=' + d.tappedTracks + ',med=' + d.tappedMedia + ',wa=' + d.tappedWa + ')' +
      ' ctx=' + d.ctx +
      ' peak=' + d.peak +
      ' sum=' + d.sum +
      ' errs=' + d.errs;
  }

  function maybeLogDiag(force) {
    var sig = lastDiag.pcs + ':' + lastDiag.remoteTracks + ':' + lastDiag.tappedTracks + ':' + lastDiag.tappedMedia + ':' + lastDiag.tappedWa + ':' + lastDiag.ctx;
    if (!force && sig === lastLogSig) return;
    lastLogSig = sig;
    try { console.info('[Xshtick EQ] ' + formatDiag(lastDiag)); } catch (e) {}
  }

  function tick() {
    if (!active) return;
    var bands = new Array(EQ_N);
    var sum = 0;
    var peak = 0;
    var sr = (hookCtx && hookCtx.sampleRate) ? hookCtx.sampleRate : 48000;
    var fLen = hookFreq ? hookFreq.length : 512;
    var combined = null;

    if (hookAnalyser && hookFreq && (tappedTracks.size > 0 || tappedMedia.size > 0)) {
      if (hookCtx && hookCtx.state === 'suspended') {
        try { var p = hookCtx.resume(); if (p && p.catch) p.catch(function () {}); } catch (e) {}
      }
      hookAnalyser.getByteFrequencyData(hookFreq);
      combined = hookFreq;
    }

    if (tappedWa.size > 0) {
      tappedWa.forEach(function (entry) {
        if (!entry.analyser || !entry.freq || !entry.ctx || entry.ctx.state !== 'running') return;
        entry.analyser.getByteFrequencyData(entry.freq);
        if (!combined) {
          combined = entry.freq;
          sr = entry.ctx.sampleRate || sr;
          fLen = entry.freq.length;
        } else {
          var n = Math.min(combined.length, entry.freq.length);
          for (var k = 0; k < n; k++) {
            if (entry.freq[k] > combined[k]) combined[k] = entry.freq[k];
          }
        }
      });
    }

    if (combined) {
      for (var m = 0; m < combined.length; m++) {
        var bv = combined[m];
        sum += bv;
        if (bv > peak) peak = bv;
      }
      var tbl = ensureEqTable(sr, combined.length);
      for (var i = 0; i < EQ_N; i++) {
        var band = tbl[i];
        var bPeak = 0, bAvg = 0, cnt = band.bHi - band.bLo + 1;
        for (var b = band.bLo; b <= band.bHi; b++) {
          var val = combined[b];
          if (val > bPeak) bPeak = val;
          bAvg += val;
        }
        var raw = ((bPeak * 0.72 + (bAvg / cnt) * 0.28) / 255);
        var shaped = raw * raw * band.gain * 0.92;
        bands[i] = shaped / (1 + shaped * 0.35);
      }
    } else {
      for (var z = 0; z < EQ_N; z++) bands[z] = 0;
    }

    lastDiag.ctx = hookCtx ? hookCtx.state : 'none';
    lastDiag.peak = peak;
    lastDiag.sum = sum;
    lastDiag.errs = errCount;

    try {
      window.postMessage({
        __xshtickEq: 'data',
        bands: bands,
        sum: sum,
        peak: peak,
        tapped: lastDiag.tappedTracks + lastDiag.tappedMedia + lastDiag.tappedWa,
        diag: formatDiag(lastDiag)
      }, '*');
    } catch (e) {}
  }

  function setActive(on) {
    on = !!on;
    if (on === active) return;
    active = on;
    if (active) {
      lastLogSig = '';
      scanSources();
      tick();
      if (!scanTimer) scanTimer = setInterval(scanSources, 1000);
      if (!tickTimer) tickTimer = setInterval(tick, 33);
      if (logTimer) clearTimeout(logTimer);
      logTimer = setTimeout(function () { logTimer = null; if (active) maybeLogDiag(true); }, 1500);
    } else {
      if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
      if (logTimer) { clearTimeout(logTimer); logTimer = null; }
      releaseAllTaps();
      lastDiag.tappedTracks = 0;
      lastDiag.tappedMedia = 0;
      lastDiag.tappedWa = 0;
      lastDiag.peak = 0;
      lastDiag.sum = 0;
      lastDiag.ctx = hookCtx ? hookCtx.state : 'none';
    }
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data || ev.data[MSG_KEY] !== 'ctrl') return;
    if (typeof ev.data.active === 'boolean') setActive(ev.data.active);
    if (ev.data.rescan && active) scanSources();
  });

  // Read-only sanitized diagnostic helper in page world (numbers/states only)
  try {
    Object.defineProperty(window, '__xshtickEqDiag', {
      value: function () { return formatDiag(lastDiag); },
      configurable: false
    });
  } catch (e) {}

  try {
    window.postMessage({ __xshtickEq: 'ready', diag: formatDiag(lastDiag) }, '*');
  } catch (e) {}
})();
