// Settings, backup / restore.
import { state, save, exportData, importData } from '../store.js';
import { toast, sheet, busy } from '../ui.js';
import { fmtSec, esc, plural } from '../util.js';
import { rerender } from '../app.js';
import { sync, syncNow, flushPending, signOutAndClear } from '../sync.js';

function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  return new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function accountHtml() {
  const s = sync;
  if (s.status === 'off') return '';
  let body;
  if (s.status === 'checking') body = '<p class="small muted">Checking sign-in…</p>';
  else if (s.status === 'signedout') {
    body = `<p class="small muted">Sign in to back up your workouts and use them on other devices.</p>
      <a class="btn primary wide" href="api/login">Sign in</a>`;
  } else {
    const line = s.status === 'syncing' ? 'Syncing…'
      : ['mismatch', 'error', 'denied'].includes(s.status) ? `<span style="color:var(--warn)">${esc(s.error || 'Sync failed')}</span>`
        : s.pending ? `${plural(s.pending, 'change')} waiting to sync`
          : s.lastSync ? `Synced ${ago(s.lastSync)}` : 'Not synced yet';
    body = `<div class="sync-line"><div><div><b>${esc(s.email || '')}</b></div><div class="small muted">${line}</div></div>
        <button class="btn sm" data-act="sync" ${s.status === 'syncing' ? 'disabled' : ''}>Sync now</button></div>
      <button class="link" data-act="signout">Sign out</button>`;
  }
  return `<h2 class="section-title">Account</h2><div class="card">${body}</div>`;
}

const AI_MODELS = [
  ['claude-opus-5-5', 'Opus 5.5 · best plans · ~5–10¢'],
  ['claude-sonnet-5-5', 'Sonnet 5.5 · about half the cost'],
  ['claude-haiku-5-5', 'Haiku 5.5 · fraction of a cent'],
];
const AI_EFFORTS = [['low', 'Low · fastest, cheapest'], ['medium', 'Medium'], ['high', 'High · most careful']];

