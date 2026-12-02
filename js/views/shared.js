// Browse templates others have shared and add them to your own, with estimated weights.
import { state, save, getExercise } from '../store.js';
import { guessWeight, templateFromShared } from '../logic.js';
import { sync } from '../sync.js';
import { sheet, toast } from '../ui.js';
import { esc, plural, fmtW } from '../util.js';
import { rerender } from '../app.js';

const view = { loading: false, error: null, list: null, loadedAt: 0 };

async function load() {
  view.loading = true; view.error = null;
  try {
    const res = await fetch('api/shared', { redirect: 'manual', cache: 'no-store' });
    if (res.type === 'opaqueredirect' || res.status === 401) throw new Error('Your sign-in expired. Open Settings and sign in again.');
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Server error ${res.status}`);
    view.list = body.templates;
    view.loadedAt = Date.now();
  } catch (err) {
    view.error = err instanceof TypeError ? 'Couldn\'t reach the server. Check your connection.' : err.message;
  } finally {
    view.loading = false;
    if (location.hash === '#/shared') rerender();
  }
}

// Exercise lookup that also knows the sharer's custom exercises.
const exOf = (t, id) => t.customExercises.find((e) => e.id === id) || getExercise(id);

function cardHtml(t) {
  return `
    <div class="card tpl">
      <div class="tpl-main">
        <div class="tpl-name">${esc(t.name)}</div>
        <div class="muted small">${t.mine ? 'Shared by you' : `by ${esc(t.owner)}`} · ${plural(t.blocks.reduce((n, b) => n + b.entries.length, 0), 'exercise')}</div>
        <div class="tpl-ex small">${esc(t.blocks.map((b) => b.entries.map((e) => `${exOf(t, e.exerciseId).name} ${e.sets}×${e.reps}`).join(' + ')).join(' · '))}</div>
      </div>
      ${t.mine ? '' : `<div class="tpl-actions"><button class="btn primary sm" data-act="add" data-id="${esc(t.id)}">Add</button></div>`}
    </div>`;
}

function openAdd(t) {
  // Bring in the sharer's custom exercises first so guesses and names work.
  const missing = t.customExercises.filter((e) => !state.customExercises.some((c) => c.id === e.id));
  const restore = state.customExercises;
  state.customExercises = [...state.customExercises, ...missing];
  const rows = t.blocks.flatMap((b) => b.entries).map((e) => {
    const ex = getExercise(e.exerciseId);
    const g = guessWeight(e.exerciseId, e.reps);
    const w = typeof g.weight === 'number' && g.weight > 0 ? `${fmtW(g.weight)} lb` : '';
    return `<div class="import-row"><div><b>${esc(ex.name)}</b><div class="muted small">${e.sets} × ${e.reps}${ex.unit === 'sec' ? 's' : ''}</div></div>
      <div class="import-guess">${w ? `<b>${w}</b>` : ''}<div class="muted small">${esc(g.how)}</div></div></div>`;
  }).join('');
  state.customExercises = restore;

  const s = sheet(`
    <div class="sheet-head"><h3>Add “${esc(t.name)}”</h3><button class="icon-btn" data-act="close" aria-label="Close">✕</button></div>
    <p class="small muted">Starting weights are estimates from your own lifts. Adjust them on your first workout; after that the app uses your history.${missing.length ? ` Also adds ${plural(missing.length, 'custom exercise')} to your library.` : ''}</p>
    <div>${rows}</div>
    <div class="sheet-foot"><button class="btn primary wide" data-act="confirm">Add to my templates</button></div>`, {
    onClick: async (act) => {
      if (act !== 'confirm') return;
      state.customExercises.push(...missing.map((e) => ({ ...e })));
      const tpl = templateFromShared(t);
      state.templates.push(tpl);
      await save('customExercises', 'templates');
      s.close();
      toast(`Added “${tpl.name}” to your templates`);
      location.hash = '#/';
    },
  });
}

export function render(root) {
  // Refresh when stale (re-renders of this screen reuse the list).
  if (sync.email && !view.loading && !view.error && (!view.list || Date.now() - view.loadedAt > 60_000)) load();
  const others = (view.list || []).filter((t) => !t.mine);
  const mine = (view.list || []).filter((t) => t.mine);

  root.innerHTML = `
  <div class="page">
    <a class="back" href="#/">‹ Workout</a>
    <h1 class="page-title">Shared templates</h1>
    ${!sync.email ? '<div class="card empty">Sign in first: open Settings and tap Sign in.</div>' : `
    ${view.error ? `<div class="card sugg stall">${esc(view.error)}</div>` : ''}
    ${view.loading && !view.list ? '<div class="card empty">Loading…</div>' : ''}
    ${view.list ? `
      ${others.length ? others.map(cardHtml).join('') : '<div class="card empty">Nobody else has shared a template yet.</div>'}
      <h2 class="section-title">Shared by you</h2>
      ${mine.length ? mine.map(cardHtml).join('') : '<div class="card empty">To share one of your templates, tap ⋯ on it and choose <b>Share with others</b>. Only exercises, sets and reps are shared, never your weights.</div>'}
      <button class="btn wide" data-act="refresh">Refresh</button>` : ''}`}
  </div>`;

  root.onclick = (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    if (t.dataset.act === 'refresh') { view.error = null; load(); }
    if (t.dataset.act === 'add') openAdd(view.list.find((x) => x.id === t.dataset.id));
  };

  const onStatus = () => rerender();
  if (!sync.email) window.addEventListener('syncstatus', onStatus, { once: true });
  return () => window.removeEventListener('syncstatus', onStatus);
}
