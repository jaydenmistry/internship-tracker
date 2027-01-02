# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

The AGENTS.md block above is auto-written by `next dev` — leave it in place. Its instruction is real: this repo runs **Next.js 16.3.5**, which breaks with older Next.js. Before writing framework-touching code, consult `node_modules/next/dist/docs/` — especially `01-app/02-guides/upgrading/version-16.md`. Highlights:

- Request APIs are async: `params`, `searchParams`, `cookies()`, `headers()` return Promises — await them.
- Route components use generated typed props (`LayoutProps<"/">`, `PageProps<"...">`) — globals from `next-env.d.ts`, no import.
- `middleware.ts` is renamed `proxy.ts`. Turbopack is the default bundler.
- New caching APIs: `updateTag`, `refresh`, `cacheLife`/`cacheTag`.

## What this is

Self-hosted job tracking + ranking app for a single user (UGA CS student looking for SWE internships for Fall 2027 and later and for new-grad roles). It keeps two searches side by side, internships and full-time roles, and a switch picks which one is showing. Ingests listings from multiple sources on a schedule, dedups them, scores them 0–100 against the user's profile, tracks application status, sends alerts, and shows resume↔posting keyword matches. **Explicitly out of scope: auto-apply, form filling, storing credentials for job sites.**

> **This file describes what is built, not what is planned.** All seven phases
> are done. Anything not yet built is called out as such, here and in
> `docs/ARCHITECTURE.md`; if you find a claim here that the code does not
> support, the file is wrong — fix it rather than building to match it.
> **It is live:** the stack runs in Docker on hp-envy, which builds and deploys
> every push to `main` by itself. `docs/DEPLOYMENT.md` was written before the
> first deploy, so its list of what is unverified is out of date.

## Stack & commands

Next.js 16 App Router + TypeScript + React 19 + Tailwind v4 (CSS-based config in `app/globals.css`, no tailwind.config) · Prisma + Postgres · separate worker container (node-cron) · Deployed as services appended to a host Docker stack behind Traefik · Authelia forward-auth via a Traefik middleware (single user, config in env).

- `npm run dev` — dev server at localhost:3000
- `npm run build` / `npm start` — production build/serve
- `npm run lint` — ESLint 9 flat config
- `npx vitest run` — all tests; `npx vitest run tests/scoring/engine.test.ts` — one file
- `npx prisma migrate dev` — create/apply a migration locally; `npx prisma studio` — inspect DB

Tests are Vitest, fixture-driven (`tests/fixtures/`), and never touch the network.

`DATABASE_URL` must name its schema explicitly (`?schema=public` in development). `prisma dev`'s proxy leaks `search_path` between connections, so a URL without `?schema=` (or raw SQL with a bare table name — use `qualifiedTable()` from `lib/sql.ts`; a test enforces it) can silently read and write the *test* schema — which looks like "the column doesn't exist" in the app while `prisma db push` insists it already does. Always pass `--url` with the schema when pushing by hand.

`*.integration.test.ts` files use a real database and wipe tables in `beforeEach`, so they run against a dedicated Postgres **schema** (`itest`), created by `tests/global-setup.ts` and selected by `tests/setup-env.ts`. **Tests use `TEST_DATABASE_URL` only and never fall back to `DATABASE_URL`**: unset, the integration tests skip and nothing is pushed anywhere; set to the same database as `DATABASE_URL`, the run refuses unless that database's name contains the word "test" (`tests/db-url.ts`). **The `itest` schema is the real boundary; that database check is best-effort** — it only sees this process's `DATABASE_URL`, and under `prisma dev` every database name routes to one physical database. `setup-env.ts` always overwrites `DATABASE_URL` (with the test URL, or `""`) after stripping dotenv's `DOTENV_*OVERRIDE`/`*PATH` knobs (`tests/load-env.ts`); each integration file gates on `hasTestDatabase()`, which is true only for a URL in the test schema, so a restored dev URL skips rather than wipes. `lib/db.ts` creates its client lazily on first query, so importing app code needs no database (the worker checks `DATABASE_URL` at boot instead). Two traps are already handled here — don't undo them: (1) `prisma dev`'s local proxy ignores the *database* name in a connection string and routes every name to one physical database, so separate-database isolation silently fails; (2) with Prisma 7 driver adapters, `?schema=` is passed to node-postgres, which ignores unknown parameters, so `lib/db.ts` must read that parameter and hand it to `PrismaPg` explicitly. Vitest also runs test files sequentially (`fileParallelism: false`) since they share the one test schema.

