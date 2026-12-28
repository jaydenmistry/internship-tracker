"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Badge from "@/components/Badge";
import PageHeader from "@/components/PageHeader";
import ScoreRing from "@/components/ScoreRing";
import Toast from "@/components/Toast";
import { isEditable, isPlainKey } from "@/app/listings/keys";
import { writeClipboard, type RowCommand, type Toast as ToastMessage } from "@/app/listings/row-actions";
import { deadlineUrgency, formatDeadline, formatSalary, scoreTone } from "@/app/listings/table-state";
import { useRowActions } from "@/app/listings/useRowActions";
import { KIT_GROUP_LABELS, KIT_GROUPS, type KitEntry } from "@/lib/apply/kit";
import type { QueueItem } from "@/lib/apply/queue";
import { nextWaiting } from "@/lib/apply/queue-order";
import type { Track } from "@/lib/tracks";

/**
 * Works through the apply queue: one role at a time, with the kit to copy from
 * and the posting beside it. The form itself is filled in on the employer's
 * page, in another tab, so nothing here ever leaves that role until you say so.
 *
 * Roles stay in the list after you apply or take them out, so a slip can be
 * undone; a reload is what clears them.
 */

interface Props {
  track: Track;
  items: QueueItem[];
  kit: KitEntry[];
  resume: { id: string; filename: string; hasFile: boolean } | null;
  nowIso: string;
}

const nothing = () => {};
/** A second "I applied" or "Take out" this soon is the tail of a double press. */
const DOUBLE_PRESS_MS = 500;
const KBD = "font-mono text-footnote font-normal opacity-70";

