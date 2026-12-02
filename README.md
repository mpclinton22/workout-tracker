# Workout Tracker

A personal workout log you install on your phone's home screen (a PWA). It works offline, with data stored on the device. When it's hosted on Cloudflare, you can also sign in to sync workouts across devices and generate workouts with Claude.

## Features

- **Exercise library**: 130+ built-in exercises, grouped by muscle, with filters by equipment (filters are remembered). You can add custom exercises.
- **Logging**: weight and reps per set, with straight, pyramid, and drop-set styles. Supersets ("do one set of each, then rest"): select several exercises and tap *Add as superset*, or tap *Superset with next*.
- **Rest timer**: pops up when you check off a set. Each workout has a default rest, and each exercise or superset can override it. Supports ±15s, skip, and minimize. It stays accurate if the phone sleeps. Drop sets and mid-superset sets don't start a timer.
- **Templates**: save any finished workout as a template. Starting one pre-fills each exercise with your last weights and reps. If you change the exercises, the app offers to update the template when you finish.
- **Plateau suggestions**: if you've used the same top weight for 3 sessions in a row and hit your rep goal every time, the next workout bumps the weight automatically (+5 lb upper body, +10 lb lower body, or +2 reps for bodyweight moves), marked with ↑. You can tap *Undo*. If you're stuck at a weight without gaining reps, it suggests similar exercises to swap in.
- **Cardio**: a free-form notes field on every workout. You can log a cardio-only session too.
- **History**: a calendar of active days (lifting, cardio, or both) plus a list view. There's per-exercise history with a top-weight chart, best set, and estimated 1RM.
- **Generate a workout** (Cloudflare version): describe what you want ("chest and triceps, dumbbell only, 45 minutes, plus 20 minutes of cardio") and Claude plans it from your exercise library. Weights come from your history, with plateau bumps applied. You can start it or save it as a template. Each person gets 10 a day by default.
- **Shared templates** (Cloudflare version): tap ⋯ on a template and choose *Share with others*. Anyone signed in can add it from *Shared templates*. Only exercises, sets and reps are shared. When you add one, the app estimates your starting weights from your own lifts on similar exercises (same movement, adjusted for equipment), and uses your history for exercises you've already done.
- **Sync** (Cloudflare version): sign in with your email and your workouts, templates, custom exercises and settings sync between devices. Logging still works offline and syncs when you're back online. The workout in progress stays on the device.
- **Backup**: export or import JSON from Settings.

## Install on your phone

1. Open https://workout-tracker.always-growing.workers.dev in Safari (iPhone) or Chrome (Android). Sign in with your email and the one-time code it sends.
2. iPhone: tap Share, then *Add to Home Screen*. Android: tap ⋮, then *Install app*.
3. Launch it from the home screen icon. It runs full-screen and works offline.

Data is stored in the browser's IndexedDB for that installed app. **Export a backup now and then.** Deleting the app or clearing site data erases it.

## Hosting on Cloudflare (sync + AI generation)

One Cloudflare Worker serves the app and three API routes: `/api/me`, `/api/sync` (D1 database), `/api/shared` (shared templates) and `/api/generate` (Claude). Cloudflare Access handles sign-in: only the emails you allow can open the app, and they sign in with a one-time code. Everything fits Cloudflare's free plan. Claude usage bills to your Anthropic account.

One-time setup:

1. `npm install`, then `npx wrangler login`.
2. `npx wrangler d1 create workout-tracker`. Copy the `database_id` it prints into `wrangler.jsonc`.
3. `npm run db:migrate`.
4. `npm run deploy`. Note the `*.workers.dev` URL.
5. Set up sign-in with Cloudflare Access:
   - In the dashboard, set up Zero Trust (Free plan) and pick a team name.
   - Under **Zero Trust → Settings → Authentication**, add the **One-time PIN** login method.
   - Under **Access → Policies**, create an Allow policy with an **Emails** rule listing each user's address.
   - On the Worker's **Access** tab, protect **All traffic** with that policy.
   - In the Access application, enable **One-time PIN** as its login method and turn off **Cloudflare**.
   - Copy the **Application Audience (AUD) tag** and the team domain (`<team>.cloudflareaccess.com`) into `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` in `wrangler.jsonc`.
6. `npx wrangler secret put ALLOWED_EMAILS` and enter the same emails, comma-separated. The Worker checks this list too, so a loosened Access policy still can't let anyone else in. Then `npx wrangler secret put ANTHROPIC_API_KEY` and paste a key from a Claude Console workspace that has a spending limit.
7. `npm run deploy` again.

The Worker rejects every API request without a valid Access token, so a misconfigured Access policy fails closed.

## Development

The app itself has no build step: plain HTML, CSS, and ES modules. `python3 -m http.server 8000` serves it without sync or AI generation.

To run the full version locally:

```bash
cp .dev.vars.example .dev.vars   # set DEV_USER (stands in for sign-in on localhost) and ANTHROPIC_API_KEY
npm install
npm run db:migrate:local
npm run dev
```

Then open http://localhost:8787.

When you ship changes, bump `VERSION` in `sw.js` so installed copies pick up the new files.

```
index.html            app shell + tab bar
css/app.css           styles (dark/light)
js/app.js             router
js/store.js           IndexedDB persistence, export/import
js/sync.js            sync with the server (newest edit wins)
js/exercises.js       built-in exercise library
js/logic.js           history, plateau detection, prefill, templates
js/timer.js           rest timer overlay
js/ui.js              sheets, toasts, exercise picker, custom exercise form
js/views/*.js         screens (generate.js = AI generator, shared.js = shared templates)
sw.js                 offline cache
worker/index.js       Cloudflare Worker: auth check, sync, Claude generation
migrations/           D1 database schema
wrangler.jsonc        Cloudflare config
```
