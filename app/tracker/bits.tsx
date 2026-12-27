"use client";

import Link from "next/link";
import Badge from "@/components/Badge";
import type { AppStatus } from "@/generated/prisma/enums";
import type { TrackerApplication } from "@/lib/applications/tracker";
import { otherTrack, TRACK_LABELS } from "@/lib/tracks";
import { absoluteDate, COLUMNS, relativeAge, safeHttpUrl, STATUS_LABELS, STATUS_TONE } from "./state";

/**
 * Small pieces shared by the kanban cards and the list rows. Everything here
 * renders untrusted company/role/notes/url strictly as text; the only href is
 * the http(s)-guarded apply URL.
 */

export function ApplyLink({
  app,
  className = "",
  children,
}: {
  app: Pick<TrackerApplication, "url">;
  className?: string;
  children: React.ReactNode;
}) {
  const href = safeHttpUrl(app.url);
  if (!href) return <span className={className}>{children}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={`${className} hover:underline decoration-faint underline-offset-2`}
    >
      {children}
    </a>
  );
}

export function Markers({ app, onMove }: { app: TrackerApplication; onMove: (app: TrackerApplication) => void }) {
  const other = TRACK_LABELS[otherTrack(app.track)].toLowerCase();
  return (
    <>
      {app.listingId === null && (
        <>
          <Badge tone="info" title="Manual application: not linked to a scraped listing">
            manual
          </Badge>
          <button
            type="button"
            onClick={() => onMove(app)}
            title={`Track this one under ${other} instead`}
            className="shrink-0 text-subhead text-faint hover:text-ink"
          >
            move to {other}
          </button>
        </>
      )}
      {app.likelyClosed && (
        <Badge tone="warn" title="The listing has disappeared from every source; it is likely closed">
          closed?
        </Badge>
      )}
      {app.referredBy && (
        <Link href={`/network/${encodeURIComponent(app.referredBy.id)}`} className="shrink-0">
          <Badge tone="ok" title={`${app.referredBy.name} referred you for this role`}>
            referred by {app.referredBy.name}
          </Badge>
        </Link>
      )}
      <Link
        href={`/cover-letter?application=${encodeURIComponent(app.id)}`}
        className="shrink-0"
        title={app.hasCoverLetter ? "Open the cover letter for this application" : "Write a cover letter for this application"}
      >
        {app.hasCoverLetter ? (
          <Badge tone="ok">cover letter</Badge>
        ) : (
          <span className="text-subhead text-faint hover:text-ink">+ letter</span>
        )}
      </Link>
      {app.contactCount > 0 && app.contactCompanyKey && (
        <Link href={`/network?companyKey=${encodeURIComponent(app.contactCompanyKey)}`} className="shrink-0">
          <Badge
            tone="accent"
            title={`You know ${app.contactCount} ${app.contactCount === 1 ? "person" : "people"} at ${app.company}`}
          >
            {app.contactCount} {app.contactCount === 1 ? "contact" : "contacts"}
          </Badge>
        </Link>
      )}
    </>
  );
}

export function RelDate({ iso, nowMs, prefix }: { iso: string | null; nowMs: number; prefix?: string }) {
  return (
    <time dateTime={iso ?? undefined} title={absoluteDate(iso)} className="font-mono tabular-nums">
      {prefix}
      {relativeAge(iso, nowMs)}
    </time>
  );
}

export function StatusSelect({
  app,
  onChange,
  className = "",
}: {
  app: TrackerApplication;
  onChange: (status: AppStatus) => void;
  className?: string;
}) {
  return (
    <select
      aria-label={`Status for ${app.company}, ${app.role}`}
      value={app.status}
      onChange={(e) => onChange(e.target.value as AppStatus)}
      className={`h-6 min-w-0 rounded-md border border-line bg-canvas px-1 text-callout ${
        STATUS_TONE[app.status]
      } ${className}`}
    >
      {COLUMNS.map((s) => (
        <option key={s} value={s}>
          {STATUS_LABELS[s]}
        </option>
      ))}
      <option disabled value="">
        ──────────
      </option>
      <option value="NOT_APPLIED">not applied (remove)</option>
    </select>
  );
}
