/*
 * ADR Bridge Panel — on-page controls for the ADR Bridge
 * =====================================================================
 *
 * Companion to adr-bridge.js (the ADR Bridge, v1). Written 2026-11-30.
 *
 * Why this file exists: Caelum plays A Dark Room through a browser
 * harness that can only read page text and click page elements. It has
 * no developer console and no way to run typed JavaScript. The bridge
 * on its own is therefore invisible and unreachable to him. This panel
 * puts the bridge on the page itself:
 *
 *   - a visible panel (a plain div) with ordinary DOM buttons,
 *   - the snapshot (ADR.say() output) rendered as page text,
 *   - the bridge's recent action log (ADR.log) rendered as page text.
 *
 * Load order (in index.html): the game's own scripts first, then
 * adr-bridge.js, then this file. This panel only ever READS from the
 * bridge (ADR.say, ADR.log, ADR.fighter.isOn) or calls the bridge's
 * own controls when one of its buttons is clicked by a person/agent.
 *
 * SAFETY POSTURE
 * --------------
 * The panel NEVER enables the fighter on its own: not on load, not on
 * a timer, not ever. ADR.fighter.on() runs only when the
 * "ADR Fighter ON" button is physically clicked. On load the fighter
 * is exactly as the bridge left it: OFF.
 */

