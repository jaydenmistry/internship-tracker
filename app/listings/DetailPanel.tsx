"use client";

import { ExternalLink, LoaderCircle, Sparkles, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { AppStatus } from "@/generated/prisma/enums";
import Badge from "@/components/Badge";
import ScoreRing from "@/components/ScoreRing";
import type { ComponentDetail, ListingDetail, ResumeMatchState } from "@/lib/listings/detail";
import { CONTACT_STATUS_LABELS, CONTACT_STATUS_TONE, KIND_LABELS } from "@/lib/networking/schema";
import { addContactHref } from "@/app/network/state";
import { assessListingAction, setApplyLinkAction } from "./actions";
import { NOTES_MAX, type DetailFocus, type RowCommand, type SendResult } from "./row-actions";
import {
  absoluteDate,
  absoluteDay,
  closedBadge,
  deadlineUrgency,
  formatDeadline,
  formatScore,
  hiddenAsDisqualified,
  isTrackedApplied,
  rankMovement,
  rowDqBadge,
  safeHttpUrl,
  scoreTone,
  STATUS_FILTER_LABELS,
  STATUS_ORDER,
  type TableRow,
} from "./table-state";

/**
 * The listing detail panel.
 *
 * Rendering rule for this whole file: every string that reaches the DOM —
 * evidence (raw scraped substrings), the model's rationale, the user's notes,
 * company/role/location — is a React text child. No innerHTML, no markdown.
 * The only attributes carrying listing data are hrefs, and those go through
 * `safeHttpUrl` (http/https only) first.
 *
 * Status, save and dismiss come from the TABLE row (which carries the
 * optimistic overlay) and are changed through the same `onCommand` the
 * keyboard and the context menu use.
 */

export type DetailLoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "missing" }
  | { status: "ready"; detail: ListingDetail; refreshing: boolean };

interface Props {
  row: TableRow;
  load: DetailLoadState;
  now: number;
  /** Which section the command that opened the panel wanted to show. */
  focus?: DetailFocus | null;
  /** Resolves once the command has settled, so a button can show progress. */
  onCommand: (command: RowCommand) => void | Promise<boolean>;
  onSaveNotes: (listingId: string, notes: string) => Promise<SendResult>;
  onRetry: () => void;
  onClose: () => void;
}