export default function QueueView({ track, items, kit, resume, nowIso }: Props) {
  const now = useMemo(() => new Date(nowIso).getTime(), [nowIso]);
  const [currentId, setCurrentId] = useState(items[0]?.id ?? null);
  const [toast, setToast] = useState<(ToastMessage & { id: number }) | null>(null);
  const notify = useCallback((t: ToastMessage) => setToast({ ...t, id: Date.now() + Math.random() }), []);
  const closeToast = useCallback(() => setToast(null), []);
  const { patches, perform } = useRowActions({ notify, openDetail: nothing, onSettled: nothing, onSplit: nothing });

  const rows = items.map((item) => {
    const statusKey = patches[item.id]?.status ?? ("NOT_APPLIED" as const);
    const queued = patches[item.id]?.queued ?? true;
    return { ...item, statusKey, queued, waiting: queued && statusKey === "NOT_APPLIED" };
  });
  // Found by id, because the list can be loaded again while this is on screen:
  // by position, the next key press would land on a different role.
  const found = rows.findIndex((r) => r.id === currentId);
  const at = found !== -1 ? found : Math.max(0, rows.findIndex((r) => r.waiting));
  const row = rows[at];
  if (row && row.id !== currentId) setCurrentId(row.id);
  const left = rows.filter((r) => r.waiting).length;

  const lastMark = useRef<{ kind: string; at: number } | null>(null);
  /** Going to a role yourself, as opposed to being moved on to it. */
  const goTo = (i: number) => {
    lastMark.current = null;
    setCurrentId(rows[Math.min(rows.length - 1, Math.max(0, i))].id);
  };

  /** Applying and taking out both move on. If the save fails, it comes back to the role. */
  async function act(command: RowCommand) {
    if (!row) return;
    const marks = command.kind === "toggleApplied" || command.kind === "toggleQueued";
    if (marks) {
      // The second press of a double one would mark the next role as well.
      const last = lastMark.current;
      if (last?.kind === command.kind && Date.now() - last.at < DOUBLE_PRESS_MS) return;
      lastMark.current = { kind: command.kind, at: Date.now() };
      // "Applied to Acme" is out of date as soon as you undo it.
      setToast((t) => (t?.kind === "error" ? t : null));
    }
    const saving = perform(row, command);
    if (!marks || !row.waiting) return;
    const next = rows[nextWaiting(rows.map((r) => r.waiting && r.id !== row.id), at)]?.id;
    if (next) setCurrentId(next);
    // Unless you've gone somewhere else since.
    if (!(await saving)) setCurrentId((id) => (id === next ? row.id : id));
  }

  const letterHref = row ? `/cover-letter?listing=${encodeURIComponent(row.id)}` : "";
  const skip = () => {
    const to = nextWaiting(rows.map((r) => r.waiting), at);
    if (to !== -1) goTo(to);
  };

  const keys = useRef<Record<string, () => void>>({});
  useLayoutEffect(() => {
    keys.current = !row
      ? {}
      : {
          o: () => void act({ kind: "openUrl" }),
          a: () => void act({ kind: "toggleApplied" }),
          q: () => void act({ kind: "toggleQueued" }),
          l: () => window.open(letterHref, "_blank", "noopener"),
          n: skip,
          j: () => goTo(at + 1),
          k: () => goTo(at - 1),
        };
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A held key would otherwise mark one role after another as applied.
      if (event.repeat || !isPlainKey(event) || isEditable(event.target)) return;
      const run = Object.hasOwn(keys.current, event.key) ? keys.current[event.key] : null;
      if (!run) return;
      event.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!row) {
    return (
      <div className="flex w-full flex-col gap-5 px-6 py-7 lg:px-10 lg:py-9">
        <PageHeader title="Apply queue" />
        <p className="rounded border border-line border-dashed px-3 py-10 text-center text-dim">
          Nothing queued. On{" "}
          <Link href="/" className="text-accent hover:underline">
            Listings
          </Link>
          , press <kbd className="font-mono">q</kbd> on a role you want to apply to, then come back here to work through them.
        </p>
      </div>
    );
  }

  const deadlineTs = row.deadline ? new Date(row.deadline).getTime() : null;
  return (
    <div className="flex w-full flex-col gap-4 px-6 py-7 lg:px-10 lg:py-9">
      <PageHeader
        title="Apply queue"
        description={left === 0 ? "All done. Reload the page to clear the list." : `${left} to go.`}
        actions={
          <Link href="/queue/kit" className="btn">
            Edit your kit
          </Link>
        }
      />

      <section aria-label="Current role" className="card flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-start gap-3">
          <ScoreRing score={row.score} tone={scoreTone(row.score)} size={60} />
          <div className="min-w-0 flex-1 basis-48">
            <p className="text-callout font-medium text-dim">
              {row.faangPlus && <span className="text-warn">★ </span>}
              {row.company}
            </p>
            <h2 className="text-title leading-snug font-semibold text-ink">{row.title}</h2>
            <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-callout text-dim">
              <span>{row.location}</span>
              {row.payHourly !== null && (
                <span>{track === "FULL_TIME" ? formatSalary(row.payHourly) : `$${Math.round(row.payHourly)}/hr`}</span>
              )}
              {deadlineTs !== null && (
                <span className={deadlineUrgency(deadlineTs, now) === "soon" ? "font-medium text-warn" : ""}>
                  Deadline: {formatDeadline(deadlineTs, now)}
                </span>
              )}
              {row.statusKey !== "NOT_APPLIED" && <Badge tone="ok">applied</Badge>}
              {!row.queued && <Badge tone="dim">taken out</Badge>}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1 text-callout text-faint tabular-nums">
            <button type="button" aria-label="Previous role (k)" title="Previous (k)" disabled={at === 0} onClick={() => goTo(at - 1)} className="btn disabled:opacity-40">
              <ChevronLeft aria-hidden size={14} />
            </button>
            {at + 1} of {rows.length}
            <button type="button" aria-label="Next role (j)" title="Next (j)" disabled={at === rows.length - 1} onClick={() => goTo(at + 1)} className="btn disabled:opacity-40">
              <ChevronRight aria-hidden size={14} />
            </button>
          </div>
        </div>

        {row.warnings.length > 0 && (
          <ul className="rounded-lg bg-warn/10 px-3 py-2 text-callout text-warn">
            {row.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        )}

        <div className="flex flex-wrap gap-2" data-celebrate={row.id}>
          <button type="button" onClick={() => void act({ kind: "openUrl" })} className="btn btn-primary">
            {row.onJobright ? "Open on jobright" : "Open application"} <kbd className={KBD}>o</kbd>
          </button>
          <button type="button" onClick={() => void act({ kind: "toggleApplied" })} className="btn">
            {row.statusKey === "NOT_APPLIED" ? "I applied" : "I didn't apply"} <kbd className={KBD}>a</kbd>
          </button>
          <button type="button" onClick={skip} disabled={left === 0} className="btn disabled:opacity-40">
            Skip for now <kbd className={KBD}>n</kbd>
          </button>
          <a href={letterHref} target="_blank" rel="noopener" className="btn">
            {row.hasCoverLetter ? "Open cover letter" : "Write cover letter"} <kbd className={KBD}>l</kbd>
          </a>
          <button type="button" onClick={() => void act({ kind: "toggleQueued" })} className="btn">
            {row.queued ? "Take out" : "Put back"} <kbd className={KBD}>q</kbd>
          </button>
        </div>
      </section>

      <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-[20rem_minmax(0,1fr)] xl:grid-cols-[14rem_20rem_minmax(0,1fr)]">
        <nav aria-label="Queued roles" className="card order-last p-1.5 md:col-span-2 xl:order-first xl:col-span-1">
          <ol>
            {rows.map((r, i) => (
              <li key={r.id}>
                <button
                  type="button"
                  aria-current={i === at ? "true" : undefined}
                  onClick={() => goTo(i)}
                  className={`w-full rounded-md px-2.5 py-1.5 text-left ${i === at ? "bg-raised" : "hover:bg-raised/60"} ${r.waiting ? "" : "opacity-55"}`}
                >
                  <span className="flex items-baseline justify-between gap-2 text-callout font-medium text-ink">
                    <span className="truncate">{r.company}</span>
                    {r.statusKey !== "NOT_APPLIED" ? (
                      <span className="shrink-0 text-ok">✓</span>
                    ) : (
                      r.deadline && (
                        <span className="shrink-0 text-subhead font-normal text-faint">
                          {formatDeadline(new Date(r.deadline).getTime(), now)}
                        </span>
                      )
                    )}
                  </span>
                  <span className={`block truncate text-subhead text-dim ${r.queued ? "" : "line-through"}`}>{r.title}</span>
                </button>
              </li>
            ))}
          </ol>
        </nav>

        <Kit kit={kit} resume={resume} notify={notify} />

        <section aria-label="Posting" className="card min-w-0 p-4">
          {row.rationale && <p className="mb-3 border-b border-line-soft pb-3 text-callout text-dim">{row.rationale}</p>}
          {row.postingText ? (
            // Scraped text: rendered as a text child, never as markup.
            <p className="text-callout leading-relaxed whitespace-pre-wrap text-ink">{row.postingText}</p>
          ) : (
            <p className="text-callout text-faint">The posting&apos;s text wasn&apos;t fetched. Open it to read it.</p>
          )}
        </section>
      </div>

      {toast && <Toast key={toast.id} toast={toast} onClose={closeToast} />}
    </div>
  );
}

/** Everything to copy or attach, on screen the whole time you work through the queue. */
function Kit({ kit, resume, notify }: { kit: KitEntry[]; resume: Props["resume"]; notify: (t: ToastMessage) => void }) {
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (copied === null) return;
    const id = window.setTimeout(() => setCopied(null), 1200);
    return () => window.clearTimeout(id);
  }, [copied]);

  async function copy(entry: KitEntry) {
    try {
      await writeClipboard(entry.value);
      setCopied(entry.id);
    } catch {
      notify({ kind: "error", message: "Couldn't copy. The browser blocked the clipboard." });
    }
  }

  return (
    <aside
      aria-label="Application kit"
      className="card flex flex-col gap-3 p-3 md:sticky md:top-4 md:max-h-[calc(100vh-2rem)] md:overflow-y-auto"
    >
      <div>
        <p className="eyebrow px-2 pb-1">Resume</p>
        {resume === null ? (
          <Link href="/resume" className="px-2 text-callout text-accent hover:underline">
            Upload one
          </Link>
        ) : resume.hasFile ? (
          <a href={`/api/resume/${resume.id}`} className="block truncate px-2 text-callout text-accent hover:underline">
            Download {resume.filename}
          </a>
        ) : (
          <p className="px-2 text-callout text-dim">
            <Link href="/resume" className="text-accent hover:underline">
              Upload it again
            </Link>{" "}
            to download it from here. Only the text of {resume.filename} was kept.
          </p>
        )}
      </div>

      {kit.length > 0 && <p className="px-2 text-subhead text-faint">Click anything below to copy it.</p>}
      {kit.length === 0 && (
        <p className="px-2 text-callout text-dim">
          Your kit is empty.{" "}
          <Link href="/queue/kit" className="text-accent hover:underline">
            Fill it in once
          </Link>{" "}
          and copy from it here.
        </p>
      )}
      {KIT_GROUPS.map((group) => {
        const entries = kit.filter((e) => e.group === group);
        if (entries.length === 0) return null;
        return (
          <div key={group}>
            <p className="eyebrow px-2 pb-1">{KIT_GROUP_LABELS[group]}</p>
            {entries.map((entry) => (
              <button
                key={entry.id}
                type="button"
                title={`Copy: ${entry.value}`}
                onClick={() => void copy(entry)}
                className={`w-full rounded-md px-2 py-1 text-left hover:bg-raised ${group === "answers" ? "" : "flex items-baseline gap-2"}`}
              >
                <span className={group === "answers" ? "block text-subhead text-faint" : "w-28 shrink-0 text-subhead text-faint"}>
                  {entry.label}
                </span>
                {copied === entry.id ? (
                  <span role="status" className="block text-callout font-medium text-ok">
                    Copied
                  </span>
                ) : (
                  <span
                    className={`text-callout text-ink ${group === "answers" ? "line-clamp-2 break-words" : "min-w-0 flex-1 truncate"}`}
                  >
                    {entry.value}
                  </span>
                )}
              </button>
            ))}
          </div>
        );
      })}
    </aside>
  );
}
