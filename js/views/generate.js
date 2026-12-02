// Generate a workout from a plain-English request (Claude, via the server).
import { state, save, allExercises, getExercise } from '../store.js';
import { startFromTemplate } from '../logic.js';
import { sync } from '../sync.js';
import { toast, sheet, openPicker } from '../ui.js';
import { esc, uid, fmtSec, plural } from '../util.js';
import { okToReplaceActive, begin } from './home.js';
import { rerender } from '../app.js';

const EXAMPLES = [
  'Chest and triceps, dumbbell only, 45 minutes or less, plus 20 minutes of cardio',
  'Full body, bodyweight only, 30 minutes',
  'Heavy legs day, about an hour, no cardio',
  'Back and biceps with supersets, 40 minutes',
];

// Kept while the app is open so a result survives switching tabs.
const gen = {
  request: '', loading: false, revising: false, plan: null, error: null, remaining: null, stats: null,
  locked: new Set(), // exercise ids to keep when revising
  change: '', // optional change request for a revision
  fresh: new Set(), // exercise ids that came in with the last revision
};

const LOCK_ICON = (on) => `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="${on ? 'M8 11V8a4 4 0 0 1 8 0v3' : 'M8 11V8a4 4 0 0 1 7.5-2'}"/></svg>`;

function payload() {
  const logged = new Map();
  for (const s of state.sessions) for (const b of s.blocks) for (const e of b.entries) logged.set(e.exerciseId, (logged.get(e.exerciseId) || 0) + 1);
  const weekAgo = Date.now() - 7 * 864e5;
  const recent = state.sessions.filter((s) => s.startedAt >= weekAgo).map((s) => ({
    date: new Date(s.startedAt).toDateString(),
    muscles: [...new Set(s.blocks.flatMap((b) => b.entries.map((e) => getExercise(e.exerciseId).muscle)))].join(', '),
  }));
  return {
    request: gen.request.trim(),
    model: state.settings.aiModel,
    effort: state.settings.aiEffort,
    defaultRest: state.settings.rest,
    recent,
    exercises: allExercises().map((e) => ({ id: e.id, name: e.name, muscle: e.muscle, equipment: e.equipment, unit: e.unit, logged: logged.get(e.id) || 0 })),
  };
}

const planIds = (p) => new Set(p.blocks.flatMap((b) => b.entries.map((e) => e.exerciseId)));