## Layout

**`docs/ARCHITECTURE.md` is the accurate map** — data flow, ER diagram, model
invariants, rescoring triggers, the `prisma dev` schema trap, and where every
knob lives. Read it before changing the pipeline, scoring, or the schema. It
ends with a plan-vs-reality table listing what the original plan describes but
isn't built yet.

```
proxy.ts                # the auth gate — runs on everything but /api/health
app/
  actions.ts            # setTrackAction — the internships/full-time switch (components/TrackSwitch.tsx)
  listings/             # / table, detail panel, context menu, merge-split
  tracker/              # /tracker kanban/list + dashboard + year heatmap
  achievements/         # /achievements badges (derived from history; lib/celebrate/achievements.ts)
  import/               # /import paste/CSV import
  resume/               # /resume PDF upload, for both tracks or one (text extracted once, at upload)
  queue/                # /queue apply to queued roles one at a time; kit/ what forms ask for, click to copy
  alerts/               # /alerts thresholds + per-kind "Send now"
  boards/               # /boards watchlist of company job boards (Greenhouse/Lever/Ashby)
  network/              # /network Due list + contacts, [id] contact page (drafts, referrals), import/, settings/
  cover-letter/         # /cover-letter?listing=|application= — draft with Claude, edit, save, PDF/.docx; settings/ letterhead
  api/health/           # unauthenticated liveness probe for the healthcheck
  api/applications/export/  # GET applications CSV (checks the session itself)
  api/resume/[id]/      # GET an uploaded resume PDF (same)
lib/
  auth.ts               # identity from Authelia's forward-auth headers
  auth-guard.ts         # requireSession() — called by every Server Action
  db.ts                 # Prisma client singleton (passes ?schema= to the adapter)
  cycle.ts              # one full refresh: ingest → score → detail → score+LLM
  tracks.ts             # pure: INTERNSHIP | FULL_TIME, and which one a title belongs on
  track-setting.ts      # which track is showing (Setting `app.track`)
  ingestion/            # adapters/, detail/, boards/, normalize, countries, new-grad, dedupe, pipeline
    merge-audit.ts      # reads Listing.mergedFrom — kept out of split.ts so the
                        #   read models don't pull the pipeline into their graph
    split.ts            # undo ONE merge: rebuild the listing from ListingSource.raw
  scoring/              # config, engine + pay + experience (pure), llm, company ratings, rescore (+ ranks, re-read)
  listings/             # table + detail read models, row mutations
  applications/         # import parse/match, commit, tracker, CSV, progress (streaks/milestones, weekly goal, badges, heatmap data)
  celebrate/            # pure: moments.ts (which status changes celebrate + copy), achievements.ts, heatmap.ts; the show is components/celebrate/
  apply/                # the apply queue (queue.ts, pure queue-order.ts) and the application kit
  worker-client.ts      # the app's side of the worker's /refresh + /healthz
  resume/               # extract (unpdf), store, keyword vocabulary + matching
  alerts/               # settings/config, build (pure), data, send, channels/
  networking/           # schema, contacts, follow-up engine (pure) + persistence, messages, drafting, referrals, import; see docs/NETWORKING_PLAN.md
  coverletter/          # prompt/parse, layout model, .docx writer (pure); PDF (pdf-lib); letters + letterhead profile
  claude/draftClient.ts # every Claude call (scoring, networking drafts, cover letters): the Agent SDK on the user's subscription — locked down
  claude/slots.ts       # the app's shared two-calls-at-once limit
worker/index.ts         # node-cron: ingest cycle, digest, closing-soon; /refresh, /reread, /healthz
prisma/schema.prisma
config/scoring.json     # ALL weights/keywords/tiers/thresholds — no restart needed
tests/                  # mirrors lib/; fixtures/ holds real captured payloads
Dockerfile              # ONE runtime image; app and worker differ by command
docker/entrypoint.sh    # migrate deploy when RUN_MIGRATIONS=1, then exec
deploy/compose.tracker.yml   # services to APPEND to the host stack's compose.yml
deploy/env.tracker.example   # TRACKER_* vars to append to the host stack's .env
scripts/backup.sh, restore.sh, backup-healthcheck.sh
docs/ARCHITECTURE.md, docs/DEPLOYMENT.md
```

