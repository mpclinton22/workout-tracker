// Sync with the server when the app is hosted on Cloudflare and you're signed in.
// Each record (workout, template, custom exercise, settings) is tracked by a hash
// of its contents. Changed records are pushed with the time they changed; the
// newest edit wins on both sides. The workout in progress stays on this device.
import { state, save, onSave, getKV, putKV, sortSessions, DEFAULT_SETTINGS } from './store.js';

const COLLECTIONS = { sessions: 'session', templates: 'template', customExercises: 'exercise', settings: 'settings' };
const KEY_OF = Object.fromEntries(Object.entries(COLLECTIONS).map(([k, v]) => [v, k]));
const CHUNK = 50;

// status: 'checking' | 'off' (no server) | 'signedout' | 'denied' | 'mismatch' | 'idle' | 'syncing' | 'error'
export const sync = { status: 'checking', email: null, lastSync: null, error: null, pending: 0 };

let meta = { user: null, seq: 0, lastSync: null, records: {} };
let onChange = () => {};
let timer = null;
let running = null;

function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193);
  return `${(h >>> 0).toString(36)}.${str.length}`;
}

function records(key) {
  if (key === 'settings') return [{ ...state.settings, id: 'main' }];
  return state[key];
}

// Compare current data against what was last recorded; stamp anything new.
// `initial`: data that existed before tracking started gets an old timestamp,
// so a copy already on the server wins over it.
function track(keys, initial = false) {
  const now = Date.now();
  let changed = false;
  for (const key of keys) {
    const kind = COLLECTIONS[key];
    if (!kind) continue;
    const ids = new Set();
    for (const rec of records(key)) {
      const k = `${kind}:${rec.id}`;
      ids.add(k);
      const h = hash(JSON.stringify(rec));
      const m = meta.records[k];
      if (!m || m.h !== h || m.d) { meta.records[k] = { h, t: initial && !m ? 1 : now, s: 0 }; changed = true; }
    }
    for (const [k, m] of Object.entries(meta.records)) {
      if (k.startsWith(`${kind}:`) && !ids.has(k) && !m.d) { meta.records[k] = { h: '', t: now, s: 0, d: 1 }; changed = true; }
    }
  }
  sync.pending = Object.values(meta.records).filter((m) => !m.s).length;
  return changed;
}

const persistMeta = () => putKV('syncMeta', meta);

export function onSyncChange(fn) { onChange = fn; }

export async function initSync() {
  meta = (await getKV('syncMeta')) || meta;
  sync.lastSync = meta.lastSync;
  if (track(Object.keys(COLLECTIONS), true)) await persistMeta();
  onSave((keys) => {
    if (keys.some((k) => COLLECTIONS[k]) && track(keys)) {
      persistMeta();
      schedule(3000);
    }
  });
  window.addEventListener('online', () => syncNow());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(500); });
  await syncNow();
}

// Signed out while online: go to the sign-in page instead of showing the app.
// Guarded so a misconfiguration can't cause a redirect loop.
function goToSignIn() {
  if (!navigator.onLine) return;
  try {
    const last = +sessionStorage.getItem('wt-signin-redirect') || 0;
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem('wt-signin-redirect', String(Date.now()));
  } catch { return; }
  location.href = 'api/login';
}

async function checkAccount() {
  if (location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname)) { setStatus('off'); return; }
  try {
    const res = await fetch('api/me', { redirect: 'manual', cache: 'no-store' });
    if (res.type === 'opaqueredirect' || res.status === 401) { setStatus('signedout'); goToSignIn(); return; }
    const isJson = (res.headers.get('content-type') || '').includes('json');
    if (!isJson) { setStatus('off'); return; }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      sync.email = null;
      setStatus(res.status === 403 ? 'denied' : 'error', body.error || `Server error ${res.status}`);
      return;
    }
    const { email } = await res.json();
    sync.email = email;
    if (meta.user && meta.user !== email) await switchUser(email);
    else if (!meta.user) { meta.user = email; await persistMeta(); }
    setStatus('idle');
  } catch (err) {
    if (err.message === 'user mismatch') return;
    // Offline: keep whatever we knew.
    sync.email = meta.user;
    setStatus(meta.user ? 'error' : 'checking', meta.user ? 'Offline' : null);
  }
}

// Another person signed in on this device: their data replaces the local copy.
async function switchUser(email) {
  const unsynced = Object.values(meta.records).some((m) => !m.s);
  const msg = `This device has workouts from ${meta.user}${unsynced ? ', including changes that haven\'t synced yet' : ''}. Replace them with ${email}'s data?`;
  if (!confirm(msg)) {
    sync.email = null;
    setStatus('mismatch', `Signed in as ${email}, but this device holds ${meta.user}'s data. Sync is paused.`);
    throw new Error('user mismatch');
  }
  state.sessions = []; state.templates = []; state.customExercises = []; state.settings = { ...DEFAULT_SETTINGS };
  meta = { user: email, seq: 0, lastSync: null, records: {} };
  await save('sessions', 'templates', 'customExercises', 'settings');
  meta.records = {};
  sync.pending = 0;
  await persistMeta();
  onChange();
}