// revise = false: a brand-new plan. revise = true: keep locked exercises, change the rest.
async function run(revise = false) {
  if (!gen.request.trim() || gen.loading || gen.revising) return;
  const previous = revise ? gen.plan : null;
  const reqBody = { ...payload(), ...(revise ? { previous, locked: [...gen.locked], change: gen.change.trim() } : {}) };
  if (revise) gen.revising = true;
  else { gen.loading = true; gen.plan = null; gen.locked = new Set(); gen.fresh = new Set(); }
  gen.error = null;
  rerender();
  try {
    const res = await fetch('api/generate', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reqBody),
    });
    if (res.type === 'opaqueredirect' || res.status === 401) throw new Error('Your sign-in expired. Open Settings and sign in again.');
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Server error ${res.status}`);
    gen.plan = body.plan;
    const ids = planIds(body.plan);
    gen.locked = new Set([...gen.locked].filter((id) => ids.has(id)));
    gen.fresh = previous ? new Set([...ids].filter((id) => !planIds(previous).has(id))) : new Set();
    if (previous) gen.change = '';
    gen.remaining = body.remaining;
    gen.stats = body.stats || null;
  } catch (err) {
    gen.error = err instanceof TypeError ? 'Couldn\'t reach the server. Check your connection.' : err.message;
  } finally {
    gen.loading = false;
    gen.revising = false;
    if (location.hash === '#/generate') rerender();
  }
}

const fmtCost = (usd) => (usd < 0.01 ? `${(usd * 100).toFixed(2)}¢` : `${(usd * 100).toFixed(1)}¢`);

function toTemplate(plan) {
  return {
    id: uid(),
    name: plan.name,
    rest: plan.rest,
    createdAt: Date.now(),
    blocks: plan.blocks.map((b) => ({
      rest: b.rest ?? null,
      entries: b.entries.map((e) => ({ exerciseId: e.exerciseId, style: e.style, sets: e.sets, reps: e.reps, weight: '' })),
    })),
  };
}

function startPlan(plan) {
  if (!okToReplaceActive()) return;
  const t = toTemplate(plan);
  t.blocks.forEach((b) => b.entries.forEach((e) => { delete e.weight; })); // let history fill weights
  const s = startFromTemplate(t, { linkTemplate: false });
  // Keep the planned number of sets; weights and reps still come from history.
  s.blocks.forEach((b, bi) => b.entries.forEach((entry, ei) => {
    const want = plan.blocks[bi].entries[ei].sets;
    const main = entry.sets.filter((x) => !x.drop);
    if (!main.length || main.length === want || entry.style === 'drop') return;
    if (main.length > want) entry.sets = main.slice(0, want);
    else while (entry.sets.length < want) entry.sets.push({ ...main[main.length - 1], done: false, bumped: false });
  }));
  s.cardio = plan.cardio || '';
  begin(s);
}

// Same estimate as the server: 5 min warm-up, rounds x (45 s per exercise + rest), plus cardio minutes.
function estimateMinutes(p) {
  let sec = 5 * 60;
  for (const b of p.blocks) sec += Math.max(...b.entries.map((e) => e.sets)) * (45 * b.entries.length + (b.rest ?? p.rest));
  const cardio = [...String(p.cardio || '').matchAll(/(\d+)\s*(?:-|to)?\s*(?:\d+\s*)?min/gi)].reduce((t, m) => t + Number(m[1]), 0);
  return Math.round(sec / 60 + Math.min(cardio, 180));
}

// Manual edits to the plan: no Claude call.
function edited() {
  const p = gen.plan;
  p.blocks = p.blocks.filter((b) => b.entries.length);
  const ids = planIds(p);
  gen.locked = new Set([...gen.locked].filter((id) => ids.has(id)));
  p.estimatedMinutes = estimateMinutes(p);
  rerender();
}

function editEntry(bi, ei) {
  const entry = gen.plan.blocks[bi].entries[ei];
  const ex = getExercise(entry.exerciseId);
  const unit = ex.unit === 'sec' ? 'Seconds' : 'Reps';
  const stepper = (key, label, min, max, step) => `
    <div class="stepper-row"><span>${label}</span>
      <div class="stepper">
        <button class="icon-btn" data-act="dec" data-k="${key}" data-step="${step}" aria-label="Fewer ${label.toLowerCase()}">−</button>
        <input type="number" inputmode="numeric" data-k="${key}" min="${min}" max="${max}" value="${entry[key]}" aria-label="${label}">
        <button class="icon-btn" data-act="inc" data-k="${key}" data-step="${step}" aria-label="More ${label.toLowerCase()}">+</button>
      </div></div>`;
  const s = sheet(`
    <div class="sheet-head"><h3>${esc(ex.name)}</h3><button class="icon-btn" data-act="close" aria-label="Close">✕</button></div>
    ${stepper('sets', 'Sets', 1, 10, 1)}
    ${stepper('reps', unit, 1, 300, ex.unit === 'sec' ? 5 : 1)}
    <div class="btn-col">
      <button class="btn primary" data-act="done">Done</button>
      <button class="btn" data-act="swap">Swap for another exercise</button>
      <button class="btn danger" data-act="remove">Remove from plan</button>
    </div>`, {
    onClick: (act, t) => {
      const input = (k) => s.el.querySelector(`input[data-k="${k}"]`);
      if (act === 'inc' || act === 'dec') {
        const el = input(t.dataset.k);
        const next = Number(el.value || 0) + (act === 'inc' ? 1 : -1) * Number(t.dataset.step);
        el.value = Math.min(Number(el.max), Math.max(Number(el.min), next));
      } else if (act === 'done') {
        for (const k of ['sets', 'reps']) {
          const el = input(k);
          const v = Math.round(Number(el.value));
          if (v >= Number(el.min) && v <= Number(el.max)) entry[k] = v;
        }
        s.close();
        edited();
      } else if (act === 'remove') {
        gen.plan.blocks[bi].entries.splice(ei, 1);
        s.close();
        edited();
      } else if (act === 'swap') {
        s.close();
        openPicker({
          multi: false,
          title: `Swap ${ex.name}`,
          onDone: ([id]) => {
            if (!id) return;
            entry.exerciseId = id;
            gen.fresh.delete(id);
            edited();
          },
        });
      }
    },
  });
}

function addExercises() {
  openPicker({
    onDone: (ids, asSuperset) => {
      if (!ids.length) return;
      const entry = (id) => ({ exerciseId: id, style: 'straight', sets: 3, reps: getExercise(id).unit === 'sec' ? 30 : 10 });
      if (asSuperset && ids.length > 1) gen.plan.blocks.push({ rest: null, entries: ids.map(entry) });
      else ids.forEach((id) => gen.plan.blocks.push({ rest: null, entries: [entry(id)] }));
      edited();
    },
  });
}

function planHtml(p) {
  return `
    <div class="card">
      <div class="eyebrow">Generated · about ${p.estimatedMinutes} min</div>
      <div class="resume-name">${esc(p.name)}</div>
      ${p.notes ? `<p class="small muted">${esc(p.notes)}</p>` : ''}
      <p class="small muted">Default rest ${fmtSec(p.rest)}</p>
    </div>
    ${p.blocks.map((b, bi) => `
      <div class="card gen-block${b.entries.length > 1 ? ' superset' : ''}">
        ${b.entries.length > 1 ? '<div class="ss-label">Superset</div>' : ''}
        ${b.entries.map((e, ei) => {
    const ex = getExercise(e.exerciseId);
    const on = gen.locked.has(e.exerciseId);
    return `<div class="gen-row${on ? ' locked' : ''}">
            <button class="lock-btn${on ? ' on' : ''}" data-act="lock" data-id="${esc(e.exerciseId)}" aria-pressed="${on}" aria-label="${on ? 'Unlock' : 'Lock'} ${esc(ex.name)}">${LOCK_ICON(on)}</button>
            <button class="gen-edit" data-act="edit" data-b="${bi}" data-e="${ei}" aria-label="Edit ${esc(ex.name)}">
              <span class="grow"><b>${esc(ex.name)}</b>${gen.fresh.has(e.exerciseId) ? '<i class="badge new">New</i>' : ''}<span class="muted small"> · ${esc(ex.equipment)}</span></span>
              <span class="sets-pill">${e.sets} × ${e.reps}${ex.unit === 'sec' ? 's' : ''}${e.style !== 'straight' ? ` · ${e.style}` : ''}</span>
            </button></div>`;
  }).join('')}
        ${b.rest ? `<div class="muted small">Rest ${fmtSec(b.rest)}</div>` : ''}
      </div>`).join('')}
    <button class="btn ghost wide" data-act="add" ${gen.revising ? 'disabled' : ''}>+ Add exercise</button>
    <p class="small muted center">Tap an exercise to change sets and reps, swap it, or remove it.</p>
    ${p.cardio ? `<div class="card"><div class="eyebrow">Cardio</div><div>${esc(p.cardio)}</div></div>` : ''}
    <div class="card form">
      <label>Change this plan
        <textarea rows="2" data-f="change" maxlength="500" placeholder="Optional, e.g. make it 30 minutes, or swap the flyes for cables">${esc(gen.change)}</textarea>
      </label>
      <small>${gen.locked.size ? `${plural(gen.locked.size, 'locked exercise')} will stay.` : 'Tap the lock on any exercise you want to keep.'} ${gen.change.trim() ? 'Claude makes your change and keeps the rest close.' : 'The unlocked ones get swapped for alternatives.'}</small>
      <button class="btn wide" data-act="revise" ${gen.revising ? 'disabled' : ''}>${gen.revising ? 'Updating plan…' : gen.change.trim() ? 'Update plan' : 'Swap unlocked exercises'}</button>
    </div>
    <button class="btn primary big wide" data-act="start" ${gen.revising ? 'disabled' : ''}>Start this workout</button>
    <div class="btn-row">
      <button class="btn" data-act="template" ${gen.revising ? 'disabled' : ''}>Save as template</button>
      <button class="btn" data-act="again" ${gen.revising ? 'disabled' : ''}>Start over</button>
    </div>
    ${gen.stats ? `<p class="small muted center">${esc(gen.stats.model)} · ${esc(gen.stats.effort)} thinking · ${fmtCost(gen.stats.costUsd)} · ${gen.stats.seconds}s</p>` : ''}
    ${gen.remaining != null ? `<p class="small muted center">${plural(gen.remaining, 'generation')} left today</p>` : ''}`;
}

export function render(root) {
  const unavailable = sync.status === 'off'
    ? 'Generating workouts needs the online version of the app (hosted on Cloudflare). This copy has no server.'
    : sync.status === 'signedout' ? 'Sign in first: open Settings and tap Sign in.'
      : sync.status === 'denied' ? esc(sync.error) : null;

  root.innerHTML = `
  <div class="page">
    <a class="back" href="#/">‹ Workout</a>
    <h1 class="page-title">Generate a workout</h1>
    ${unavailable ? `<div class="card empty">${unavailable}</div>` : `
    <div class="card form">
      <label>What do you want to do today?
        <textarea rows="3" data-f="request" maxlength="1000" placeholder="e.g. Chest and triceps, dumbbell only, 45 minutes, plus 20 minutes of cardio">${esc(gen.request)}</textarea>
      </label>
      <div class="chips">${EXAMPLES.map((x, i) => `<button class="chip" data-act="example" data-i="${i}">${esc(x)}</button>`).join('')}</div>
      <button class="btn primary wide" data-act="go" ${gen.loading ? 'disabled' : ''}>${gen.loading ? 'Planning your workout…' : 'Generate'}</button>
      <small>Uses your exercise library and recent workouts. Weights come from your history, with plateau bumps applied.</small>
    </div>
    ${gen.error ? `<div class="card sugg stall">${esc(gen.error)}</div>` : ''}
    ${gen.loading ? '<div class="card empty">This usually takes 10–30 seconds.</div>' : ''}
    ${gen.plan ? planHtml(gen.plan) : ''}`}
  </div>`;

  root.oninput = (e) => {
    if (e.target.dataset.f === 'request') gen.request = e.target.value;
    if (e.target.dataset.f === 'change') {
      const had = !!gen.change.trim();
      gen.change = e.target.value;
      if (had !== !!gen.change.trim()) { // update button label without losing focus
        const btn = root.querySelector('[data-act="revise"]');
        if (btn && !gen.revising) btn.textContent = gen.change.trim() ? 'Update plan' : 'Swap unlocked exercises';
      }
    }
  };
  root.onclick = async (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    switch (t.dataset.act) {
      case 'example':
        gen.request = EXAMPLES[+t.dataset.i];
        rerender();
        break;
      case 'go': case 'again': run(); break;
      case 'revise': run(true); break;
      case 'edit': if (!gen.revising) editEntry(+t.dataset.b, +t.dataset.e); break;
      case 'add': addExercises(); break;
      case 'lock': {
        const id = t.dataset.id;
        if (gen.locked.has(id)) gen.locked.delete(id); else gen.locked.add(id);
        rerender();
        break;
      }
      case 'start': startPlan(gen.plan); break;
      case 'template': {
        const name = prompt('Template name', gen.plan.name);
        if (!name?.trim()) return;
        state.templates.push({ ...toTemplate(gen.plan), name: name.trim() });
        await save('templates');
        toast('Template saved');
        break;
      }
      default:
    }
  };

  // Account status may still be loading when this screen opens.
  const onStatus = () => { if (location.hash === '#/generate') rerender(); };
  if (sync.status === 'checking') window.addEventListener('syncstatus', onStatus, { once: true });
  return () => window.removeEventListener('syncstatus', onStatus);
}