function aiHtml(st) {
  if (sync.status === 'off') return '';
  const opts = (list, cur) => list.map(([v, label]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${label}</option>`).join('');
  return `<h2 class="section-title">Workout generation</h2>
    <div class="card form">
      <label>Claude model
        <select data-key="aiModel" data-type="text">${opts(AI_MODELS, st.aiModel)}</select>
      </label>
      <label>Thinking
        <select data-key="aiEffort" data-type="text">${opts(AI_EFFORTS, st.aiEffort)}</select>
        <small>How much Claude reasons before answering. Most of the cost is this thinking. Each generated plan shows what it cost.</small>
      </label>
    </div>`;
}

const RESTS = [30, 45, 60, 75, 90, 105, 120, 150, 180, 240, 300];

export function render(root) {
  const st = state.settings;
  const toggle = (key, label, hint) => `
    <label class="toggle-row"><span>${label}${hint ? `<small>${hint}</small>` : ''}</span>
      <input type="checkbox" data-key="${key}" ${st[key] ? 'checked' : ''}></label>`;
  root.innerHTML = `
  <div class="page">
    <h1 class="page-title">Settings</h1>
    <div class="card form">
      <label>Default rest between sets
        <select data-key="rest">${RESTS.map((v) => `<option value="${v}" ${v === st.rest ? 'selected' : ''}>${fmtSec(v)}</option>`).join('')}</select>
        <small>Used for new workouts. Each workout and exercise can override it.</small>
      </label>
      ${toggle('sound', 'Sound when rest ends', 'Your phone\'s silent switch may mute it')}
      ${toggle('vibrate', 'Vibrate when rest ends', 'Android only. iOS doesn\'t allow web apps to vibrate')}
      ${toggle('wakeLock', 'Keep screen on during workouts')}
    </div>

    ${aiHtml(st)}

    ${accountHtml()}

    <h2 class="section-title">Your data</h2>
    <div class="card">
      <p class="small muted">${sync.email ? 'Stored on this device and synced to your account. A backup file is still a good idea now and then.' : 'Everything is stored only on this device. Export a backup now and then, especially before switching phones or clearing browser data.'}</p>
      <p class="small"><b>${state.sessions.length}</b> workouts · <b>${state.templates.length}</b> templates · <b>${state.customExercises.filter((e) => !e.deleted).length}</b> custom exercises</p>
      <div class="btn-row">
        <button class="btn" data-act="export">Export backup</button>
        <label class="btn">Import backup<input type="file" accept="application/json,.json" data-act-file="import" hidden></label>
      </div>
    </div>
    <p class="small muted center">Workout Tracker · weights in lb<span data-version></span></p>
  </div>`;

  root.onchange = async (e) => {
    const t = e.target;
    if (t.dataset.key) {
      st[t.dataset.key] = t.type === 'checkbox' ? t.checked : t.dataset.type === 'text' ? t.value : +t.value;
      await save('settings');
      toast('Saved');
    } else if (t.dataset.actFile === 'import' && t.files[0]) {
      const text = await t.files[0].text();
      if (!confirm(`Importing replaces all workouts, templates and custom exercises on this device${sync.email ? ' and in your account' : ''}. Continue?`)) { t.value = ''; return; }
      try {
        await importData(text);
        toast('Backup restored');
        rerender();
      } catch (err) {
        alert(`Couldn't import: ${err.message}`);
      }
    }
  };
  root.onclick = async (e) => {
    const t = e.target.closest('[data-act]');
    if (t?.dataset.act === 'sync') syncNow();
    if (t?.dataset.act === 'signout') confirmSignOut();
    if (t?.dataset.act === 'export') exportBackup();
  };
  root.oninput = null;

  // Offline cache name carries the app version (see sw.js).
  window.caches?.keys().then((keys) => {
    const v = keys.map((k) => k.match(/^workout-tracker-(v\d+)$/)?.[1]).filter(Boolean).pop();
    const el = root.querySelector('[data-version]');
    if (v && el) el.textContent = ` · ${v}`;
  }).catch(() => {});

  const onStatus = () => rerender();
  window.addEventListener('syncstatus', onStatus);
  return () => window.removeEventListener('syncstatus', onStatus);
}

// Sign out right away when everything is safely on the server; ask only when
// signing out would lose something (unsynced changes or a workout in progress).
async function confirmSignOut() {
  const hide = busy('Signing out…'); // stays up until the page navigates away
  const pending = await flushPending();
  if (!pending && !state.active) { await signOutAndClear(); return; }
  hide();

  const warnings = [
    pending ? `<b>${plural(pending, 'change')} ${pending === 1 ? 'hasn\'t' : 'haven\'t'} synced yet</b>, probably because you're offline. Signing out now loses ${pending === 1 ? 'it' : 'them'}.` : '',
    state.active ? '<b>You have a workout in progress.</b> Signing out discards it. Finish it first to keep it.' : '',
  ].filter(Boolean);
  const s = sheet(`
    <div class="sheet-head"><h3>Sign out anyway?</h3><button class="icon-btn" data-act="close" aria-label="Close">✕</button></div>
    ${warnings.map((w) => `<p class="small" style="color:var(--warn)">${w}</p>`).join('')}
    <div class="btn-col">
      ${pending ? '<button class="btn primary" data-act="retry">Try syncing again</button>' : ''}
      <button class="btn danger" data-act="out">Sign out anyway</button>
      <button class="btn ghost" data-act="close">Cancel</button>
    </div>`, {
    onClick: async (act, btn) => {
      if (act === 'retry') {
        btn.disabled = true;
        btn.textContent = 'Syncing…';
        s.close();
        confirmSignOut(); // signs out directly if the sync now succeeds
      } else if (act === 'out') {
        s.close();
        busy('Signing out…');
        await signOutAndClear();
      }
    },
  });
}

// Share or download a JSON backup. Resolves false if the share sheet was cancelled.
async function exportBackup() {
  const blob = new Blob([exportData()], { type: 'application/json' });
  const name = `workout-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return true; } catch (err) { if (err.name === 'AbortError') return false; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return true;
}
