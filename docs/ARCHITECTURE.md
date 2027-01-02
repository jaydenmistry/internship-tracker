# Architecture

How the internship tracker actually works, written from the code as it exists
(through Phase 5 and the full-time side). Where the original plan in `CLAUDE.md` describes something
that isn't built yet, or was built differently, this document says so — see
[Plan vs. reality](#plan-vs-reality) first if you're orienting.

**It is deployed.** App, worker, Postgres and the backup sidecar run on the
hp-envy host, which rebuilds itself from `main`. `docs/DEPLOYMENT.md` was written
before the first deploy, so its list of what is unverified is out of date.

---

## Data flow

One **cycle** (`lib/cycle.ts`, `runFullCycle`) runs the whole pipeline. It is
triggered by the worker's cron schedule (`INGEST_CRON`, default 06:00 daily) or
by `POST /refresh` on the worker's internal HTTP port, which is what "Refresh
now" calls. One cycle covers both tracks, internships and full-time roles (see
[Two tracks](#two-tracks)).

```mermaid
flowchart LR
  subgraph ext["External sources"]
    S1["Simplify, two lists<br/>internships · new grads<br/>.github/scripts/listings.json<br/>+ README 🔥 set"]
    S2["intern-list.com<br/>→ jobright.ai minisite<br/>(newest 50 per run)"]
    S4["speedyapply<br/>new-grad table (USA)"]
    S3["Company job boards<br/>Greenhouse · Lever · Ashby feeds<br/>(watchlist: JobBoard, /boards)"]
    ATS["Posting pages<br/>Greenhouse · Lever · Ashby<br/>Workday · generic"]
  end

  subgraph worker["worker — worker/index.ts (node-cron)"]
    direction TB
    I["1 · Ingest<br/>adapters → Zod-validated<br/>NormalizedListing"]
    D["2 · Dedup + upsert<br/>per-source ListingSource<br/>merge guard → Listing"]
    C["2b · Likely-closed pass<br/>skips what a failed source listed"]
    P["3 · Provisional stage-1 score<br/>ruleScore + gateScore<br/>(no ranks)"]
    F["4 · Posting-detail fetch<br/>gateScore ≥ detailFetchMin<br/>new text ⇒ hash := null"]
    R["5 · Final stage-1 rescore<br/>+ recompute ranks"]
    L["6 · Stage-2 Claude pass<br/>ruleScore ≥ llmMin, has text<br/>cached by text hash"]
    I --> D --> C --> P --> F --> R --> L
  end

  DB[("Postgres")]

  subgraph app["Next.js app — app/"]
    UI["Listings table · detail panel<br/>Tracker · Import · CSV export"]
  end

  S1 --> I
  S2 --> I
  S4 --> I
  S3 --> I
  ATS --> F
  D --> DB
  C --> DB
  P --> DB
  F --> DB
  R --> DB
  L --> DB
  DB <--> UI
```

**In production** each box is a container from `deploy/compose.tracker.yml`; app
and worker share one image (`Dockerfile`) and differ by command. **In
development** they are local processes: `npm run dev` (app), `npm run worker`
(worker), and `npx prisma dev` (Postgres).

The schema and the scoring pipeline *have* been exercised against a real
PostgreSQL 17 server (not the `prisma dev` proxy): `prisma migrate deploy`
applied all six migrations to an empty database with zero drift afterwards, and
the raw-SQL rank pass ranked correctly while leaving a decoy schema untouched —
which is the guard described under [the prisma-dev trap](#the-prisma-dev-schema-trap).

### Why the stages are ordered this way

Most sources ship no description text, and tech fit — the heaviest scoring
component — needs text. Fetching every posting page would be thousands of
requests, so a cheap **provisional** score picks which pages are worth
fetching, then the **final** pass rescores exactly the listings that gained
text. The provisional pass gates on **`gateScore`**, which is the same weighted
score with tech fit (and an internship's term, often named only on the page)
*excluded from the denominator*. Gating on the displayed
score deadlocked the pipeline: no text → tech fit 0 → below the gate → never
fetched → no text. At one point only 22 of ~2,860 listings had ever been fetched.

### Fetching posting pages

- **Order:** never-fetched listings first, then best `gateScore`. A run stops at
  `DETAIL_MAX_PER_RUN`, so the order decides who waits for the next one. No site
  gets more than half of a run.
- **One queue per site, not per hostname** (`siteOf` in
  `lib/ingestion/detail/net.ts`): every Workday customer has its own subdomain
  but they are one service, and hundreds of requests at once got nearly all of
  them refused. Each site is asked once a second, eight sites at a time.
- **A refusal (HTTP 429) slows a site down, and only a streak stops it.** Each
  one in a row doubles the wait before the next request, eight end the site's
  turn, and no site gets more than fifteen minutes. Workday turns away half or
  more of what it's asked, more or less at random, so an earlier rule of stopping at
  three gave up within seconds. A refused posting is asked for again after three
  hours; what wasn't reached isn't marked as tried, so the next run
  picks it up. A large batch of Workday postings fills in over several runs.

---

## Two tracks

Every listing and every application is on one **track**: `INTERNSHIP` or
`FULL_TIME` (`lib/tracks.ts`). The switch in the sidebar (or `m`) picks which one
is on screen; the choice is the `app.track` setting, so phone and laptop agree.
The table, tracker and dashboard show that side, and an imported or hand-typed
application lands on it unless its row says otherwise. Alerts cover both sides,
each with its own minimums. The CSV export holds both, with a Track column.
Contacts, the weekly goal, streaks, achievements and the heatmap are shared, and
so is the resume unless a side has its own.

- **A listing's track is set once, when it's created** (`trackOf`): what the
  title says beats the list it came from, since internship lists carry the odd
  new-grad role and the other way round. Ingestion never changes it later, so
  scores, saved flags and applications can't jump sides.
  Rows that were already new-grad roles when tracks arrived were moved once, by
  the migration. An application typed in by hand can be moved from its card on
  the tracker; one tied to a listing is always on the listing's side.
- **The switch goes by the page, not by the layout** (`components/track-on-screen.ts`):
  Next keeps a layout, and the switch in it, across navigations, so a side
  picked on another device would leave the two disagreeing. A page that belongs
  to one side renders `<TrackOnScreen>`.
- **Dedup compares within a track.** The same company, title and city can be an
  internship and a new-grad role. The one exception is a shared requisition id:
  that is one posting whichever list says what.
- **Each track has its own scoring settings, prompt and ranks.** In
  `config/scoring.json` the top level is shared and `tracks.FULL_TIME` holds only
  what differs: objects merge key by key, a list or value replaces the shared
  one, and `null` removes it. `loadScoringConfig()` returns both, checked by the
  same schema.
- What differs for full-time: an `experience` component (below), location
  counting for nothing within the US, yearly pay on its own scale (nothing at
  $120,000 or less, and out when the range never reaches $90,000), a source saying a master's or PhD is needed rules the role out
  (the bachelor's is all the user holds when a 2027 role starts; Claude catches
  the ones only the text says), so do senior and level II+ titles,
  remote work abroad isn't exempt from the country rule, Claude reads from a rule
  score of 47, and `llm.candidate` describes a new graduate.
- **Years of experience** (`lib/scoring/experience.ts`) are read from the
  posting: the lowest the requirements accept, leaving out preferred
  qualifications, alternatives to a degree, higher levels in the same posting and
  the company's own age. 0–1 years earns everything, 2 a little, 3 or more rules
  the role out, and saying nothing earns the middle.
- **Claude calls alternate between the tracks**, best rule score first in each,
  so neither starves the other under the per-run cap.
- **Full-time alerts are off until turned on** at `/alerts`, with their own
  minimum scores. A saved full-time role still gets its closing-soon alert.

---

## Data model

```mermaid
erDiagram
  Company ||--o{ Listing : "posts"
  Listing ||--o{ ListingSource : "seen in"
  Listing ||--o{ LlmAssessment : "assessed by"
  Listing |o--o| Application : "tracked as"
  Application ||--o{ StatusEvent : "timeline"
  Listing |o..o{ AlertLog : "listingId (no FK)"
  Company |o--o{ Contact : "people at"
  Contact ||--o{ OutreachMessage : "messages"
  Listing |o--o{ OutreachMessage : "about"
  Application |o--o{ OutreachMessage : "about"
  Contact |o--o{ Application : "referred"
  Application ||--o| CoverLetter : "letter"

  Company {
    string normalizedName UK
    boolean faangPlus
    int tierOverride
    int sweTier
  }
  Listing {
    enum track "set once, at creation"
    string dedupKey "indexed, NOT unique"
    boolean likelyClosed
    boolean saved
    boolean dismissed
    datetime queuedAt
    int ruleScore
    int gateScore
    int finalScore
    json scoreBreakdown
    boolean disqualified
    string scoringConfigHash
    int rank
    int previousRank
    int previousScore
    boolean scoreMoved
    int minYears
    float payHourly
    json mergedFrom
    string detailFetchStatus
  }
  ListingSource {
    string source "plain string, not enum"
    string sourceUid
    boolean active
    json raw
  }
  LlmAssessment {
    string textHash
    string promptKey
    int adjustment
    string rationale
  }
  Application {
    enum track
    string listingId "optional, unique"
    enum status
    string notes
    string companyName
    string roleTitle
  }
  StatusEvent {
    enum fromStatus
    enum toStatus
    datetime occurredAt
  }
  IngestRun {
    string source
    boolean ok
    bytes rawGz
    string rawSha256
  }
  Resume {
    string text
    boolean active
    enum track
    bytes file
  }
  Setting {
    string key PK
    json value
  }
  JobBoard {
    string key UK "ats:slug"
    string companyName
    boolean muted
    string lastStatus
    int consecutiveFailures
  }
  AlertLog {
    string dedupeKey UK
    enum kind
    enum channel
  }
  Contact {
    string name
    enum kind
    enum status "derived"
    datetime nextFollowUpAt "derived"
    enum manualStatus
    boolean doNotContact
  }
  OutreachMessage {
    enum direction
    enum channel
    enum type
    string body
    string draftBody
    datetime sentAt
  }
  CoverLetter {
    string applicationId "unique"
    string body "paragraphs only"
    string greeting
    string recipient
    string draftBody
    string postingText "pasted, optional"
    string[] checks
  }
```

`IngestRun`, `Resume`, `Setting` and `JobBoard` have no relations (a board's
listings are found by their `ListingSource.sourceUid` prefix, `ats:slug:`). `AlertLog.listingId` is a
plain string with no foreign key.

### Models and their invariants

**Company** — one row per normalized company name.
- `normalizedName` is unique; listings attach by it.
- `faangPlus` is only ever *raised* by source data (the Simplify README 🔥 set),
  never lowered, so a company dropping out of the README doesn't lose its tier.
- `sweTier` (1 best – 5) and `sweTierNote` are Claude's rating of the company for
  a software engineer, made once per company with an open listing by
  `lib/scoring/company.ts`; `sweTierKey` says which model and prompt made it. A
  new rating nulls `scoringConfigHash` on the company's listings.
- In scoring, `tierOverride` beats `sweTier`, which beats `faangPlus`. There is
  no UI to set `tierOverride` yet.

**Listing** — one canonical row per deduped job posting.
- **Never deleted.** A listing absent from every source is flagged
  `likelyClosed`. A source that failed, or whose items didn't all save, says
  nothing about what it no longer lists: listings it carries stay open, and the
  pass still closes what the healthy sources dropped (`markLikelyClosed`).
- **intern-list shows only its newest 50**, so dropping off it means nothing. An
  adapter with `stillOpen` says so: every five days each of its roles' own pages is
  asked instead (`recheck.ts`), and only that closes it. Ones already marked closed
  are asked about too, up to 30 days back. jobright answers a few dozen at a time
  and then redirects to a security check, which the tracker takes as a no: a run
  asks 20, slowly, stops at once if that happens, and starts with software roles at
  the best-rated companies. A role with no answer for twelve days closes, which is
  also how ruled-out ones leave: nobody asks for those.
- **A posting that's already closed the first time it's seen isn't added.** The
  Simplify files keep years of closed roles.
- `countries` comes from the location text (`lib/ingestion/countries.ts`): a US
  state wins ("Malta, NY"), a place it can't name stays unknown rather than
  becoming the US, and each ingest corrects what an older version got wrong.
  Scoring rules out a role only when every country it names is abroad.
- `minYears` and `payHourly` are what the last scoring pass read from the
  posting, kept so the table can show and sort them.
- `dedupKey` (`normalized company | normalized title | location bucket`) is
  **indexed but not unique** — distinct requisitions legitimately share it.
- **Merge guard:** two records whose requisition id, or same-host canonical URL
  *including its query string*, differ are never merged, whatever the fuzzy
  title score says. Nor are two records of one source, unless their links share a
  job number (iCIMS and Jibe pages of the same job): a list that carries both is
  saying they are different jobs. Multiple surviving candidates means *create*, not guess.
  Every merge is recorded in `mergedFrom`, and a bad one can be split back apart
  from the detail panel (`lib/ingestion/split.ts`).
- `url` is the apply link and is set at creation, with one exception: a
  listing created from intern-list points at jobright's page, which shows the
  employer's link only to signed-in users (its API is robots-disallowed). When
  any other source brings the same role with the employer's own link, the
  listing adopts that link and its requisition id and is queued for a detail
  fetch (`adoptEmployerLink` in the pipeline). A split that removes the lending
  record puts jobright's link back. For a jobright-only listing the link can be
  pasted from the detail panel (`setListingApplyUrl`). `jr_id`, jobright's
  forward marker, is stripped by `canonicalizeUrl`. The panel keeps jobright's
  page reachable through the intern-list source row.
- The scoring snapshot (`ruleScore`, `gateScore`, `finalScore`,
  `scoreBreakdown`, `disqualified`, `disqualifyReasons`) is rewritten by every
  stage-1 pass. A disqualified listing keeps its full breakdown but scores 0.
- `rank` is assigned at the end of each final scoring pass, within the
  listing's track; null when disqualified. `previousRank` / `rankChangedAt` change **only** when rank
  actually changes, so "moved yesterday" stays true through later no-op runs.
- `scoreMoved` records whether the listing's **own** `finalScore` changed in the
  run that last moved its rank; it is written in the same statement as
  `previousRank`, so it stays paired with the move it describes.
  `previousScore` is the baseline that comparison uses, rolled forward for
  every listing at the end of each ranking run (so it is always exactly one run
  behind, and the roll-forward must happen *after* the two statements that read
  it). The table's ↑/↓ is gated on `scoreMoved`: a rank is a position in a field
  of ~1,600, so a listing that did not change at all still gets shoved around by
  everything that did — 1,425 of 1,615 ranked listings carried a rank change
  while sitting still, and an arrow on 88% of rows reports nothing.
- `mergedFrom` holds two entry shapes discriminated by `kind`: merge entries
  pushed by the pipeline, and reverse `splitFrom` entries written onto a listing
  that was split back out. Read it only through
  `lib/ingestion/merge-audit.ts` — it is `Json[]`, so Postgres returns whatever
  was written, including older shapes.
- `saved` / `dismissed` are user flags. Dismissal survives refreshes.
- `queuedAt` is the third: in the apply queue, and since when. Applying or
  dismissing doesn't clear it. `/queue` just stops showing the role, so an undo
  brings it back in its place.

**ListingSource** — one row per (source, source-native id).
- `(source, sourceUid)` is unique — this, not `dedupKey`, is row identity.
- `source` is a plain string so adding an adapter needs no migration.
- `raw` holds the latest raw record from that source.

**JobBoard** — one company board the `job-boards` adapter reads every cycle.
- `key` (`ats:lowercased slug`) is unique: one row however a link spells it.
- **Discovered, not configured.** Each run first adds a board for every
  Greenhouse/Lever/Ashby link in the catalog not yet watched, named after the
  linking listing's company. Existing rows are never touched, so a mute or a
  hand-typed name sticks. `/boards` adds one by hand (`manual`) or mutes one.
- A board's postings are `ListingSource` rows with `sourceUid` =
  `ats:slug:jobId`. Their URL is the ATS's own posting URL (never Greenhouse's
  `absolute_url`, which often points at the company site without the id), so
  `extractRequisitionId` yields the job id and the same role from Simplify
  **merges by requisition id** instead of appearing twice. That holds across
  spellings of the company too (`findOnBoard`): one posting on one board is one
  role, whatever each list calls the employer.
- Internships are kept unless they name a term outside `terms.ts`. Full-time
  roles are kept only when the title is software *and* says new grad
  (`lib/ingestion/new-grad.ts`), since a big board lists hundreds of others.
- **A failed board is not a closed board.** The adapter reports a failed or
  unchecked board's `ats:slug:` prefix as `unverified`, and the pipeline bumps
  those rows' `lastSeen`, so the likely-closed pass leaves them alone. Muted
  and paused boards are reported the same way. A board that answered 404 (it no
  longer exists) gets no such cover: its postings close. Only a run in which
  every board failed fails the adapter.
- `consecutiveFailures` ≥ `PAUSE_AFTER_FAILURES` (5) pauses the board until
  retried on `/boards`; a successful check resets it.
- A listing first found on a board is created with `atsKind`,
  `detailFetchedAt` and `detailFetchStatus = "ok"` already set
  (`NormalizedListing.fetchedFromAts`): its text came from the ATS itself, so
  the detail stage would only fetch it again.

**IngestRun** — one row per adapter per cycle.
- The raw payload is persisted **before parsing** (adapters call
  `ctx.saveRaw`), so a parser crash still leaves the payload to debug.
- A payload identical to the last one kept stores only `rawSha256` (`rawGz`
  null), and so does a run within six hours of another that kept its payload and
  ended the same way (`dropRepeatPayload`). Runs are hourly and the files barely
  change between them: a month of every copy was 93% of the database, and of each
  backup.
- Payloads older than `RAW_RETENTION_DAYS` have `rawGz` nulled; the row stays.

**LlmAssessment** — the stage-2 cache.
- `(listingId, textHash)` is unique. Only the assessment matching the listing's
  **current** `postingTextHash` applies; older ones are ignored, never re-billed.
- The adjustment is clamped to `±llm.maxAdjustment` (15) regardless of what the
  model returns.
- `promptKey` fingerprints the question it answered: model, effort, prompt and
  candidate (`assessmentKey`). It is null on rows saved before December 2026. An
  out-of-date key changes nothing until a re-read is asked for.

**Application** — the user's tracking record.
- `listingId` is optional and unique: a listing has at most one application,
  and **manual** applications (roles found outside the sources) have none.
- `companyName` / `roleTitle` / `location` are kept even when linked, so an
  unlink or a bad upstream merge never loses what the user typed.
- `appliedAt` records the **first** submission. Moving back to `APPLIED` (an
  accidental OA corrected, or un-apply then re-apply) never overwrites it.
- **"Not applied" has two representations** — this differs from the original
  plan, which said "absence of a row". It is *either* no row, *or* a row with
  status `NOT_APPLIED` that exists only to hold notes or a cover letter written
  before applying. Un-applying a listing whose application has either keeps the
  row rather than deleting them. Every path that could drop such a row goes
  through `dropApplicationIfEmpty()` (`lib/applications/keep.ts`), which takes
  `SELECT … FOR UPDATE` on the row and re-checks its content — and, for the
  notes-clearing paths, that it is still NOT_APPLIED — in the same
  transaction, so a letter or note saved a moment earlier is never cascaded
  away. Deleting a letter runs the same check inside its own transaction. Readers must treat both the same: the table folds null
  into `NOT_APPLIED`; the tracker and dashboard exclude `NOT_APPLIED` rows.

**StatusEvent** — append-only status timeline.
- `recordStatus` writes nothing for a no-op transition, so every event is a
  real change.
- Events are deleted only together with their application (un-applying a
  listing that has no notes).

**Resume** — the resumes in use: one for both tracks (`track` null), and
optionally one for each, which is used there instead.
- Written by `lib/resume/store.ts` on upload at `/resume`. Text is extracted
  **once, at upload** (`lib/resume/extract.ts`, via `unpdf`). The PDF is kept in
  `file` only to be downloaded again from `/queue` or `/resume`
  (`GET /api/resume/[id]`, which checks the session itself). Uploads from before
  December 28, 2026 have only their text.
- Latest `active` row for a track wins: an upload deactivates the earlier ones
  for that track in one transaction and keeps them, so a replacement is never
  destructive. Extraction
  happens *before* that transaction — a PDF that yields nothing usable must
  leave the previous resume active rather than replacing it with an empty one.
- Read through `getActiveResume(track)` only, with the role's own track. The detail panel matched the same row
  by copying the query once; one definition avoids the panel matching against a
  different resume than the upload page reports.
- Matching is for **tailoring, not scoring** — it never touches a score.

**Applying** (`/queue`, `lib/apply/`) — the app beside the employer's form.
- `q` queues a role from the table. `/queue` then shows one at a time: the kit
  and the posting, `o` for the employer's page in a new tab, `a` for applied and
  on to the next, `n` to skip, `l` for a letter. The soonest deadline comes
  first, then the best score.
- **Nothing here fills in or sends a form.** Values are copied by hand.
- It warns when that requisition, or a role there with the same title, is already
  in the tracker, when two or more applications went to that company in the last
  30 days (both tracks and hand-typed ones count), and when the posting has
  probably closed.
- The **kit** is what forms ask for, typed in once at `/queue/kit`: contact
  details, school, start dates, work authorization, saved answers. A field can be
  for one track. It is personal, so it lives only in the `apply.kit` setting:
  never in the repo, and never in a prompt. Until it's saved, the editor offers
  what the letterhead already has.
- `a` moves on, so a stray press would mark the next role applied too: a held key
  is ignored, and so is a second press within half a second. The role on screen
  is kept by id, since the list can be loaded again underneath it.
- The queue, the table and the tracker load again when reached with Back
  (`components/FreshOnBack.tsx`). Next would show them as they were before you
  applied.

**Setting** — key/value JSON for UI-editable config. Holds the alert thresholds
edited at `/alerts`, the networking settings, the application kit (`apply.kit`), the cover-letter letterhead
(`coverletter.profile`) and PDF fonts (`coverletter.fonts`), and the listings table's saved
views (`listings.views`: name + URL query + track, one per track optionally the
default for a bare `/`), and which track is showing (`app.track`). Zod-validated on read with defaults when absent or malformed.
Scoring weights live in `config/scoring.json` and never here.

**AlertLog** — alert de-duplication (`dedupeKey` unique, and `channel` is part
of the key, so the same alert to Discord and email is two rows). **Written only
after a successful send**: recording first would dedupe a failed alert away
permanently. A digest writes one row for itself (`listingId` null) and one for
every role it told about, named or only counted. Later digests on that channel
leave those out, so each role is in exactly one: the first after its score
reaches the minimum, up to `digestLookbackDays` after it was found. A channel
that was down catches up the next day. `/alerts` lists only the digest.

**Contact** / **OutreachMessage** — networking (`docs/NETWORKING_PLAN.md`;
all four phases are built: contacts, the message log, follow-ups, drafting,
referrals and bulk import).
- Entered by hand only. The app never sends mail and never talks to LinkedIn.
- A contact's company is a real `Company` row, found or created by
  `resolveCompany()` with ingestion's own `normalizeCompany`, so a listing
  ingested later attaches to the same row and the listing panel's "People at
  {Company}" fills in with no linking step. The normalizer can't fold synonyms
  ("Facebook" vs "Meta"), which is why the form autocompletes existing names.
- `status`, `nextFollowUpAt` and `followUpsSent` are **derived**: computed by
  the pure `computeFollowUpState()` (`lib/networking/followup.ts`) and written
  only by `storeFollowUpState()` / the batch recompute in
  `lib/networking/followups.ts`. Every mutation of a contact's messages or
  engine inputs (`doNotContact`, `manualStatus`/`manualStatusAt`,
  `followUpOverrideAt`) recomputes **in the same transaction**.
- Due dates are calendar days in `ALERT_TIMEZONE`, stored as that day's local
  midnight; business days skip weekends only. The UI renders them in the same
  zone (passed from the server), so a due day never shows as "the evening
  before" in a browser further west.
- Time alone can change state (AWAITING_REPLY → COLD), so the contacts with
  status AWAITING_REPLY or a due date are recomputed by the daily digest
  (inside `sendAlerts`, so "Send now" gets it too) and on every `/network`
  load.
- The digest has a "Follow-ups due" section and sends when it has either
  listings or follow-ups. Follow-ups aren't deduped individually: an
  unhandled one reappears daily until logged or snoozed.
- Which (direction, type, channel) combinations are loggable is one table,
  `MESSAGE_RULES` in `lib/networking/schema.ts`, enforced at the boundary.
- **Drafting** (`lib/networking/draft.ts` pure prompt/parse,
  `lib/networking/drafting.ts` orchestration, `lib/claude/draftClient.ts`
  client). A draft is never saved; "Mark sent" logs the edited `body` with
  Claude's original as `draftBody`, and later drafts learn from messages whose
  body differs from their draft (whitespace-normalized). LinkedIn's 300-char
  note limit is checked in code (retry once, then warn).

**CoverLetter** — one per application (`lib/coverletter/`; editor at
`/cover-letter?listing=` or `?application=`). Drafted through the same
locked-down client as the networking drafts, from the listing's posting text
or a pasted description (the editor says which, explicitly; a paste is stored
on the letter only while it is the chosen source), plus the active resume —
refused without a description or a resume — and, when set, voice notes and up
to two past edited letters. `body` holds only the paragraphs; the letterhead,
date, recipient block, greeting and sign-off are added on export. The target
is re-resolved after the draft returns, so a listing applied to (or a row
dropped) mid-draft doesn't lose the draft; the first letter for an un-applied
listing creates its NOT_APPLIED row only then. A draft is saved straight away
as both `body` and `draftBody`; later letters learn from letters whose body
differs from their draft. Deleting the letter drops a NOT_APPLIED row that
holds nothing else.

Export runs in the browser from one layout model (`compose.ts`): `.docx` via
a dependency-free writer (`docx.ts`, 10 pt Aptos with a 14 pt bold name,
letterhead in the Word page header, signature inline) and PDF via pdf-lib
(`pdf.ts`), laid out with Word's own line metrics so it matches a letter Word
exports to within a fraction of a point. The PDF font is one you upload at
`/cover-letter/settings` — Aptos can't be committed (its licence forbids
redistribution and the repo is public) — stored in `Setting`
`coverletter.fonts` (`.ttf`/`.otf` ≤ 2 MB per weight, sniffed, licence bits
checked, test-embedded at upload with `@pdf-lib/fontkit`) and fetched only
when a PDF is built; it is embedded as a subset, and without a bold face the
name is emboldened by outlining. With no upload the PDF falls back to
Helvetica (Windows-1252 only). Characters a font lacks are simplified or "?".
Files are named `YYYYMMDD_Cover Letter_Company`.
The letterhead — name, up to three contact lines, closing, default recipient
and greeting, signature image (PNG/JPEG identified from its bytes, ≤ 512 KB)
— is one `Setting` row, `coverletter.profile`, edited at
`/cover-letter/settings`; it is personal data and never lives in the repo.
Networking drafts, letters and assessments run by hand share one
two-at-a-time limit (`lib/claude/slots.ts`).

**One path to Claude.** Scoring (stage 2), networking drafts and cover letters
all go through `lib/claude/draftClient.ts`: the Claude Agent SDK `0.3.358`
(pinned exactly), authenticated with `CLAUDE_CODE_OAUTH_TOKEN` from `claude
setup-token` (one year) and counted against your Claude plan's usage limits.
The worker and the app both need the token. Scoring used an API key until
December 2026.

Claude Code prefers `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY` over an OAuth
token, so a stray key would silently move every call to API billing. Hence the
boot check (`lib/env-guard.ts`, fatal in both processes) and the subprocess's
**allowlisted environment** (PATH, the token, and HOME/`CLAUDE_CONFIG_DIR`
pointed at a per-call temp dir that is deleted afterwards — the SDK's `env`
replaces `process.env`, it doesn't merge).
`buildQueryOptions` locks the session down: `tools: []`, `allowedTools: []`,
`permissionMode: "dontAsk"` plus a deny-all `canUseTool`, `mcpServers: {}` with
`strictMcpConfig`, no skills/plugins/agents/hooks, `maxTurns: 1`,
`settingSources: []` (so this repo's CLAUDE.md never reaches a prompt),
`persistSession: false`, a custom system prompt, an empty temp `cwd`, and
**`verbatimPrompts: true`** — without it the CLI expands `@path` file mentions
and dispatches slash commands in the prompt even with no tools, so untrusted
posting text containing ` @/proc/1/environ` could pull the app's secrets into
a draft. Two more locks behind it: fixed env flags
`CLAUDE_CODE_DISABLE_ATTACHMENTS=1` and
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, and `defangPrompt()` rewriting
every word-initial `@` in the prompt to `＠`. Setting `DEBUG_CLAUDE_AGENT_SDK`
in the app's environment makes the SDK write debug logs under the app's own
config dir, outside the per-call temp dir — leave it unset. Personal
use only — opening the app to anyone else means moving all of it to an API key.
**Token rotation:** re-run `claude setup-token` before the year is up, replace
`TRACKER_CLAUDE_CODE_OAUTH_TOKEN`, recreate the app and the worker; an expired
token shows as an auth error on Draft and stops stage 2 for each run (see the
worker log), never a crash.
- Deleting a contact is a real delete (third-party personal data): messages
  cascade, `Application.referredByContactId` is set null. `doNotContact` is
  the keep-the-record option.
- Tracker cards count contacts by **normalized company name**, not company id,
  so a manual application (typed company, no listing) still finds them.
- **Company spelling:** a company row created from a contact keeps the typed
  spelling ("google") only until its first listing: `upsertCompany` replaces
  the name with the source's spelling while the row has no listings, and
  never renames a company that has any.
- **Referrals:** `Application.referredByContactId` (`lib/networking/
  referrals.ts`). Recording one sets the contact's manual status to REFERRED
  (dated then, unless already REFERRED) and recomputes their follow-up state
  in the same transaction; clearing it leaves the status alone. Tracker cards
  show "referred by {name}". Deleting the contact clears the referral.
- **Bulk import** (`/network/import`, `lib/networking/import.ts`): header row
  required, any column order, including LinkedIn's own `Connections.csv`
  (notes preamble skipped, First/Last Name joined, "Connected On" becomes
  how-met). Every row goes through the Add-Contact schema. Duplicates — same
  email, same LinkedIn profile, or same name at the same normalized company,
  against saved contacts or earlier rows — are flagged and start unticked.
  Commit re-validates on the server and creates row by row; one failure never
  undoes the others. Reuses the applications importer's CSV record splitter.

---

## How rescoring is triggered

The part most likely to be forgotten. Stage 1 (`runStageOne` in
`lib/scoring/rescore.ts`) rescores a listing when **any** of these hold:

| Condition | What causes it |
|---|---|
| `scoringConfigHash` is null | A listing marked its own score stale (below) |
| `scoringConfigHash` ≠ current hash | `config/scoring.json` changed, **or** the engine version was bumped |
| `scoredAt` is null | Never scored |
| `scoredAt` older than `RESCORE_MAX_AGE_HOURS` (default 20) | Time passed |

**The current hash is `v{SCORING_ENGINE_VERSION}-{sha256(config)}`.**
- The config part is recomputed on *every* scoring run — the file is re-read
  each time, never cached — so editing weights needs no restart and triggers a
  full rescore on the next run. Key order and whitespace don't count; content does.
- `SCORING_ENGINE_VERSION` (in `lib/scoring/engine.ts`) must be
  **bumped by hand whenever scoring logic changes**. Without it, a code deploy
  that changes scores would rescore nothing — the config hash can't see code.
  Forgetting is survivable: the max-age reclaim rescores everything within a day.

**Self-invalidation — `scoringConfigHash := null`.** A listing marks its own
score stale, with no extra bookkeeping, when:
- the detail fetch yields richer posting text,
- the detail fetch finds a **changed** deadline (an unchanged one doesn't count),
- an adapter supplies richer posting text on ingest,
- a `likelyClosed` listing reappears in a source (reopened),
- an adapter supplies a changed deadline,
- a source names a term the listing doesn't have, on an update or a merge (terms
  are only ever added, except that a split takes back the ones it brought),
- a **merge** adopts richer posting text or reopens the target — the same rule
  the plain update path follows. Without it, the merge that first gives a
  listing a real description leaves it scored on its title, and stage 2 is
  gated on having text, so the merge that earns an LLM pass would not trigger one,
- a **split** pulls a merged-in record back out: both the parent and the new
  listing are flagged. If the parent was holding posting text the departing
  record had donated, that text, its hash, and the detail-fetch stamps are
  cleared too, so stage 3 fetches the parent's own posting page instead of
  scoring it against a role that has left,
- the likely-closed pass flags it (this is what makes the "posting closed"
  disqualifier fire for listings that close *after* first being scored).

**Max-age reclaim.** `freshness` decays with time and `deadlineUrgency` opens
and closes, so a purely hash-gated pass would freeze both at first-score time.
Any row not scored within `RESCORE_MAX_AGE_HOURS` is reclaimed. Under the daily
cron that is one full pass per day. Scoring itself is fast; the cost is the
per-row writes — a full pass over ~2,900 listings measured **~90 seconds**
against the local `prisma dev` database. Writes go in 50-row transactions, and
a chunk that fails is retried row by row, so a slow moment or a bad row never
aborts the pass (an earlier 200-row transaction ran past Prisma's 5-second
limit and threw out of the whole rescore). A row that still fails keeps its
stale hash and is picked up next pass.

**Rank churn is expected.** Because rank is positional, one listing's score
moving by a single point shifts every listing it passes by one place — a daily
pass moves some ranks even when those listings didn't change themselves (two
forced passes minutes apart moved 8 and 31).

**Stage 2** runs after stage 1 on listings that are not disqualified, dismissed
or closed and **have posting text** (never a title-only call). New calls go
only to listings with `ruleScore ≥ thresholds.llmMin`, highest first, capped by
`LLM_MAX_CALLS_PER_RUN`. Stage 1 resets `llmAdjustment` on every rescore;
stage 2 then re-applies it from the `(listingId, textHash)` cache without a
call — for **any** listing with an assessment of its current text, whatever
its score, so one run by hand from the detail panel ("Run Claude assessment",
`assessOneListing` via `lib/listings/assess.ts`, which fetches the posting
first when there is no text) survives the next cycle.

The calls share the plan's limits with everything else you use Claude for, so
stage 2 stops calling for the rest of a run at 90% of a usage window, on paid
extra usage, on a limit or auth error, or after three failed calls in a row.
Saved assessments are still applied, and the next run picks up what is left.

**Company ratings** come first of all: before stage 1, companies with an open
listing and no `sweTier` are rated, 40 to a call. A failed call leaves the
default tier in place and is tried again next run.

**Re-reading.** A new model, prompt or candidate doesn't touch saved
assessments. `POST /reread` on the worker writes the `scoring.reread` setting,
with the `promptKey` it is for, and starts a scoring pass with no call cap. While
the setting exists and its key is still the current one (it covers both tracks'
prompts, so changing either makes a new one), every scoring run
replaces out-of-date assessments (and company ratings) after its new postings,
highest rule score first. The run that has tried them all deletes it. An old
assessment stays in use until its replacement is saved, so a re-read cut short by
the plan's limit loses nothing.

**Ranks** are recomputed at the end of every `rescoreListings` call, except the
cycle's provisional pass (`updateRanks: false`) — ranking half-scored listings
would report movement that the final pass immediately undoes.

`rescoreListings({ force: true })` rescores everything regardless; nothing in
the cycle calls it.

---

## The `prisma dev` schema trap

The local database is `npx prisma dev`, which fronts Postgres with a proxy. That
proxy has bitten this project in three distinct ways. All three fail
**silently**: queries succeed, against the wrong data.

**Form 1 — the database name is ignored.** Every database name in a connection
string routes to the same physical database. An early attempt at isolating
tests with a separate `…_test` database appeared to work while the integration
tests were wiping the real ingested listings on every run.
*Fix:* tests are isolated by Postgres **schema** (`itest`), not by database.
They also connect only through `TEST_DATABASE_URL`, never `DATABASE_URL`
(`tests/db-url.ts`), so a dev `.env` alone can't point them at real data.

**Form 2 — the driver adapter ignores `?schema=`.** With Prisma 7's driver
adapters, the connection string goes to node-postgres, which drops parameters
it doesn't recognize. Adding `?schema=itest` changed nothing; tests still hit
`public`.
*Fix:* `lib/db.ts` reads `?schema=` itself and passes it to `PrismaPg`
explicitly.

**Form 3 — `search_path` leaks between connections.** A connection that doesn't
name its schema inherits whatever `search_path` the proxy last had — often
`itest`, left over from a test run. Two symptoms:
- *`prisma db push` / migrations:* a push without an explicit schema went to
  `itest`. The result is a paradox — the app says a new column doesn't exist
  while `db push` insists it already does.
- *Raw SQL:* `PrismaPg`'s schema option applies only to queries Prisma
  generates. `$executeRaw` is sent verbatim, so an unqualified `"Listing"`
  resolved through the leaked `search_path`. The first rank pass reported
  success while writing 2 rows in the test schema instead of 1,615 in the
  real one.

*Fixes:* `DATABASE_URL` always names its schema (`?schema=public`); push by
hand only with `--url` including the schema; and raw SQL never uses an
unqualified table name — it goes through `qualifiedTable()` in `lib/sql.ts`,
which validates the schema and table as safe identifiers.
`tests/scoring/env-guard.test.ts` searches `lib/` for `FROM`/`UPDATE`/`INTO`/
`JOIN` followed by a bare quoted table name and fails on any.

**Related, not the proxy:** after a schema migration, a running `next dev`
keeps its old generated Prisma client and fails with `Unknown field` until the
dev server is restarted. And `prisma dev` itself does not survive the shell or
session that started it — if the app shows `ECONNREFUSED`, run
`npx prisma dev start default` (the data persists).

---

## Auth

Authelia, as a Traefik **forward-auth middleware** — not as an OIDC provider.
There is no login flow in this app, no session of its own, and no `/signin`
page. Authelia authenticates the request before it arrives and forwards
`Remote-Email` / `Remote-User`; `lib/auth.ts` reads those and compares against
`ALLOWED_USER`.

**The headers are trusted, and the network is what makes that safe.** Anything
that can open a socket to `internship-tracker:3000` can set `Remote-Email`
itself and is then indistinguishable from the owner. So
`deploy/compose.tracker.yml` puts the app on `traefik_net` plus an internal
`tracker_net`, and deliberately **not** on the shared `apps_net` that the rest
of the host stack uses. That isolation is a security control, not tidiness.

**Two layers all the same.**

| Layer | Where | What it does |
|---|---|---|
| Gate | `proxy.ts` | Runs on every path except `/api/health`. No identity header ⇒ 401; wrong identity ⇒ 403. No redirect: Authelia owns the login flow, so there is nowhere to send anyone. |
| Guard | `lib/auth-guard.ts` | `requireSession()` is the first statement of every Server Action, and `/api/applications/export` and `/api/resume/[id]` call it too. |

The second layer is not paranoia. Next documents the proxy as running
separately from render and, in optimized deployments, at the edge — so it is
the wrong thing to be the only check. A mistake in that negative-match regex
should cost a 401, not the catalog.

**It fails closed.** `isAllowedUser` returns false when `ALLOWED_USER` is unset
or blank, so a half-configured deployment admits nobody rather than everyone
Authelia happens to authenticate. `isPublicPath` matches exactly, never by
prefix — `startsWith("/api/health")` would open `/api/healthz`.

**`public/` and `_next/image` are inside the matcher.** Static files there
would otherwise be served to anonymous callers, and a resume lives at
`public/resume.pdf`. The image optimizer serves any local path it is given, so
excluding it would reopen the same hole.

**Verified.** `tests/auth/guard.test.ts` covers both directions — no header
refused, an authenticated stranger refused, the owner admitted via either
header — and discovers `app/**/actions.ts` rather than listing them, so a new
unguarded action fails by existing (confirmed by planting one). The gate itself
was probed against a production build with traversal, case and encoding
variations. What has **never** been exercised is a live Authelia forwarding
real headers.

---

## Where the knobs live

**`config/scoring.json` — no restart.** Re-read and hashed on every scoring
run. Any content change rescores the whole catalog on the next run.
- `weights` — relative weight per component.
- `techFit.skills` — your skills, their points and match patterns. Also the
  first part of the resume-matching vocabulary.
- `roleType.classes` — ranked role classes; **first match wins, array order is
  specificity, not value**. Reorder to retune.
- `companyTier` (points per tier), `location`, `freshness` (half-life),
  `deadlineUrgency` (window), `pay` (the hourly rates that earn nothing and
  everything).
- `term` — internships only: `from` is the first term of any use. One that names
  only earlier terms, in its source or its title, is ruled out; one that names
  none earns `missingFraction`. Ingestion has its own, wider range
  (`FIRST_TERM` and `LAST_TERM` in `lib/ingestion/terms.ts`), so what `from`
  rules out stays in the catalog. A role only intern-list has isn't rechecked
  while it is ruled out, and counts as closed after 12 days; moving `from` back
  has it checked again.
- `experience` — full-time only, under `tracks`: what each number of years earns
  and from how many the role is ruled out.
- `tracks.FULL_TIME` — what differs for full-time roles, laid over everything
  else here (see [Two tracks](#two-tracks)).
- `disqualifiers` — advanced degrees (a posting that accepts a bachelor's or,
  through `mastersPatterns`, a master's is exempt), title level (PhD, MBA and
  new-grad roles, read from the title alone so a `["Bachelor's"]` degree tag
  can't exempt them; a title that also names undergrads, a bachelor's or a
  master's is exempt), blocked countries, closed.
- `thresholds.detailFetchMin` — **measured on `gateScore`**, not the displayed
  score. Currently 35, which covers nearly every open listing. Raise it if
  fetch volume becomes a problem.
- `thresholds.llmMin` — measured on `ruleScore`. Currently 40. Gates only new
  Claude calls; saved assessments re-apply below it.
- `llm.*` — enabled, model, effort, max adjustment, text/rationale/token caps,
  and `candidate`: who the score is for. The comment on `createScoringClient` in
  `lib/scoring/llm.ts` has the measurements behind the model and the prompt.
  Private details go in `config/candidate.private.txt`, read on every run too;
  `candidateLines` in `lib/scoring/config.ts` puts the two together.

**`SCORING_ENGINE_VERSION` in `lib/scoring/engine.ts` — code, needs a deploy.**
Bump it when scoring logic changes (see above).

**`Setting` table — no restart by design.** Holds the alert thresholds edited at
`/alerts`: digest and high-score minimums, how long after it was found a role can
still make the digest, the closing-soon window, per-channel
enable flags, and the per-run send cap. Read through `lib/alerts/config.ts`,
which Zod-validates and falls back to defaults.

**Environment variables — restart the process that reads them.** `.env` is
loaded once at process start, so every change needs a restart even for values
that are read on every call. `.env.example` documents them all.

| Variable | Read by | Purpose |
|---|---|---|
| `DATABASE_URL` | app, worker, Prisma CLI | Must include `?schema=` |
| `ALLOWED_USER` | app | The one identity allowed in, matched against `Remote-Email` then `Remote-User`. Unset ⇒ nobody gets in |
| `AUTH_LOGOUT_URL` | app | Optional. Authelia's logout URL for the header link; unset ⇒ no link |
| `SHADOW_DATABASE_URL` | Prisma CLI only | `migrate dev/diff` locally |
| `INGEST_CRON` | worker | Cycle schedule |
| `WORKER_PORT` | worker | Internal `/refresh`, `/reread` + `/healthz` |
| `USER_AGENT_CONTACT` | worker | Contact in the scraper User-Agent |
| `RAW_RETENTION_DAYS` | worker | Raw payload retention |
| `DETAIL_REFETCH_DAYS` | worker | Re-fetch posting pages after N days |
| `DETAIL_MAX_PER_RUN` | worker | Posting fetches per cycle (default 1500) |
| `DETAIL_CONCURRENCY` | worker | Sites fetched at once (default 8); each site, subdomains included, stays sequential and rate-limited |
| `SCORING_CONFIG_PATH` | worker, app | Location of `scoring.json` |
| `LLM_MAX_CALLS_PER_RUN` | worker | Claude call cap (malformed ⇒ default, never "no cap") |
| `LLM_MAX_CANDIDATES_PER_RUN` | worker | Bounds the stage-2 candidate query, for each track |
| `RESCORE_MAX_AGE_HOURS` | worker | Max-age reclaim window |
| `DIGEST_CRON` | worker | Daily-digest schedule |
| `CLOSING_SOON_CRON` | worker | Closing-soon schedule |
| `ALERT_TIMEZONE` | worker, app | Timezone for alert dates; also used to format AlertLog timestamps server-side, so the recent-alerts list can't hydrate-mismatch. Networking follow-up due days are computed and displayed in it too |
| `CLAUDE_CODE_OAUTH_TOKEN` | worker, app | Every Claude call, on your subscription (`claude setup-token`); unset = saved assessments only, and "Claude not connected". Only this, PATH, a temp HOME and fixed flags reach the subprocess. A plain `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is **fatal at boot** in both processes (`lib/env-guard.ts`, via `instrumentation.ts` and `worker/index.ts`) |
| `DRAFTING_MODEL` | app | Draft model, default `claude-sonnet-5`. Not in `scoring.json`: that file is hashed, so editing it rescores everything |
| `APP_URL` | worker, app | Public origin for digest links to contact pages (compose: `https://${TRACKER_HOST}`); unset = path only |
| `DISCORD_WEBHOOK_URL` | worker, app | Discord channel; unset = channel disabled |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | worker, app | SMTP endpoint (`SMTP_SECURE` defaults from the port: implicit TLS on 465) |
| `SMTP_USER` / `SMTP_PASS` | worker, app | Optional; must be set together or not at all |
| `SMTP_FROM` / `SMTP_TO` | worker, app | Envelope addresses; unset = channel disabled |

Alert env vars are read by the **app** as well as the worker, because every
alert kind is manually triggerable from `/alerts` through the same code path the
cron uses.

The app reads `SCORING_CONFIG_PATH` too, because the detail panel shows weights
and builds the resume vocabulary from the config.

---

## Directory map

```
app/                       Next.js App Router (auth: proxy.ts + requireSession())
  page.tsx                 / — the listings table, for the track that's showing
  actions.ts               setTrackAction — the switch between tracks
  listings/                table, toolbar + the Filters menu, saved views, detail panel, context menu, their actions;
                           table-layout.ts = column order/widths/visibility + toolbar items, per track (cookies)
  tracker/                 /tracker — kanban/list + minimal dashboard
  import/                  /import — paste/CSV import with match review
  resume/                  /resume — PDF upload, for both tracks or one; text extracted once, at upload
  queue/                   /queue — apply to queued roles one at a time; kit/ what forms ask for
  alerts/                  /alerts — thresholds, per-kind "Send now", recent sends
  boards/                  /boards — the job-board watchlist: last check per board, add by link, stop watching, retry
  achievements/            /achievements — earned and locked badges with progress
  network/                 /network — Due list, contacts table, add form; [id]/ contact
                           page (timeline, log message, follow-up bar, draft panel,
                           referrals); settings/; import/
  cover-letter/            /cover-letter — draft, edit, save, download PDF/.docx;
                           settings/ letterhead + signature
  api/applications/export/ GET → applications CSV (round-trips via /import)
  api/resume/[id]/         GET → an uploaded resume PDF
  layout.tsx, globals.css  shell (sidebar nav), light + dark theme tokens, type scale (Tailwind v4, CSS config)
components/                small shared UI primitives; TrackSwitch + track-on-screen, Toast (action buttons), CountUp, GoalRing (weekly goal, sidebar)
  celebrate/               the celebrations: engine.ts = one canvas overlay + rAF loop (confetti,
                           fireworks, ripples, glyphs), sound.ts = Web Audio synth (cookie `sound`,
                           on by default), index.ts = what each moment looks and sounds like
lib/
  db.ts                    Prisma client; passes ?schema= to the adapter
  cycle.ts                 one full refresh, stages in order
  tracks.ts                pure: the two tracks, and which one a title belongs on
  track-setting.ts         which track is showing (Setting `app.track`)
  ingestion/
    adapters/              simplify (internships + new grads), intern-list, speedyapply, job-boards,
                           registry, NormalizedListing contract
    boards/                feeds.ts (pure: board-from-URL, the three feed shapes, which
                           postings are kept) + store.ts (the JobBoard watchlist)
    detail/                posting-page fetchers (Greenhouse, Lever, Ashby, Workday, Oracle Cloud,
                           Workable, generic) + robots/rate-limit/SSRF guard
    terms.ts               pure: reads and compares internship terms; which ones are kept
    new-grad.ts            pure: is this title software, and is it for new grads
    countries.ts           pure: location text → country codes
    recheck.ts             asks a role's own page, for a source that shows only its newest
    normalize.ts           company/title/location normalization, dedupKey, req ids
    dedupe.ts              merge decision + hard guard
    pipeline.ts            ingest, upsert, likely-closed, detail stage, pruning
    merge-audit.ts         reads Listing.mergedFrom (Zod); imported by the read
                           models so they don't pull the pipeline into their graph
    split.ts               undo one merge: re-normalize ListingSource.raw and
                           rebuild the listing the pipeline would have created
  scoring/
    config.ts              loads + validates + hashes scoring.json
    engine.ts              pure stage-1 scorer + disqualifiers; SCORING_ENGINE_VERSION
    pay.ts                 pure: pay as dollars per hour, from a field or posting text
    experience.ts          pure: the years of experience a posting asks for
    company.ts             Claude's 1–5 rating of each company, and saving it
    llm.ts                 stage-2 Claude call (plain JSON, Zod-checked, clamped)
    rescore.ts             persistence: ratings, stage 1, stage 2, re-read, ranks
  listings/                table read model, detail read model, row mutations, facets, saved views
  applications/            import parse/match, commit, tracker + dashboard, CSV;
                           progress.ts = total/today/streak, weekly goal (Setting
                           `apply.weeklyGoal`), badges announced once (Setting
                           `achievements.announced`), heatmap data
  celebrate/               pure: moments.ts (which status changes celebrate, milestones,
                           streaks, copy), achievements.ts (every badge derived from
                           history with the moment it was earned), heatmap.ts (year grid)
  apply/                   queue.ts (the roles to apply to), queue-order.ts (pure: order, warnings),
                           kit.ts (pure: the kit's fields) + kit-store.ts
  worker-client.ts         POST /refresh + GET /healthz on the worker, parsed with Zod
  resume/                  extract (unpdf), store, vocabulary + posting↔resume match
  networking/              schema (pure), contacts model, follow-up engine (pure) +
                           its persistence, message mutations, dates, settings,
                           draft prompt/parse (pure) + drafting orchestration
  coverletter/             prompt/parse, layout model, .docx writer, image sniffing,
                           profile schema (all pure); PDF writer (pdf-lib);
                           letters + profile persistence
  claude/                  draftClient.ts — the locked-down Agent SDK client;
                           slots.ts — the app's shared two-calls-at-once limit
  alerts/
    settings.ts            threshold schema + defaults (pure)
    config.ts              Setting-table read/write; re-exports settings.ts
    build.ts               pure payload builders + dedupe keys
    data.ts                candidate queries + recent-alert list
    send.ts                build → drop already-sent → send → record AlertLog
    channels/              discord webhook, smtp email (injectable transports)
worker/index.ts            node-cron (cycle, digest, closing-soon) + /refresh, /reread, /healthz
prisma/                    schema.prisma + migrations
config/scoring.json        every scoring weight, pattern and threshold
tests/                     Vitest; mirrors lib/; fixtures/ are real captured payloads
  db-url.ts                TEST_DATABASE_URL only (never DATABASE_URL); refuses the dev DB
  global-setup.ts          creates + syncs the itest schema, or skips with no test DB
  setup-env.ts             overwrites DATABASE_URL with the test URL (or "")
docs/                      this document
.claude/agents/            subagent definitions used to build the project
```

---

## Plan vs. reality

What `CLAUDE.md`'s original plan describes, against what exists after Phase 3:

| Planned | Actual |
|---|---|
| Docker containers: app, worker, postgres | Running on the hp-envy host as services in its stack (`deploy/compose.tracker.yml`). One image serves both app and worker, differing only by command. A systemd timer there deploys new commits on `main`. |
| OIDC auth via `proxy.ts` | Built differently: **Authelia forward-auth**, not an OIDC client. The plan assumed the app would run its own OIDC flow; it instead trusts the `Remote-*` headers a Traefik middleware forwards, which needs no client registration and no change to Authelia's `configuration.yml`. The trade is that the app's security now depends on network isolation — `tracker-app` is off the shared `apps_net` so only Traefik can reach it. Both directions are unit-tested, the gate was probed against a production build, and the live app redirects anyone who isn't signed in. |
| `scripts/backup.sh` | Written, plus `scripts/restore.sh` and a `backup` sidecar in compose (`pg_dump` on a schedule, retention by age with a minimum-kept floor, dumps verified with `pg_restore --list` before being renamed into place). Runs daily on hp-envy and before every deploy. Restore procedure is in `docs/DEPLOYMENT.md`. |
| `lib/alerts/`, Discord + SMTP | Built. **Discord has now delivered real messages** against a live webhook: the send succeeded, `AlertLog` recorded it, and an immediate repeat reported the listing as already sent rather than re-sending it. **SMTP is still unexercised** — no real server has ever been contacted. |
| Resume PDF upload | Built. Upload, extraction and the matched panel state were driven end to end through the real Server Action over real multipart. |
| "Refresh now" button → worker `/refresh` | Built: a toolbar button whose Server Action POSTs `WORKER_URL/refresh`, polls `/healthz`, reloads the table and reports the new-listing count. Exercised against a stand-in worker in development; **the real app→worker hop over `tracker_net` has not run**. |
| UI action to split an incorrect merge | Built, and **run against the live catalog**: the three EquipmentShare requisitions that dedup had collapsed into one row are now three listings ranking independently. The two concurrency guards (a racing ingest, two simultaneous splits) are coded and reasoned about but not covered by a test — that needs two interleaved transactions. |
| "Not applied" = absence of an Application row | Also a `NOT_APPLIED` row holding pre-apply notes or a cover letter. |
| Detail fetch gated on the score | Gated on **`gateScore`** (tech fit and term excluded) — the plain score deadlocked. |
| Rank derived for display | **Persisted** on Listing, with movement history. The ↑/↓ indicator is shown only when the listing's own score moved (`scoreMoved`) — 88% of ranked rows carried a cascade move, which told the reader nothing. |
| Stage 2 adjusts scores | It never ran: the structured-output schema sent `minimum`/`maximum` on an integer, which the Messages API rejects with a 400, so **every** stage-2 call failed while the mocked tests stayed green. Fixed. Since December 2026 it runs on the Claude subscription instead of an API key. |
| Two curated sources | Plus every company job board on Greenhouse, Lever and Ashby that any listing has linked to, read through its public feed (`lib/ingestion/adapters/job-boards.ts`; about 400 of them before the full-time side doubled that), and two new-grad lists: Simplify's and speedyapply's. Workday and SmartRecruiters feeds are not read. |
| Internships only | Full-time roles too, as a second track (see [Two tracks](#two-tracks)). |
| intern-list HTML scrape | Parses the embedded jobright.ai minisite's `__NEXT_DATA__`; gets only the newest 50 per run because deeper pages need jobright's robots-disallowed `/api`. |
| Separate test database | Separate test **schema** (see the `prisma dev` trap). |
| Prisma (unspecified version) | Prisma 7 with the `@prisma/adapter-pg` driver adapter. |
