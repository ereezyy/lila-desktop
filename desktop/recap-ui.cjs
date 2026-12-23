// recap-ui.cjs — injected into index.html by main.cjs after load. The existing
// renderer.js is untouched: this only adds the new controls and audio path.
(function () {
  'use strict';
  if (window.__lilaRecapUi) return;
  window.__lilaRecapUi = true;
  var api = window.api;
  if (!api) return;

  var style = document.createElement('style');
  style.textContent = [
    '#recaprow{display:flex;align-items:center;gap:8px;margin:0 0 6px;font:11px/1.3 system-ui;color:rgba(255,255,255,.65);flex:0 0 auto;-webkit-app-region:no-drag;}',
    '#recaptoggle{font:inherit;color:inherit;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.16);border-radius:999px;padding:3px 9px;cursor:pointer;-webkit-app-region:no-drag;}',
    '#recaptoggle.on{background:rgba(255,122,176,.28);border-color:rgba(255,122,176,.6);color:#fff;}',
    '#recapdelaywrap{display:flex;align-items:center;gap:4px;white-space:nowrap;-webkit-app-region:no-drag;}',
    '#recapdelay{width:46px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.14);border-radius:6px;color:inherit;font:inherit;padding:1px 4px;-webkit-app-region:no-drag;}',
    '#panel .prh{position:absolute;z-index:5;-webkit-app-region:no-drag;touch-action:none;}',
    '#panel .prh.n{left:10px;right:10px;top:-3px;height:7px;cursor:ns-resize;}',
    '#panel .prh.s{left:10px;right:10px;bottom:-3px;height:7px;cursor:ns-resize;}',
    '#panel .prh.e{top:10px;bottom:10px;right:-3px;width:7px;cursor:ew-resize;}',
    '#panel .prh.w{top:10px;bottom:10px;left:-3px;width:7px;cursor:ew-resize;}',
    '#panel .prh.ne{right:-4px;top:-4px;width:12px;height:12px;cursor:nesw-resize;}',
    '#panel .prh.nw{left:-4px;top:-4px;width:12px;height:12px;cursor:nwse-resize;}',
    '#panel .prh.se{right:-4px;bottom:-4px;width:12px;height:12px;cursor:nwse-resize;}',
    '#panel .prh.sw{left:-4px;bottom:-4px;width:12px;height:12px;cursor:nesw-resize;}',
    '#panel .tabs{cursor:move;flex:0 0 auto;}',
    '#panel .tab{cursor:pointer;}',
    '#panel .body{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow:hidden;}',
    '#view-chat{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;}',
    '#view-inbox,#view-board{flex:1 1 auto;min-height:0;overflow-y:auto;}',
    '#chatlog{flex:1 1 auto;min-height:36px;height:auto;overflow-y:auto;}',
    '#chatrow{flex:0 0 auto;}',
    '#micstate{flex:0 0 auto;}',
    '#toggle{right:8px;bottom:22px;}',
    '#avatarresize{position:fixed;right:0;bottom:0;width:16px;height:16px;z-index:60;cursor:nwse-resize;-webkit-app-region:no-drag;touch-action:none;background:transparent;}',
    '#avatarresize::after{content:"";position:absolute;right:4px;bottom:4px;width:7px;height:7px;border-right:2px solid rgba(255,255,255,.5);border-bottom:2px solid rgba(255,255,255,.5);border-radius:0 0 2px 0;pointer-events:none;}',
    '#avatarresize:hover::after{border-color:rgba(255,122,176,.95);}'
  ].join('\n');
  document.head.appendChild(style);

  // ---------- recorded user-busy flag: never narrate over the user ----------
  var userBusy = false;
  function setBusy(v) {
    v = !!v;
    if (v === userBusy) return;
    userBusy = v;
    try { api.userBusy(v); } catch (_) {}
  }

  // ---------- recap audio: separate one-at-a-time channel ----------
  var recapCtx = null, recapSrc = null;
  function getRecapCtx() {
    if (!recapCtx) { var AC = window.AudioContext || window.webkitAudioContext; recapCtx = new AC(); }
    if (recapCtx.state === 'suspended') { try { recapCtx.resume(); } catch (_) {} }
    return recapCtx;
  }
  function stopRecap() {
    if (recapSrc) { try { recapSrc.onended = null; recapSrc.stop(); } catch (_) {} recapSrc = null; }
  }
  if (api.onRecapStop) api.onRecapStop(function () { stopRecap(); });
  if (api.onRecapSpeech) api.onRecapSpeech(function (d) {
    stopRecap();                                   // newest only, never a backlog
    var done = function () { if (d && d.id) { try { api.recapDone(d.id); } catch (_) {} } };
    if (!d || !d.pcm || d.pcm.byteLength < 2) { done(); return; }
    var act = document.getElementById('activity');
    if (act && act.dataset.state === 'speaking') { done(); return; }   // the final answer has priority
    try {
      var ctx = getRecapCtx();
      var i16 = new Int16Array(d.pcm);
      var buf = ctx.createBuffer(1, i16.length, d.sampleRate || 24000);
      var ch = buf.getChannelData(0);
      for (var i = 0; i < i16.length; i++) ch[i] = i16[i] / 32768;
      var src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      recapSrc = src;
      src.onended = function () { if (recapSrc === src) recapSrc = null; done(); };
      src.start();
    } catch (e) { done(); }
  });
  // the moment the final answer starts playing, drop any recap audio
  var actEl = document.getElementById('activity');
  if (actEl && window.MutationObserver) {
    try {
      new MutationObserver(function () {
        if (actEl.dataset.state === 'speaking') stopRecap();
      }).observe(actEl, { attributes: true, attributeFilter: ['data-state'] });
    } catch (_) {}
  }

  // ---------- Live Recap toggle + delay ----------
  var viewChat = document.getElementById('view-chat');
  if (viewChat) {
    var row = document.createElement('div');
    row.id = 'recaprow';
    row.innerHTML = '<button id="recaptoggle" type="button" title="Live Recap: short spoken updates while Lila works">Live Recap: Off</button>' +
      '<label id="recapdelaywrap">start after <input id="recapdelay" type="number" min="0.3" max="10" step="0.1" value="1.5" aria-label="recap start delay in seconds"> s</label>';
    viewChat.insertBefore(row, viewChat.firstChild);
    var recBtn = document.getElementById('recaptoggle');
    var recDelay = document.getElementById('recapdelay');
    var recapOn = false;
    var paint = function (r) {
      if (!r) return;
      recapOn = !!r.enabled;
      recBtn.textContent = 'Live Recap: ' + (recapOn ? 'On' : 'Off');
      recBtn.classList.toggle('on', recapOn);
      var ms = Number(r.delayMs) || 1500;
      if (document.activeElement !== recDelay) recDelay.value = String(Math.round(ms / 100) / 10);
    };
    api.recapState().then(paint).catch(function () {});
    if (api.onRecapState) api.onRecapState(paint);
    recBtn.addEventListener('click', function () {
      api.setRecap({ enabled: !recapOn }).then(paint).catch(function () {});
    });
    var commitDelay = function () {
      var v = parseFloat(recDelay.value);
      if (isFinite(v)) api.setRecap({ delayMs: Math.round(v * 1000) }).then(paint).catch(function () {});
    };
    recDelay.addEventListener('change', commitDelay);
    recDelay.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter') commitDelay();
    });
  }

  // ---------- panel geometry: 8 drag handles + drag the tab bar to move ----------
  var panel = document.getElementById('panel');
  var MINW = 220, MINH = 160;
  var pref = null, rendered = null;
  function defaultPref() {
    var W = window.innerWidth, H = window.innerHeight;
    var w = Math.min(396, Math.max(0, W - 12));
    var h = Math.min(340, Math.max(0, Math.round(H * 0.62)));
    return { left: 6, top: Math.max(0, H - h - 6), width: w, height: h };
  }
  function renderPanel() {
    if (!panel || !pref) return;
    var W = window.innerWidth, H = window.innerHeight;
    var minW = Math.min(MINW, W), minH = Math.min(MINH, H);
    var w = Math.max(minW, Math.min(Math.round(pref.width), W));
    var h = Math.max(minH, Math.min(Math.round(pref.height), H));
    var left = Math.max(0, Math.min(Math.round(pref.left), Math.max(0, W - w)));
    var top = Math.max(0, Math.min(Math.round(pref.top), Math.max(0, H - h)));
    rendered = { left: left, top: top, width: w, height: h };
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
    panel.style.width = w + 'px';
    panel.style.height = h + 'px';
    panel.style.bottom = 'auto';
    panel.style.maxHeight = 'none';
  }
  function savePanel() {
    if (!pref) return;
    try { api.setPanelBounds(pref).catch(function () {}); } catch (_) {}
  }
  if (panel) {
    api.uiState().then(function (s) { if (s && s.panel) { pref = s.panel; renderPanel(); } }).catch(function () {});
    window.addEventListener('resize', function () { if (pref) renderPanel(); });
    var toggleBtn = document.getElementById('toggle');
    if (toggleBtn) toggleBtn.addEventListener('click', function () {
      setTimeout(function () {
        if (panel.classList.contains('open') && !pref) { pref = defaultPref(); renderPanel(); }
      }, 0);
    });
    ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].forEach(function (dir) {
      var hEl = document.createElement('div');
      hEl.className = 'prh ' + dir;
      hEl.dataset.dir = dir;
      hEl.addEventListener('pointerdown', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (!pref) pref = defaultPref();
        renderPanel();
        var start = { left: rendered.left, top: rendered.top, width: rendered.width, height: rendered.height, px: ev.screenX, py: ev.screenY };
        var W = window.innerWidth, H = window.innerHeight;
        var minW = Math.min(MINW, W), minH = Math.min(MINH, H);
        function move(e2) {
          var dx = e2.screenX - start.px, dy = e2.screenY - start.py;
          var width = start.width, height = start.height, left = start.left, top = start.top;
          if (dir.indexOf('e') >= 0) width = start.width + dx;
          if (dir.indexOf('s') >= 0) height = start.height + dy;
          if (dir.indexOf('w') >= 0) width = start.width - dx;
          if (dir.indexOf('n') >= 0) height = start.height - dy;
          width = Math.max(minW, Math.min(Math.round(width), W));
          height = Math.max(minH, Math.min(Math.round(height), H));
          if (dir.indexOf('w') >= 0) left = start.left + (start.width - width);
          if (dir.indexOf('n') >= 0) top = start.top + (start.height - height);
          left = Math.max(0, Math.min(Math.round(left), Math.max(0, W - width)));
          top = Math.max(0, Math.min(Math.round(top), Math.max(0, H - height)));
          pref = { left: left, top: top, width: width, height: height };
          renderPanel();
        }
        function up() {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          try { hEl.releasePointerCapture(ev.pointerId); } catch (_) {}
          savePanel();
        }
        try { hEl.setPointerCapture(ev.pointerId); } catch (_) {}
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
      });
      panel.appendChild(hEl);
    });
    var tabs = panel.querySelector('.tabs');
    if (tabs) {
      var suppressClick = false;
      tabs.addEventListener('pointerdown', function (ev) {
        if (ev.button !== 0) return;
        if (!pref) { pref = defaultPref(); renderPanel(); }
        var start = { left: rendered.left, top: rendered.top, width: rendered.width, height: rendered.height, px: ev.screenX, py: ev.screenY };
        var moved = false;
        function move(e2) {
          var dx = e2.screenX - start.px, dy = e2.screenY - start.py;
          if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
          moved = true;
          suppressClick = true;
          var W = window.innerWidth, H = window.innerHeight;
          pref = {
            left: Math.max(0, Math.min(Math.round(start.left + dx), Math.max(0, W - start.width))),
            top: Math.max(0, Math.min(Math.round(start.top + dy), Math.max(0, H - start.height))),
            width: start.width, height: start.height
          };
          renderPanel();
        }
        function up() {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          if (moved) { savePanel(); setTimeout(function () { suppressClick = false; }, 60); }
        }
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
      });
      tabs.addEventListener('click', function (ev) {
        if (suppressClick) { ev.stopPropagation(); ev.preventDefault(); }
      }, true);
    }
  }

  // ---------- avatar resize handle (bottom-right corner) ----------
  var ar = document.createElement('div');
  ar.id = 'avatarresize';
  ar.title = 'drag to resize Lila';
  document.body.appendChild(ar);
  ar.addEventListener('pointerdown', function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    var sx = ev.screenX, sy = ev.screenY;
    try { api.avatarResizeStart(); } catch (_) {}
    function move(e2) { try { api.avatarResize(e2.screenX - sx, e2.screenY - sy); } catch (_) {} }
    function up() {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      try { ar.releasePointerCapture(ev.pointerId); } catch (_) {}
      try { api.avatarResizeEnd(); } catch (_) {}
    }
    try { ar.setPointerCapture(ev.pointerId); } catch (_) {}
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });

  // ---------- talk / stop detection (never narrate over the user) ----------
  window.addEventListener('keydown', function (e) {
    if (e.code === 'Space' && document.activeElement !== document.getElementById('chatinput')) { stopRecap(); setBusy(true); }
  });
  window.addEventListener('keyup', function (e) { if (e.code === 'Space') setBusy(false); });
  var pttBtn = document.getElementById('ptt');
  if (pttBtn) {
    pttBtn.addEventListener('pointerdown', function () { stopRecap(); setBusy(true); });
    window.addEventListener('pointerup', function () { if (userBusy) setBusy(false); });
    window.addEventListener('pointercancel', function () { if (userBusy) setBusy(false); });
  }
  var actStop = document.getElementById('actstop');
  if (actStop) actStop.addEventListener('click', function () { stopRecap(); setBusy(false); });
  window.addEventListener('keydown', function (e) { if (e.key === 'Escape') stopRecap(); });
  // the user sent a chat message: that is a new turn, main interrupts the recap
  var chatInput = document.getElementById('chatinput');
  if (chatInput) chatInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') stopRecap(); });
})();