function setStatus(status, error = null) {
  sync.status = status;
  sync.error = error;
  window.dispatchEvent(new CustomEvent('syncstatus'));
}

function schedule(ms) {
  if (!['idle', 'error'].includes(sync.status) || !sync.email) return;
  clearTimeout(timer);
  timer = setTimeout(syncNow, ms);
}

export function syncNow() {
  running ??= run().finally(() => {
    running = null;
    if (sync.status === 'idle' && Object.values(meta.records).some((m) => !m.s)) schedule(3000);
  });
  return running;
}

async function run() {
  if (!sync.email || !['idle', 'error'].includes(sync.status)) {
    await checkAccount();
    if (sync.status !== 'idle') return;
  }
  setStatus('syncing');
  try {
    let more = true;
    const touched = new Set();
    while (more) {
      const pending = Object.entries(meta.records).filter(([, m]) => !m.s).slice(0, CHUNK);
      const changes = pending.map(([k, m]) => {
        const [kind, ...rest] = k.split(':');
        const id = rest.join(':');
        const rec = m.d ? null : records(KEY_OF[kind]).find((r) => r.id === id);
        return { kind, id, updatedAt: m.t, deleted: !!m.d || !rec, data: rec ? JSON.stringify(rec) : null, sentT: m.t, key: k };
      });
      const res = await fetch('api/sync', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ since: meta.seq, changes: changes.map(({ sentT, key, ...c }) => c) }),
      });
      if (res.type === 'opaqueredirect' || res.status === 401) { sync.email = null; setStatus('signedout'); return; }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Server error ${res.status}`);

      for (const c of changes) {
        const m = meta.records[c.key];
        if (m && m.t === c.sentT) m.s = 1; // unchanged while in flight
      }
      for (const key of apply(body.changes || [])) touched.add(key);
      meta.seq = body.seq;
      more = body.more || (changes.length > 0 && Object.values(meta.records).some((m) => !m.s));
    }
    meta.lastSync = Date.now();
    sync.lastSync = meta.lastSync;
    sync.pending = Object.values(meta.records).filter((m) => !m.s).length;
    await persistMeta();
    if (touched.size) {
      if (touched.has('sessions')) sortSessions();
      await save(...touched);
      onChange();
    }
    setStatus('idle');
  } catch (err) {
    await persistMeta();
    setStatus('error', navigator.onLine ? err.message : 'Offline');
  }
}

// Apply server records unless this device has a newer unsynced edit.
function apply(changes) {
  const touched = new Set();
  for (const c of changes) {
    const key = KEY_OF[c.kind];
    if (!key) continue;
    const k = `${c.kind}:${c.id}`;
    const m = meta.records[k];
    if (m && !m.s && m.t > c.updatedAt) continue;
    let rec = null;
    if (!c.deleted) { try { rec = JSON.parse(c.data); } catch { continue; } }

    if (key === 'settings') {
      if (rec) { const { id, ...rest } = rec; state.settings = { ...DEFAULT_SETTINGS, ...rest }; }
    } else {
      const list = state[key];
      const i = list.findIndex((r) => r.id === c.id);
      if (rec) { if (i >= 0) list[i] = rec; else list.push(rec); } else if (i >= 0) list.splice(i, 1);
    }
    meta.records[k] = rec ? { h: hash(JSON.stringify(rec)), t: c.updatedAt, s: 1 } : { h: '', t: c.updatedAt, s: 1, d: 1 };
    touched.add(key);
  }
  return touched;
}

// Count of local changes not yet on the server (after trying to sync them).
export async function flushPending() {
  if (sync.email) await syncNow();
  return Object.values(meta.records).filter((m) => !m.s).length;
}

// Remove this account's data from the device, then end the Cloudflare session.
export async function signOutAndClear() {
  clearTimeout(timer);
  state.sessions = []; state.templates = []; state.customExercises = [];
  state.settings = { ...DEFAULT_SETTINGS }; state.active = null;
  meta = { user: null, seq: 0, lastSync: null, records: {} };
  await save('sessions', 'templates', 'customExercises', 'settings', 'active');
  meta = { user: null, seq: 0, lastSync: null, records: {} }; // drop what the save just tracked
  await persistMeta();
  try { localStorage.removeItem('wt-rest-timer'); } catch { /* ignore */ }
  // Ends the Cloudflare Access session, then comes back to the app, which asks you to sign in.
  location.href = `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${location.origin}/`)}`;
}