## Architecture decisions (settled — don't relitigate)

- **Two tracks, one catalog.** Every listing and application is `INTERNSHIP` or `FULL_TIME`, set once at creation by `trackOf()` (the title beats the list it came from) and never changed by ingestion. Dedup, ranks, scoring settings, the Claude prompt, columns, saved views and alert thresholds are per track; companies, contacts and sources are shared, and so is the resume unless a track has its own (`getActiveResume(track)`). A new read or write of listings has to say which track it means, and a page that belongs to one side renders `<TrackOnScreen>`. In `config/scoring.json`, `tracks.FULL_TIME` holds only what differs from the shared settings (objects merge, lists and values replace, `null` removes). **Editing a shared setting changes both sides.** Full-time alerts are off until turned on at `/alerts`.
- **Sources are pluggable adapters.** Each implements `SourceAdapter` returning Zod-validated `NormalizedListing[]`. Adding a source = one adapter file + one registry entry — `source` is a plain string, not a DB enum, so no migration either. One adapter's failure never aborts the pipeline.
- **Company job boards are a third source** (`lib/ingestion/adapters/job-boards.ts`): every Greenhouse, Lever and Ashby board that any listing's apply link points into is added to the `JobBoard` watchlist automatically and read each cycle through its public feed (one request per board, `politeFetch` etiquette), keeping tech internships not tagged for a term outside `lib/ingestion/terms.ts`, and full-time roles whose title is software and says new grad (`lib/ingestion/new-grad.ts`). A posting's URL is the ATS's own job URL so its job id is the requisition id — that's what merges it with the same role from Simplify. **A board that fails to load must not close its listings:** the adapter reports its `ats:slug:` prefix as `unverified` and the pipeline keeps those rows seen; only a 404 (board gone) lets them close. Managed on `/boards`.
- **Simplify adapter reads JSON, not the README.** `.github/scripts/listings.json` on the `dev` branch (schema documented in `.claude/agents/ingestion-agent.md`), for two lists: internships and new grads. An internship with no stated term is kept unless its title names one outside `terms.ts`: a third of the list has none. The FAANG+ 🔥 flag exists only in the README, so a light second pass extracts just the 🔥 company set. README table parsing is the fallback only.
- **Ingestion has a third stage: posting-detail fetch.** After dedup and a provisional stage-1 score, listings clearing a configurable threshold get their posting page fetched for description text and application deadline — dedicated parsers for Greenhouse/Lever/Ashby/Workday/Oracle Cloud/Workable, generic text extraction otherwise; rate-limited per site (several at once, each sequential; every subdomain counts as one site, since all of Workday is one service), robots-aware, URL-deduped within a run. Best scores go first and no site gets more than half of a run. A 429 doubles the wait before that site's next request; only eight in a row end its turn, because Workday refuses up to half of everything at random. A posting the ATS reports as taken down is `gone` and never refetched; temporary failures (403/429/5xx, network) retry the next day. `detailFetchedAt`/`detailFetchStatus`/`atsKind` on Listing make silent parser failures visible. Re-fetch only when the source record changes or the fetch exceeds a configurable age.
- **Dedup**: exact match on `dedupKey` (normalized company|title|location bucket — indexed, NOT unique), then fuzzy title match within company+location, always within one track unless the requisition id is the same. Hard guard that overrides any fuzzy match: records whose `requisitionId` or canonical URL differ, or that one source lists as two different jobs, are NEVER merged — a wrong merge silently hides a real role, so bias toward not merging when uncertain. **URL identity is host + path + query**: an ATS embedded in a company's careers page puts the job id in the query (`?gh_jid=`), so comparing paths alone once merged three distinct EquipmentShare requisitions into one row. `extractRequisitionId` reads `gh_jid` on any host for the same reason. Every merge is recorded in `Listing.mergedFrom`. **Splitting a wrong merge back apart is built** (`lib/ingestion/split.ts` + the row-action registry): the source record is re-normalized from its verbatim `ListingSource.raw` through the same adapter mapping that produced it, so the recovered listing is the one the pipeline would have created. Listings gone from all sources become `likelyClosed` — rows are never deleted. A source that failed, or couldn't save every item, protects only the listings it carries. intern-list shows only its newest 50, so its roles close only when their own page says so (`lib/ingestion/recheck.ts`). A posting already closed when first seen isn't added.
- **User flags on Listing**: `saved` (watching; drives closing-soon alerts), `dismissed` (cleared from the main table and stays cleared across refreshes) and `queuedAt` (in the apply queue; applying doesn't clear it, `/queue` only shows roles not applied to yet).
- **The apply queue sits beside the employer's form and never touches it.** `/queue` shows a role, its posting and the application kit, and everything is copied by hand. The kit holds things like an address and work authorization, so it lives only in the database (Setting `apply.kit`): never in the repo, never in a prompt.
- **Raw fetches persist** gzipped on `IngestRun` rows before parsing (diffable, debuggable), pruned after `RAW_RETENTION_DAYS`. A run keeps its copy only if none that ended the same way kept one in the last six hours: hourly copies of the same files were 93% of the database, and every backup holds them all.
- **Scoring is two-stage**: stage 1 pure/deterministic from `config/scoring.json` (read and hashed on every scoring run — editing weights needs no restart; the file is volume-mounted into both containers at `config/scoring.json`); stage 2 optional Claude pass for high scorers (new calls only at `ruleScore ≥ thresholds.llmMin`; a saved assessment re-applies whatever the score, so one run by hand from the detail panel sticks), clamped ±15, cached in `LlmAssessment` by posting-text hash, and **skipped entirely when `postingText` is null** — never pay for a call that only sees a title. Disqualifiers zero the score but keep the breakdown; hiding them is a UI concern.
- **Company quality is a rating, not a flag.** Claude rates each company once, 1–5, for how good it is for an early-career software engineer (`lib/scoring/company.ts`, 40 companies per call, before stage 1), and `companyTier` scores that. A manual `tierOverride` beats it; the FAANG+ flag only stands in until a company is rated. Pay is a small component of its own (`lib/scoring/pay.ts`), read from the source's field or the posting; pay that isn't stated scores the middle, never zero. Full-time roles whose range never reaches $90k are ruled out, and location doesn't count there: the user's answers of 2026-12-28.
- **Internships are for Fall 2027 and later** (`term` in `config/scoring.json`). One that names only earlier terms is ruled out; one that names none stays, well below those that do, since 96 of 100 that do name one are for Summer 2027 or earlier. The sources and the title decide (`postingTerms` in `lib/ingestion/terms.ts`), and a term any source adds later is added to the listing; the posting's own text is left to Claude, because a date in it is as often a graduation date. Ingestion still takes Summer 2027 in. To look for it again, change `term.from`, the `[INTERNSHIP]` lines of `config/candidate.private.txt` and `APPLYING_TO` in `lib/networking/draft.ts`.
- **Years of experience decide which full-time roles are entry level** (`lib/scoring/experience.ts`): about half of a new-grad list is plain "Software Engineer" roles. The lowest number the requirements accept counts; three or more rules a role out, and saying nothing scores the middle.
- **Who the score is for lives in config** (`llm.candidate` in `config/scoring.json`, once per track), and what the public repo shouldn't say about them in the gitignored `config/candidate.private.txt` beside it. When they graduate and what they study next go there, never in the repo: lines under `[INTERNSHIP]` or `[FULL_TIME]` replace `@private` in that side's list, and lines above any heading go to both. When their details leave a requirement open (full-time or part-time enrolment, say), the posting keeps its score and the rationale starts with "Check:".
- **Stage 2 runs Sonnet 5.6 at low effort, and asks for plain JSON.** The result is kept against the posting-text hash, so the first roll is the score that listing keeps. What makes it repeat is the prompt: the candidate's details plus five fixed points on the scale. Measured on 73 hand-labelled live postings, twice each (December 2026): every one they can't take was ruled out, none they can take was, and repeat answers were 0.5 points apart on average. The full-time prompt did the same on 81 of its own, 0.8 points apart. The measurements, and what other models did, are on `createScoringClient`. Re-measure before changing the model, the effort or the prompt. The ±15 bound is enforced by `clampAdjustment`, never by the model.
- **Changing the model, effort, prompt or candidate re-reads nothing by itself.** Each assessment stores the `promptKey` of the question it answered, and each track has its own key, so changing one side's prompt leaves the other's alone; `POST /reread` on the worker replaces the ones whose key is out of date, best postings first, and is remembered in the database until every one has been tried or the prompt changes again. A re-read costs one call per open posting on the user's plan, so it is always asked for.
- **Rank movement is reported only when the listing's own score moved.** Ranks are within a track. `recomputeRanks` stamps `Listing.scoreMoved` in the same statement as `previousRank` (so it stays paired with the move it describes) and rolls `previousScore` forward afterwards. Nearly every rank change is a cascade — 1,425 of 1,615 ranked listings carried one while sitting still — so the table's ↑/↓ is gated on this flag.
- **The full cycle is ordered** (`lib/cycle.ts`): ingest → provisional stage-1 score → posting-detail fetch for listings clearing `thresholds.detailFetchMin` → final stage-1 rescore → stage-2 LLM. The provisional pass exists because most sources ship no description text: a cheap score over title/category/company/location decides which posting pages are worth fetching, rather than fetching thousands. **Newly fetched posting text or a new deadline sets `scoringConfigHash = null`**, which is how a listing marks its own score stale — the final pass then picks up exactly those rows with no extra bookkeeping.
- **Worker vs app**: worker (node-cron) owns the scheduled cycle (ingestion + rescoring) and the scheduled alerts — HIGH_SCORE after each cycle, `DIGEST_CRON` and `CLOSING_SOON_CRON` on their own schedules. Every pattern goes through `cron.validate` first, so a typo disables one job instead of killing the container at boot, and an alert failure can never abort a cycle. "Refresh now" (the listings toolbar) is a Server Action calling the worker's `POST /refresh` on the internal network (`WORKER_URL`, default `http://tracker-worker:8081`; never exposed via Traefik), then polling `GET /healthz` until the cycle finishes — `lib/worker-client.ts`. Tested against a stand-in worker only; the real app→worker hop has not run.
- **Alerts record `AlertLog` only after a successful send.** Recording first would dedupe a failed alert away permanently; a failure on one channel must not stop the other. **A role is in one digest**, the first after its score gets there: Claude may read it days late, so going by when it was found lost some for good. A digest therefore writes a row per role too, and later ones on that channel leave those out. Every alert kind is manually triggerable from `/alerts` through the same code path the cron uses. Thresholds live in the `Setting` table (UI-editable); scoring weights never do.
- **"Not Applied" is either no Application row, or a row with status `NOT_APPLIED` that exists only to hold notes or a cover letter written before applying.** Status changes never delete user content: un-applying a listing whose application has notes or a letter keeps the row (every path that could drop one goes through `dropApplicationIfEmpty()` in `lib/applications/keep.ts`, which re-checks under a row lock). Readers treat both the same (the table folds null into NOT_APPLIED; the tracker and dashboard exclude NOT_APPLIED rows). `Application.listingId` is optional: manual entries (own `companyName`/`roleTitle`/`location`) are first-class for roles found outside the sources — bulk imports mostly won't match a listing — and can later be linked to one while keeping their fields. Status history lives in `StatusEvent`.
- **Auth is Authelia forward-auth, and the network is part of it.** Authelia authenticates every request as a Traefik middleware and forwards `Remote-Email`/`Remote-User`; the app reads those and checks them against `ALLOWED_USER`. There is no login flow, no session and no `/signin` page here — Authelia owns all of that. **These headers are trusted, which is only safe because nothing but Traefik can reach the container**: `deploy/compose.tracker.yml` keeps the app on `traefik_net` + an internal `tracker_net` and off the shared `apps_net`. Putting it back on a shared network, or publishing its port, hands anyone who can reach it a valid login. Do not do either.
- **Two layers all the same.** `proxy.ts` gates every path but `/api/health`; **separately**, every Server Action calls `requireSession()` as its first statement, and `/api/applications/export` and `/api/resume/[id]` check too. The proxy runs outside render, so a matcher mistake should cost a 401, not the catalog. `tests/auth/guard.test.ts` **discovers** `app/**/actions.ts` rather than listing them, so a new unguarded action fails the suite by existing — verified by planting one.
- **The allowlist fails closed.** An unset or blank `ALLOWED_USER` admits *nobody*. Authelia's own access control is usually broader than this app wants (a `default_policy` covering every domain admits every user), so this is the narrowing step, not a duplicate of it. `isPublicPath` matches exactly, never by prefix.
- **`public/` is deliberately NOT excluded from the proxy matcher**, and neither is `_next/image`. Files there would otherwise be served to anonymous callers, and a resume lives at `public/resume.pdf`.
- **All external data is untrusted**: source payloads, CSV imports, PDF text, and LLM responses all pass Zod validation at the boundary; scraped text is sanitized before rendering.
- **Networking is log-only and hand-entered.** Contacts are added by hand or CSV import (LinkedIn's Connections export works); the app never sends mail, never talks to LinkedIn, and never finds contacts for you. `Contact.status`/`nextFollowUpAt`/`followUpsSent` are **derived** — written only by `storeFollowUpState()` (`lib/networking/followups.ts`) from the pure `computeFollowUpState()`, in the same transaction as every change to a contact's messages or engine inputs; the time-based recompute (AWAITING_REPLY → COLD) runs in the daily digest and on `/network` load, behind an optimistic guard. Due dates are calendar days in `ALERT_TIMEZONE`. Details and every rule: `docs/ARCHITECTURE.md` and `docs/NETWORKING_PLAN.md`.
- **One path to Claude, on the user's own subscription.** Scoring, networking drafts and cover letters all use the Claude Agent SDK (pinned) with `CLAUDE_CODE_OAUTH_TOKEN`, through `lib/claude/draftClient.ts`, which is locked down: no tools/MCP/skills/plugins/hooks, one turn, no settings sources, `verbatimPrompts`, a per-call temp HOME/cwd, and an allowlisted env that REPLACES `process.env`. Both processes refuse to boot with a plain `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`, because Claude Code would prefer it over the subscription token. **Scoring shares the plan's limits with the user, so it yields**: it stops calling for the run at 90% of a usage window, on paid extra usage, on a limit or auth error, or after three failed calls in a row. Subscription auth is personal use only — opening the app to anyone else means moving all of it to an API key first.

## Subagents

`.claude/agents/` defines specialists — ingestion-agent, scoring-agent, frontend-agent, devops-agent, reviewer-agent. Use them for work in their domains; run independent work in parallel. reviewer-agent reviews each phase's diff before it is presented to the user.

## Build phases (stop for user review after each)

1. ✅ Schema + ingestion (adapters, dedup, worker, fixtures + tests)
2. ✅ Scoring engine + tests
3. ✅ UI + application tracker
4. ✅ Alerts + resume matching (+ merge-split)
5. ✅ Auth + deployment (Docker, compose, Traefik, backups) — running on hp-envy;
   Authelia forward-auth, no OIDC client and no `configuration.yml` changes. See
   `docs/DEPLOYMENT.md`
6. ✅ Full-time mode, first version (tracks, new-grad sources, experience)
7. ✅ Applying faster (apply queue, application kit, a resume per track)

Secrets/config: every env var documented in `.env.example`; real values only in gitignored `.env*`.