export default function DetailPanel({
  row,
  load,
  now,
  focus = null,
  onCommand,
  onSaveNotes,
  onRetry,
  onClose,
}: Props) {
  const detail = load.status === "ready" ? load.detail : null;
  const href = safeHttpUrl(detail?.url ?? row.url);
  const jobrightHref = safeHttpUrl(detail ? detail.jobrightUrl : row.jobrightUrl);

  return (
    <aside
      aria-label="Listing detail"
      data-detail-panel=""
      className="dp-panel flex w-full flex-col overflow-y-auto border-l border-line bg-panel"
    >
      <header className="sticky top-0 z-10 flex items-start gap-2 border-b border-line-soft bg-panel/85 px-5 pt-4 pb-3.5 backdrop-blur-xl">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1 text-callout font-medium text-dim">
            {row.faangPlus && (
              <span className="text-warn" title="FAANG+ company">
                ★
              </span>
            )}
            <span className="truncate" title={row.company}>
              {row.company}
            </span>
          </div>
          <h2 className="mt-0.5 text-title leading-snug font-semibold text-ink">{row.title}</h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close detail panel"
          title="Close (esc)"
          className="-mr-1 flex size-7 shrink-0 items-center justify-center rounded-full text-faint hover:bg-raised hover:text-ink"
        >
          <X aria-hidden size={16} />
        </button>
      </header>

      <div className="content-in space-y-6 px-5 py-5">
        <Summary row={row} detail={detail} href={href} jobrightHref={jobrightHref} onLinkSaved={onRetry} />

        <StatusControls row={row} onCommand={onCommand} />

        {load.status === "loading" && (
          <p className="text-callout text-faint" role="status">
            Loading details…
          </p>
        )}
        {load.status === "missing" && (
          <p className="text-callout text-bad">This listing no longer exists.</p>
        )}
        {load.status === "error" && (
          <div className="rounded-lg bg-bad/10 px-3 py-2 text-callout text-bad" role="alert">
            <p>Couldn&apos;t load the details: {load.message}</p>
            <button
              type="button"
              onClick={onRetry}
              className="btn mt-1.5"
            >
              Retry
            </button>
          </div>
        )}

        {detail && (
          <>
            <Facts detail={detail} now={now} />
            {detail.disqualified && <Disqualified detail={detail} applied={isTrackedApplied(row.statusKey)} />}
            <PeopleSection detail={detail} />
            <MergedSources detail={detail} focus={focus} onCommand={onCommand} />
            <Breakdown detail={detail} />
            <LlmSection key={`llm-${detail.id}`} detail={detail} onAssessed={onRetry} />
            <FetchSection detail={detail} />
            <ResumeSection match={detail.resumeMatch} />
            <CoverLetterSection detail={detail} />
            <Notes
              key={detail.id}
              listingId={detail.id}
              initial={detail.application?.notes ?? ""}
              onSave={onSaveNotes}
            />
            <Timeline detail={detail} />
          </>
        )}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="border-t border-line-soft pt-4" aria-label={title}>
      <div className="mb-2 flex items-baseline gap-2">
        <h3 className="eyebrow">{title}</h3>
        {aside && <div className="ml-auto text-subhead text-faint">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

function Summary({
  row,
  detail,
  href,
  jobrightHref,
  onLinkSaved,
}: {
  row: TableRow;
  detail: ListingDetail | null;
  href: string | null;
  jobrightHref: string | null;
  onLinkSaved: () => void;
}) {
  const movement = rankMovement(row.rankDelta);
  const llm = detail ? detail.llmAdjustment : row.llmAdjustment;
  const rule = detail?.ruleScore ?? null;
  const dq = rowDqBadge(row);
  const closed = closedBadge(row);

  return (
    <div className="space-y-3.5">
      <div className="flex items-center gap-4">
        <ScoreRing
          score={row.score}
          tone={row.disqualified ? "none" : scoreTone(row.score)}
          struck={hiddenAsDisqualified(row)}
        />
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-body font-medium text-ink">
            {row.rank !== null ? `Ranked #${row.rank}` : "Unranked"}
            {movement && (
              <span
                className={`ml-1.5 text-callout ${movement.direction === "up" ? "text-ok" : "text-warn"}`}
                title={movement.label}
              >
                {movement.text}
              </span>
            )}
          </span>
          <span className="text-callout text-faint tabular-nums">
            {rule !== null ? `Rules ${formatScore(rule)}` : "Rules —"}
            {" · "}
            {llm !== null ? (
              <span className="text-info" title="Stage-2 Claude adjustment, clamped to ±15">
                Claude {signed(llm)}
              </span>
            ) : (
              <span title="No stage-2 Claude adjustment applied">Claude —</span>
            )}
          </span>
          <div className="flex flex-wrap gap-1 empty:hidden">
            {row.saved && <Badge tone="accent">saved</Badge>}
            {row.dismissed && <Badge tone="dim">dismissed</Badge>}
            {closed && (
              <Badge tone="dim" title={closed.title}>
                {closed.text}
              </Badge>
            )}
            {dq && (
              <Badge tone={dq.tone} title={dq.title}>
                disqualified
              </Badge>
            )}
          </div>
        </div>
      </div>

      <ApplyLinks key={row.id} listingId={row.id} href={href} jobright={jobrightHref} onSaved={onLinkSaved} />
    </div>
  );
}

/**
 * Apply goes straight to the employer's posting whenever one is known, with
 * jobright's page one click away. A listing known only through jobright gets a
 * box for the employer's link instead: jobright shows it only to signed-in
 * users, so it's pasted once, by hand.
 */
function ApplyLinks({
  listingId,
  href,
  jobright,
  onSaved,
}: {
  listingId: string;
  href: string | null;
  jobright: string | null;
  /** Reloads the panel; the action already refreshed the table's rows. */
  onSaved: () => void;
}) {
  const onlyJobright = href !== null && href === jobright;
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<{ status: "idle" | "saving" } | { status: "error"; message: string }>({
    status: "idle",
  });
  const saving = state.status === "saving";

  async function save() {
    if (draft.trim() === "") return;
    setState({ status: "saving" });
    let res: Awaited<ReturnType<typeof setApplyLinkAction>>;
    try {
      res = await setApplyLinkAction({ listingId, url: draft });
    } catch (err) {
      res = { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    setState(res.ok ? { status: "idle" } : { status: "error", message: res.message });
    if (res.ok) {
      setDraft("");
      onSaved();
    }
  }

  if (!href) return <p className="text-callout text-faint">No usable apply link on this listing.</p>;

  return (
    <div className="space-y-2">
      <a href={href} target="_blank" rel="noopener noreferrer" className="btn btn-primary h-8 w-full">
        {onlyJobright ? "Open on jobright" : "Open the job posting"}
        <ExternalLink aria-hidden size={13} />
      </a>
      {jobright && !onlyJobright && (
        <a
          href={jobright}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-center gap-1 text-callout text-dim hover:text-ink"
        >
          View on jobright
          <ExternalLink aria-hidden size={12} />
        </a>
      )}
      {onlyJobright && (
        <form
          className="space-y-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label htmlFor={`apply-link-${listingId}`} className="block text-subhead text-faint">
            jobright only shows the employer&apos;s link after you sign in there. Click Apply on jobright,
            then paste the page it opens and Apply will go straight there.
          </label>
          <div className="flex gap-1.5">
            <input
              id={`apply-link-${listingId}`}
              type="url"
              inputMode="url"
              placeholder="https://…"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="h-8 min-w-0 flex-1 rounded-md border border-line bg-canvas px-2 text-body"
            />
            <button type="submit" disabled={saving || draft.trim() === ""} className="btn h-8 shrink-0">
              {saving ? "Saving…" : "Save link"}
            </button>
          </div>
          {state.status === "error" && (
            <p className="rounded-lg bg-warn/10 px-2.5 py-1.5 text-callout text-warn" role="alert">
              {state.message}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

function StatusControls({
  row,
  onCommand,
}: {
  row: TableRow;
  onCommand: (command: RowCommand) => void;
}) {
  return (
    <div className="space-y-2" aria-label="Status controls" role="group" data-celebrate={row.id}>
      <div className="flex flex-wrap gap-0.5 rounded-lg bg-raised p-0.5">
        {STATUS_ORDER.map((status: AppStatus) => {
          const active = row.statusKey === status;
          return (
            <button
              key={status}
              type="button"
              aria-pressed={active}
              onClick={() => onCommand({ kind: "setStatus", status })}
              className={`rounded-md px-2 py-1 text-callout transition-colors ${
                active
                  ? "bg-canvas font-medium text-ink shadow-sm"
                  : "text-dim hover:bg-canvas/50 hover:text-ink"
              }`}
            >
              {STATUS_FILTER_LABELS[status]}
            </button>
          );
        })}
      </div>
      <div className="flex gap-1.5">
        <button
          type="button"
          aria-pressed={row.saved}
          onClick={() => onCommand({ kind: "toggleSaved" })}
          className="btn"
        >
          {row.saved ? "Unsave" : "Save"} <kbd className="font-mono text-footnote font-normal text-faint">s</kbd>
        </button>
        {row.statusKey === "NOT_APPLIED" && (
          <button
            type="button"
            aria-pressed={row.queued}
            onClick={() => onCommand({ kind: "toggleQueued" })}
            className="btn"
          >
            {row.queued ? "Unqueue" : "Queue"} <kbd className="font-mono text-footnote font-normal text-faint">q</kbd>
          </button>
        )}
        <button
          type="button"
          aria-pressed={row.dismissed}
          onClick={() => onCommand({ kind: "toggleDismissed" })}
          className="btn"
        >
          {row.dismissed ? "Undismiss" : "Dismiss"} <kbd className="font-mono text-footnote font-normal text-faint">d</kbd>
        </button>
      </div>
    </div>
  );
}

function Facts({ detail, now }: { detail: ListingDetail; now: number }) {
  const deadlineTs = detail.deadline ? new Date(detail.deadline).getTime() : null;
  const urgency = deadlineUrgency(deadlineTs, now);
  const locations = detail.remote
    ? ["Remote", ...detail.locations.filter((l) => !/^remote$/i.test(l))]
    : detail.locations;

  const facts: Array<[string, ReactNode]> = [
    ["Locations", locations.length ? locations.join(" · ") : "—"],
    [
      "Deadline",
      deadlineTs !== null ? (
        <span className={urgency === "soon" ? "font-semibold text-warn" : undefined}>
          {absoluteDay(deadlineTs)} ({formatDeadline(deadlineTs, now)})
        </span>
      ) : (
        "—"
      ),
    ],
    ["Posted", detail.postedAt ? absoluteDay(new Date(detail.postedAt).getTime()) : "—"],
    ["First seen", absoluteDay(new Date(detail.firstSeen).getTime())],
    [
      "Sources",
      detail.sources.length
        ? detail.sources
            .map((s) => `${s.source}${s.active ? "" : " (gone)"}`)
            .join(", ")
        : "—",
    ],
  ];
  if (detail.salary) facts.push(["Salary", detail.salary]);
  if (detail.minYears !== null) {
    facts.push(["Experience", detail.minYears === 0 ? "none required" : `${detail.minYears}+ year${detail.minYears === 1 ? "" : "s"}`]);
  }
  if (detail.sponsorship) facts.push(["Sponsorship", detail.sponsorship]);
  if (detail.degrees.length) facts.push(["Degrees", detail.degrees.join(", ")]);
  if (detail.terms.length) facts.push(["Terms", detail.terms.join(", ")]);
  if (detail.category) facts.push(["Category", detail.category]);
  if (detail.requisitionId) facts.push(["Req. ID", detail.requisitionId]);

  return (
    <dl className="grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-1.5 text-callout">
      {facts.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-faint">{k}</dt>
          <dd className="min-w-0 break-words text-ink">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * `applied`: an active application. The score only says whether a role is
 * worth applying to, so for one you're in process for this reads as context,
 * not a warning.
 */
function Disqualified({ detail, applied }: { detail: ListingDetail; applied: boolean }) {
  return (
    <div
      className={`rounded-lg px-3 py-2.5 text-callout ring-1 ring-inset ${
        applied ? "bg-raised ring-line" : "bg-bad/8 ring-bad/25"
      }`}
      role="note"
    >
      <p className={`font-medium ${applied ? "text-ink" : "text-bad"}`}>
        Disqualified
        {detail.disqualifyReasons.length > 1 ? ` on ${detail.disqualifyReasons.length} grounds` : ""}
      </p>
      {detail.disqualifyReasons.length > 0 ? (
        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-dim" data-testid="dq-reasons">
          {detail.disqualifyReasons.map((reason, i) => (
            <li key={i}>{reason}</li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-dim">No reason was recorded.</p>
      )}
      {detail.undisqualifiedScore !== null && (
        <p className="mt-1.5 text-faint">
          Would score {detail.undisqualifiedScore} if it weren&apos;t disqualified.
        </p>
      )}
      {applied && (
        <p className="mt-1.5 text-dim">
          This only affects ranking. You&apos;ve already applied, so your application isn&apos;t affected.
        </p>
      )}
    </div>
  );
}

const COMPONENT_LABELS: Record<string, string> = {
  techFit: "Tech fit",
  roleType: "Role type",
  companyTier: "Company tier",
  location: "Location",
  freshness: "Freshness",
  deadlineUrgency: "Deadline urgency",
};

function componentLabel(name: string): string {
  return (
    COMPONENT_LABELS[name] ??
    name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase())
  );
}

const fmt1 = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

function Breakdown({ detail }: { detail: ListingDetail }) {
  if (detail.components.length === 0) {
    return (
      <Section title="Score breakdown">
        <p className="text-callout text-faint">This listing hasn&apos;t been scored yet.</p>
      </Section>
    );
  }
  const total = detail.components.reduce((s, c) => s + c.contribution, 0);
  return (
    <Section
      title="Score breakdown"
      aside={detail.scoredAt ? `scored ${absoluteDate(new Date(detail.scoredAt).getTime())}` : undefined}
    >
      <div className="grid grid-cols-[1fr_3.5rem_2.75rem_3.25rem] gap-x-2 border-b border-line-soft pb-1 th">
        <span>component</span>
        <span className="text-right">points</span>
        <span className="text-right">weight</span>
        <span className="text-right">adds</span>
      </div>
      <ul className="divide-y divide-line-soft" data-testid="breakdown">
        {detail.components.map((c) => (
          <ComponentRow key={c.name} c={c} />
        ))}
      </ul>
      <div className="grid grid-cols-[1fr_3.5rem_2.75rem_3.25rem] gap-x-2 border-t border-line pt-1 text-subhead font-medium text-dim tabular-nums">
        <span>total{detail.disqualified ? " (before disqualification)" : ""}</span>
        <span />
        <span />
        <span className="text-right text-ink">{fmt1(Math.round(total * 10) / 10)}</span>
      </div>
    </Section>
  );
}

function ComponentRow({ c }: { c: ComponentDetail }) {
  const inactive = c.weight <= 0;
  return (
    <li className={`py-1.5 ${inactive ? "opacity-60" : ""}`}>
      <div className="grid grid-cols-[1fr_3.5rem_2.75rem_3.25rem] items-baseline gap-x-2 text-callout">
        <span className="text-ink">{componentLabel(c.name)}</span>
        <span className="text-right text-subhead text-dim tabular-nums">
          {fmt1(c.points)}/{fmt1(c.max)}
        </span>
        <span className="text-right text-subhead text-faint tabular-nums">
          {fmt1(c.weight)}
        </span>
        <span
          className={`text-right text-subhead tabular-nums ${
            c.contribution > 0 ? "text-ok" : "text-faint"
          }`}
        >
          +{fmt1(c.contribution)}
        </span>
      </div>
      {c.evidence.length > 0 ? (
        <ul className="mt-0.5 space-y-0.5 pl-2 text-subhead leading-snug text-faint">
          {c.evidence.map((line, i) => (
            <li key={i} className="dp-evidence break-words">
              {line}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-0.5 pl-2 text-subhead text-faint italic">no evidence recorded</p>
      )}
    </li>
  );
}

function LlmSection({ detail, onAssessed }: { detail: ListingDetail; onAssessed: () => void }) {
  const { llm } = detail;
  const [state, setState] = useState<{ status: "idle" | "running" } | { status: "error"; message: string }>({
    status: "idle",
  });
  const running = state.status === "running";

  async function run() {
    setState({ status: "running" });
    const res = await assessListingAction({ listingId: detail.id });
    setState(res.ok ? { status: "idle" } : { status: "error", message: res.message });
    // Even a refusal may have fetched the posting or rescored it: reload the
    // panel (it keeps showing the current details until the new ones land).
    onAssessed();
  }

  return (
    <Section title="Claude assessment">
      {llm ? (
        <div className="space-y-1 text-callout">
          <p className="text-subhead text-dim">
            <span className={llm.adjustment >= 0 ? "text-ok" : "text-warn"}>
              {signed(llm.adjustment)}
            </span>{" "}
            · {llm.model} · {absoluteDate(new Date(llm.createdAt).getTime())}
          </p>
          <p className="whitespace-pre-wrap break-words text-dim" data-testid="llm-rationale">
            {llm.rationale}
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          <p className="text-callout text-faint" data-testid="llm-none">
            {detail.hasPostingText
              ? "Claude hasn't read this posting yet, so the score is the rule-based score alone."
              : "Claude hasn't read this posting — there's no posting text yet. Running it fetches the posting first."}
          </p>
          <button
            type="button"
            onClick={() => void run()}
            disabled={running}
            aria-describedby="llm-cost-note"
            className="btn h-8 gap-1.5"
          >
            {running ? (
              <LoaderCircle aria-hidden size={14} className="animate-spin" />
            ) : (
              <Sparkles aria-hidden size={14} className="text-info" />
            )}
            {running
              ? detail.hasPostingText
                ? "Assessing…"
                : "Fetching and assessing…"
              : "Run Claude assessment"}
          </button>
          <p id="llm-cost-note" className="text-subhead text-faint">
            One short call on your Claude plan. It&apos;s kept for this posting&apos;s text and moves the score by
            at most ±15.
          </p>
          {state.status === "error" && (
            <p className="rounded-lg bg-warn/10 px-2.5 py-1.5 text-callout text-warn" role="alert">
              {state.message}
            </p>
          )}
          {running && (
            <span className="sr-only" role="status">
              Running the Claude assessment
            </span>
          )}
        </div>
      )}
    </Section>
  );
}

function FetchSection({ detail }: { detail: ListingDetail }) {
  const { fetch } = detail;
  return (
    <Section title="Posting text" aside={detail.atsKind ?? undefined}>
      <div
        className={`text-callout ${fetch.failed ? "rounded-lg border border-warn/25 px-2 py-1.5" : ""}`}
        data-testid="fetch-status"
      >
        <p className={fetch.failed ? "font-medium text-warn" : "text-dim"}>{fetch.label}</p>
        <p className="text-faint">{fetch.detail}</p>
      </div>
    </Section>
  );
}

function KeywordList({ words, tone }: { words: string[]; tone: "hit" | "miss" | "plain" }) {
  const cls =
    tone === "hit"
      ? "border-ok/50 text-ok"
      : tone === "miss"
        ? "border-bad/45 text-bad border-dashed"
        : "border-line text-dim";
  return (
    <ul className="flex flex-wrap gap-1">
      {words.map((w) => (
        <li
          key={w}
          data-keyword={tone}
          className={`rounded-full border px-2 text-subhead leading-[18px] ${cls}`}
        >
          {tone === "hit" ? "✓ " : tone === "miss" ? "✗ " : ""}
          {w}
        </li>
      ))}
    </ul>
  );
}

/** The saved cover letter for this listing, or a link to write one. */
function CoverLetterSection({ detail }: { detail: ListingDetail }) {
  const letter = detail.application?.coverLetter ?? null;
  const href = `/cover-letter?listing=${encodeURIComponent(detail.id)}`;
  return (
    <Section title="Cover letter">
      {letter ? (
        <p className="flex items-baseline gap-2 text-callout" data-testid="cover-letter">
          <span className="text-dim">
            {letter.words} words · saved {absoluteDay(new Date(letter.updatedAt).getTime())}
          </span>
          <Link href={href} className="ml-auto shrink-0 text-accent hover:underline">
            Open →
          </Link>
        </p>
      ) : (
        <p className="flex items-baseline gap-2 text-callout" data-testid="cover-letter-empty">
          <span className="text-faint">
            {detail.hasPostingText
              ? "Claude can draft one from this posting and your resume."
              : "No posting text here — you'll paste the description."}
          </span>
          <Link href={href} className="ml-auto shrink-0 text-accent hover:underline">
            Write one →
          </Link>
        </p>
      )}
    </Section>
  );
}

/**
 * "People at {Company}": everyone you've added at this listing's company.
 * Contacts attach by Company row, so this fills in on its own when a listing
 * is ingested for a company you already know someone at.
 */
function PeopleSection({ detail }: { detail: ListingDetail }) {
  const add = (
    <Link href={addContactHref(detail.company)} className="text-accent hover:underline">
      + add
    </Link>
  );
  return (
    <Section title={`People at ${detail.company}`} aside={add}>
      {detail.people.length === 0 ? (
        <p className="text-callout text-faint" data-testid="people-empty">
          No contacts here yet.
        </p>
      ) : (
        <ul className="space-y-1 text-callout" data-testid="people">
          {detail.people.map((p) => (
            <li key={p.id} className="flex min-w-0 items-baseline gap-2">
              <Link
                href={`/network/${p.id}`}
                className="shrink-0 font-medium text-ink hover:underline decoration-faint underline-offset-2"
              >
                {p.name}
              </Link>
              <span className="min-w-0 truncate text-dim" title={p.title ?? undefined}>
                {p.title ?? KIND_LABELS[p.kind]}
              </span>
              <span className={`ml-auto shrink-0 ${CONTACT_STATUS_TONE[p.status]}`}>
                {CONTACT_STATUS_LABELS[p.status]}
              </span>
              {p.doNotContact && (
                <Badge tone="warn" title="Marked do-not-contact">
                  dnc
                </Badge>
              )}
              <span className="w-[4.5rem] shrink-0 text-right text-faint tabular-nums" title="Last message">
                {p.lastMessageAt ? absoluteDay(new Date(p.lastMessageAt).getTime()) : "—"}
              </span>
              {!p.doNotContact && (
                <Link
                  href={`/network/${p.id}?draft=COLD&listing=${encodeURIComponent(detail.id)}`}
                  className="shrink-0 text-accent hover:underline"
                  title={`Draft a cold email to ${p.name} about this role`}
                >
                  draft
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function ResumeSection({ match }: { match: ResumeMatchState }) {
  return (
    <Section title="Resume keywords">
      <div className="space-y-2 text-callout" data-testid="resume-match" data-state={match.state}>
        {match.state === "no-posting-text" && (
          <p className="text-faint">
            No posting text to compare against — keyword matching needs the description.
          </p>
        )}
        {match.state === "no-resume" && (
          <>
            <p className="text-faint">
              No resume uploaded yet — add one on{" "}
              <a href="/resume" className="underline hover:text-fg">
                the Resume page
              </a>{" "}
              to see which of these you already cover. Keywords this posting asks for:
            </p>
            {match.postingKeywords.length ? (
              <KeywordList words={match.postingKeywords} tone="plain" />
            ) : (
              <p className="text-faint italic">none recognised</p>
            )}
          </>
        )}
        {match.state === "matched" && (
          <>
            <p className="text-faint">
              {match.hits.length} of {match.hits.length + match.misses.length} posting keywords on
              your resume (uploaded {absoluteDay(new Date(match.resumeUploadedAt).getTime())}).
            </p>
            <div>
              <h4 className="mb-1 text-subhead text-ok">On your resume</h4>
              {match.hits.length ? (
                <KeywordList words={match.hits} tone="hit" />
              ) : (
                <p className="text-faint italic">none</p>
              )}
            </div>
            <div>
              <h4 className="mb-1 text-subhead text-bad">Missing from your resume</h4>
              {match.misses.length ? (
                <KeywordList words={match.misses} tone="miss" />
              ) : (
                <p className="text-faint italic">none</p>
              )}
            </div>
          </>
        )}
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Merged-in sources
// ---------------------------------------------------------------------------

/**
 * The merge audit, and the only place a merge can be undone.
 *
 * A wrong merge silently hides a role, so this lists every record dedup folded
 * into this listing — which source, why it merged, and when — and gives each
 * one its own split button. Splitting is not destructive: the record becomes
 * its own listing and the split is recorded on it.
 *
 * Reasons and URLs come from source data; both are rendered as text (the URL
 * only as a link when it is http(s)).
 */
function MergedSources({
  detail,
  focus,
  onCommand,
}: {
  detail: ListingDetail;
  focus: DetailFocus | null;
  onCommand: (command: RowCommand) => void | Promise<boolean>;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const has =
    detail.merges.length > 0 || detail.splitFrom.length > 0 || detail.unreadableMerges > 0;

  useEffect(() => {
    if (focus === "merges" && has) anchor.current?.scrollIntoView({ block: "nearest" });
  }, [focus, has, detail.id]);

  if (!has) return null;

  async function split(source: string, sourceUid: string) {
    const key = `${source}:${sourceUid}`;
    setBusy(key);
    try {
      await onCommand({ kind: "splitMerge", source, sourceUid });
    } finally {
      setBusy((b) => (b === key ? null : b));
    }
  }

  return (
    <div ref={anchor}>
      <Section title="Merged-in sources" aside={`${detail.merges.length} merged`}>
        <div className="space-y-2 text-callout" data-testid="merged-sources">
          {detail.merges.length > 0 && (
            <p className="text-faint">
              Dedup folded these records into this listing. If one of them is a different
              role, split it back out — it becomes its own listing and nothing is lost.
            </p>
          )}
          <ul className="space-y-2">
            {detail.merges.map((m) => {
              const key = `${m.source}:${m.sourceUid}`;
              const href = safeHttpUrl(m.url);
              return (
                <li
                  key={key}
                  data-testid="merged-source"
                  className="rounded border border-line-soft px-2 py-1.5"
                >
                  <div className="flex items-baseline gap-2">
                    <span className="font-mono text-subhead text-ink">{m.source}</span>
                    <span className="truncate font-mono text-subhead text-faint" title={m.sourceUid}>
                      {m.sourceUid}
                    </span>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void split(m.source, m.sourceUid)}
                      className="ml-auto shrink-0 rounded border border-line px-1.5 py-[2px] text-subhead text-dim hover:border-faint hover:text-ink disabled:opacity-50"
                    >
                      {busy === key ? "Splitting…" : "Split out"}
                    </button>
                  </div>
                  <p className="mt-0.5 break-words text-faint">{m.reason}</p>
                  <p className="mt-0.5 font-mono text-subhead text-faint">
                    merged {absoluteDate(new Date(m.mergedAt).getTime())}
                  </p>
                  {href ? (
                    <a
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-0.5 block truncate text-subhead text-accent"
                      title={href}
                    >
                      {href}
                    </a>
                  ) : (
                    <p className="mt-0.5 text-subhead text-faint">no usable link on that record</p>
                  )}
                </li>
              );
            })}
          </ul>

          {detail.splitFrom.map((s) => (
            <p key={`${s.source}:${s.sourceUid}`} className="text-faint" data-testid="split-origin">
              Split out of another listing on {absoluteDate(new Date(s.splitAt).getTime())} — it had
              been merged there because: {s.reason}
            </p>
          ))}

          {detail.unreadableMerges > 0 && (
            <p className="text-warn">
              {detail.unreadableMerges} merge {detail.unreadableMerges === 1 ? "entry" : "entries"}{" "}
              could not be read and cannot be split from here.
            </p>
          )}
        </div>
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

/**
 * Drafts whose save hasn't been confirmed, by listing. The panel follows the
 * cursor, so a Notes instance can unmount mid-save (j/k); if that save fails
 * the text is kept here and restored when the listing is opened again.
 */
const unsavedDrafts = new Map<string, string>();

type NotesState = "idle" | "dirty" | "saving" | "saved" | "error";

const NOTES_DEBOUNCE_MS = 1000;

function Notes({
  listingId,
  initial,
  onSave,
}: {
  listingId: string;
  initial: string;
  onSave: (listingId: string, notes: string) => Promise<SendResult>;
}) {
  const stashed = unsavedDrafts.get(listingId);
  const [draft, setDraft] = useState(stashed ?? initial);
  const [state, setState] = useState<NotesState>(stashed !== undefined ? "dirty" : "idle");
  const [error, setError] = useState<string | null>(null);

  const savedRef = useRef(initial);
  const draftRef = useRef(draft);
  const inflight = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  const saveRef = useRef<() => Promise<void>>(async () => {});

  async function save(): Promise<void> {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const text = draftRef.current;
    if (text === savedRef.current) {
      unsavedDrafts.delete(listingId);
      if (mounted.current) setState((s) => (s === "dirty" || s === "error" ? "idle" : s));
      return;
    }
    if (inflight.current) return; // the running save re-checks when it lands
    inflight.current = true;
    unsavedDrafts.set(listingId, text);
    if (mounted.current) setState("saving");

    let result: SendResult;
    try {
      result = await onSave(listingId, text);
    } catch (err) {
      result = { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    inflight.current = false;

    if (result.ok) {
      savedRef.current = text;
      if (draftRef.current === text) unsavedDrafts.delete(listingId);
      if (!mounted.current) return;
      setError(null);
      if (draftRef.current !== text) {
        setState("dirty");
        void saveRef.current();
      } else {
        setState("saved");
      }
    } else {
      // Keep every character: the draft stays in the box and in the stash.
      unsavedDrafts.set(listingId, draftRef.current);
      if (!mounted.current) return;
      setError(result.message);
      setState("error");
    }
  }

  // Re-bound after every render so timers and the unmount flush always call
  // the latest closure (current listingId / onSave).
  useLayoutEffect(() => {
    saveRef.current = save;
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Leaving the listing (j/k, close) flushes whatever is pending.
      if (draftRef.current !== savedRef.current) void saveRef.current();
    };
  }, []);

  function onChange(value: string) {
    draftRef.current = value;
    setDraft(value);
    setState("dirty");
    unsavedDrafts.set(listingId, value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void saveRef.current(), NOTES_DEBOUNCE_MS);
  }

  const label =
    state === "saving"
      ? "saving…"
      : state === "saved"
        ? "saved"
        : state === "dirty"
          ? "unsaved"
          : state === "error"
            ? "not saved"
            : "";

  return (
    <Section
      title="Notes"
      aside={
        <span className={state === "error" ? "text-bad" : state === "saved" ? "text-ok" : undefined} role="status">
          {label}
        </span>
      }
    >
      <textarea
        value={draft}
        maxLength={NOTES_MAX}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => void saveRef.current()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        rows={4}
        placeholder="Recruiter name, referral, what to mention…"
        aria-label="Listing notes"
        className="block w-full resize-y rounded-md border border-line bg-canvas px-2 py-1.5 text-callout text-ink placeholder:text-faint focus:border-accent focus:outline-none"
      />
      {state === "error" && (
        <div className="mt-1 flex items-start gap-2 text-subhead text-bad" role="alert">
          <span className="flex-1">Couldn&apos;t save — your text is kept here. {error}</span>
          <button
            type="button"
            onClick={() => void saveRef.current()}
            className="shrink-0 rounded border border-line px-1.5 text-dim hover:text-ink"
          >
            Retry
          </button>
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

function Timeline({ detail }: { detail: ListingDetail }) {
  const events = detail.application?.timeline ?? [];
  return (
    <Section title="Status timeline">
      {events.length === 0 ? (
        <p className="text-callout text-faint">No status changes yet — this listing is untracked.</p>
      ) : (
        <ol className="space-y-1 border-l border-line pl-3 text-callout" data-testid="timeline">
          {events.map((e, i) => (
            <li key={i} className="relative">
              <span className="absolute top-[7px] -left-[15.5px] h-1.5 w-1.5 rounded-full bg-faint" />
              <span className="text-dim">
                {e.fromStatus ? STATUS_FILTER_LABELS[e.fromStatus] : "—"}
              </span>
              <span className="mx-1 text-faint">→</span>
              <span className="text-ink">{STATUS_FILTER_LABELS[e.toStatus]}</span>
              <span className="ml-2 font-mono text-subhead text-faint">
                {absoluteDate(new Date(e.occurredAt).getTime())}
              </span>
              {e.note && <p className="text-subhead break-words text-faint">{e.note}</p>}
            </li>
          ))}
        </ol>
      )}
    </Section>
  );
}