(function () {
  'use strict';

  var PANEL_ID = 'adr-bridge-panel';
  var SNAPSHOT_ID = 'adr-panel-snapshot';
  var LOG_ID = 'adr-panel-log';
  var STATUS_ID = 'adr-panel-status';
  var SLICE_ID = 'adr-panel-slice';
  var SLICE_INFO_ID = 'adr-panel-slice-info';
  var SLICE_OFFSET_ID = 'adr-panel-slice-offset';
  var SLICE_LEN = 1200;
  var OFFSET_KEY = 'adrPanelBackupOffset';
  var LOG_LINES = 15;
  var LOG_REFRESH_MS = 2000;
  var WAIT_FOR_BRIDGE_MS = 30000;

  function el(tag, id, text) {
    var node = document.createElement(tag);
    if (id) node.id = id;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function bridgeReady() {
    return typeof window.ADR !== 'undefined' &&
           window.ADR &&
           typeof window.ADR.say === 'function' &&
           typeof window.ADR.fighter === 'object';
  }

  function refreshLog() {
    var logBox = document.getElementById(LOG_ID);
    if (!logBox) return;
    var lines = [];
    if (typeof window.ADR !== 'undefined' && window.ADR && Array.isArray(window.ADR.log)) {
      lines = window.ADR.log.slice(-LOG_LINES);
    }
    logBox.textContent = lines.length ? lines.join('\n') : '(bridge log is empty)';
  }

  function refreshStatus() {
    var status = document.getElementById(STATUS_ID);
    if (!status) return;
    var on = false;
    try {
      on = !!(window.ADR && window.ADR.fighter && window.ADR.fighter.isOn());
    } catch (e) { /* leave as OFF on any doubt */ }
    status.textContent = 'Fighter status: ' + (on ? 'ON' : 'OFF') +
      ' — master switch: ' +
      ((window.ADR && window.ADR.enabled === false) ? 'OFF (bridge passive)' : 'on');
  }

  function refresh() {
    refreshLog();
    refreshStatus();
  }

  // --- Backup slice viewer (read-only). ---
  // The export code is captured ONCE and cached, so every slice in a
  // session comes from the same string even while the village keeps
  // producing. "Start" recaptures a fresh code and resets the offset.
  // The offset is kept in localStorage so a page reload resumes place.
  var backupCode = null;

  function backupOffset() {
    var n = parseInt(window.localStorage.getItem(OFFSET_KEY) || '0', 10);
    return isNaN(n) || n < 0 ? 0 : n;
  }

  function setBackupOffset(n) {
    window.localStorage.setItem(OFFSET_KEY, String(n));
  }

  function getBackupCode() {
    if (backupCode === null) {
      backupCode = window.ADR.exportSave();
    }
    return backupCode;
  }

  function showSlice() {
    var box = document.getElementById(SLICE_ID);
    var info = document.getElementById(SLICE_INFO_ID);
    if (!box || !info) return;
    var code = getBackupCode();
    if (typeof code !== 'string' || !code.length) {
      info.textContent = 'Backup slice: export unavailable.';
      box.textContent = '(no export code)';
      return;
    }
    var start = backupOffset();
    if (start >= code.length) {
      info.textContent = 'Backup slice: offset ' + start +
        ' is past the end of the code (' + code.length + ' characters).';
      box.textContent = '(end of code)';
      return;
    }
    var slice = code.substr(start, SLICE_LEN);
    info.textContent = 'Backup slice: characters ' + (start + 1) + '-' +
      (start + slice.length) + ' of ' + code.length +
      ' (offset ' + start + ', slice length ' + slice.length + ')';
    box.textContent = slice;
  }

  function showSnapshot() {
    var box = document.getElementById(SNAPSHOT_ID);
    if (!box) return;
    try {
      var text = window.ADR.say();
      if (typeof text !== 'string') {
        text = JSON.stringify(window.ADR.snapshot(), null, 2);
      }
      box.textContent = text;
    } catch (e) {
      box.textContent = 'ADR snapshot failed: ' + (e && e.message ? e.message : e);
    }
    refresh();
  }

  function buildPanel() {
    if (document.getElementById(PANEL_ID)) return; // build once only
    if (!document.body) return;

    var panel = el('div', PANEL_ID);
    panel.style.cssText = [
      'position:fixed', 'top:10px', 'left:10px', 'z-index:99999',
      'width:430px', 'max-width:92vw', 'max-height:92vh', 'overflow:auto',
      'background:#ffffff', 'color:#111111',
      'border:2px solid #333333', 'border-radius:6px',
      'padding:10px 12px',
      'font-family:monospace', 'font-size:13px', 'line-height:1.45',
      'box-shadow:0 2px 10px rgba(0,0,0,0.45)'
    ].join(';');

    var header = el('div', null, 'ADR Bridge Panel — fighter is OFF by default');
    header.style.cssText = 'font-weight:bold;margin-bottom:6px;';
    panel.appendChild(header);

    var status = el('div', STATUS_ID, 'Fighter status: OFF');
    status.style.cssText = 'margin-bottom:8px;';
    panel.appendChild(status);

    // --- Buttons: ordinary DOM buttons, one bridge call each. ---
    var buttonRow = el('div');
    buttonRow.style.cssText = 'margin-bottom:8px;';

    function addButton(label, handler) {
      var b = el('button', null, label);
      b.type = 'button';
      b.style.cssText = [
        'margin:0 6px 6px 0', 'padding:8px 10px', 'cursor:pointer',
        'font-family:monospace', 'font-size:13px',
        'background:#eeeeee', 'color:#111111',
        'border:1px solid #555555', 'border-radius:4px'
      ].join(';');
      b.addEventListener('click', function () {
        try { handler(); } catch (e) {
          var box = document.getElementById(SNAPSHOT_ID);
          if (box) box.textContent = 'Panel action failed: ' +
            (e && e.message ? e.message : e);
        }
        refresh();
      });
      buttonRow.appendChild(b);
    }

    addButton('ADR Snapshot', showSnapshot);
    addButton('ADR Fighter ON', function () { window.ADR.fighter.on(); });
    addButton('ADR Fighter OFF', function () { window.ADR.fighter.off(); });
    addButton('ADR Master OFF', function () { window.ADR.off(); });
    panel.appendChild(buttonRow);

    // --- Snapshot output area. ---
    var snapLabel = el('div', null, 'Snapshot (ADR.say()):');
    snapLabel.style.cssText = 'font-weight:bold;margin-bottom:2px;';
    panel.appendChild(snapLabel);

    var snap = el('pre', SNAPSHOT_ID, '(press "ADR Snapshot")');
    snap.style.cssText = [
      'white-space:pre-wrap', 'word-wrap:break-word',
      'background:#f4f4f4', 'border:1px solid #cccccc',
      'padding:6px', 'margin:0 0 8px 0', 'min-height:40px'
    ].join(';');
    panel.appendChild(snap);

    // --- Log area: last ~15 lines of ADR.log. ---
    var logLabel = el('div', null, 'Bridge log (latest ' + LOG_LINES + ' lines):');
    logLabel.style.cssText = 'font-weight:bold;margin-bottom:2px;';
    panel.appendChild(logLabel);

    var log = el('pre', LOG_ID, '');
    log.style.cssText = [
      'white-space:pre-wrap', 'word-wrap:break-word',
      'background:#f4f4f4', 'border:1px solid #cccccc',
      'padding:6px', 'margin:0', 'min-height:40px'
    ].join(';');
    panel.appendChild(log);

    // --- Backup slice viewer: renders the export save code as page
    // text, one slice at a time, so it can be read back exactly.
    // Read-only: it never changes game state. ---
    var sliceLabel = el('div', null, 'Backup (export save code, in slices):');
    sliceLabel.style.cssText = 'font-weight:bold;margin:10px 0 2px 0;';
    panel.appendChild(sliceLabel);

    var sliceInfo = el('div', SLICE_INFO_ID, 'Backup slice: none shown yet.');
    sliceInfo.style.cssText = 'margin-bottom:2px;';
    panel.appendChild(sliceInfo);

    var sliceBox = el('pre', SLICE_ID, '(press "ADR Backup Start")');
    sliceBox.style.cssText = [
      'white-space:pre-wrap', 'word-wrap:break-word',
      'background:#f4f4f4', 'border:1px solid #cccccc',
      'padding:6px', 'margin:0 0 8px 0', 'min-height:40px'
    ].join(';');
    panel.appendChild(sliceBox);

    var backupRow = el('div');
    backupRow.style.cssText = 'margin-bottom:8px;';

    function addBackupButton(label, handler) {
      var b = el('button', null, label);
      b.type = 'button';
      b.style.cssText = [
        'margin:0 6px 6px 0', 'padding:8px 10px', 'cursor:pointer',
        'font-family:monospace', 'font-size:13px',
        'background:#eeeeee', 'color:#111111',
        'border:1px solid #555555', 'border-radius:4px'
      ].join(';');
      b.addEventListener('click', function () {
        try { handler(); } catch (e) {
          sliceBox.textContent = 'Backup action failed: ' +
            (e && e.message ? e.message : e);
        }
        refresh();
      });
      backupRow.appendChild(b);
    }

    addBackupButton('ADR Backup Start', function () {
      backupCode = null; // recapture a fresh code
      setBackupOffset(0);
      showSlice();
    });
    addBackupButton('ADR Backup Next Slice', function () {
      setBackupOffset(backupOffset() + SLICE_LEN);
      showSlice();
    });

    var offsetInput = el('input', SLICE_OFFSET_ID);
    offsetInput.type = 'text';
    offsetInput.size = 8;
    offsetInput.placeholder = 'offset';
    offsetInput.style.cssText = [
      'margin:0 6px 6px 0', 'padding:8px', 'font-family:monospace',
      'font-size:13px', 'border:1px solid #555555', 'border-radius:4px'
    ].join(';');
    backupRow.appendChild(offsetInput);

    addBackupButton('ADR Backup Go To Offset', function () {
      var n = parseInt(offsetInput.value, 10);
      if (!isNaN(n) && n >= 0) {
        setBackupOffset(n);
        showSlice();
      }
    });
    panel.appendChild(backupRow);

    document.body.appendChild(panel);

    refresh();
    // Keep the log and status fresh while the page is open. This
    // timer only READS bridge state; it never calls the fighter.
    setInterval(refresh, LOG_REFRESH_MS);
  }

  function buildMissingPanel() {
    if (document.getElementById(PANEL_ID) || !document.body) return;
    var panel = el('div', PANEL_ID,
      'ADR Bridge Panel — WARNING: the ADR bridge object was not found ' +
      'on this page, so the panel controls are unavailable. ' +
      'Check that adr-bridge.js is loaded before bridge-panel.js.');
    panel.style.cssText = [
      'position:fixed', 'top:10px', 'left:10px', 'z-index:99999',
      'width:430px', 'max-width:92vw', 'background:#fff3f3', 'color:#660000',
      'border:2px solid #993333', 'border-radius:6px', 'padding:10px 12px',
      'font-family:monospace', 'font-size:13px', 'line-height:1.45'
    ].join(';');
    document.body.appendChild(panel);
  }

  function init() {
    var waited = 0;
    var timer = setInterval(function () {
      waited += 250;
      if (bridgeReady()) {
        clearInterval(timer);
        buildPanel();
      } else if (waited >= WAIT_FOR_BRIDGE_MS) {
        clearInterval(timer);
        buildMissingPanel();
      }
    }, 250);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
