/** The queue's order and its warnings. Pure. */

const RECENT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

interface Queued {
  deadline: Date | null;
  finalScore: number | null;
  queuedAt: Date | null;
}

/** Soonest deadline first, then best score, then first queued. */
export function compareQueued(a: Queued, b: Queued): number {
  const time = (d: Date | null) => d?.getTime() ?? Infinity;
  if (time(a.deadline) !== time(b.deadline)) return time(a.deadline) - time(b.deadline);
  if ((a.finalScore ?? -1) !== (b.finalScore ?? -1)) return (b.finalScore ?? -1) - (a.finalScore ?? -1);
  return time(a.queuedAt) - time(b.queuedAt);
}

/** The next role still waiting after `from`, starting over at the top; -1 when none is. */
export function nextWaiting(waiting: readonly boolean[], from: number): number {
  for (let step = 1; step <= waiting.length; step++) {
    const at = (from + step) % waiting.length;
    if (waiting[at]) return at;
  }
  return -1;
}

/** An application already sent; `company` and `title` normalized. */
export interface PastApplication {
  company: string;
  title: string;
  requisitionId: string | null;
  appliedAt: Date | null;
}

/** What to know before applying to a role. Recruiters notice both of the first two. */
export function warningsFor(
  role: { company: string; title: string; requisitionId: string | null; likelyClosed: boolean },
  past: readonly PastApplication[],
  now: Date,
): string[] {
  const warnings: string[] = [];
  const here = past.filter((p) => p.company !== "" && p.company === role.company);
  if (role.requisitionId !== null && here.some((p) => p.requisitionId === role.requisitionId)) {
    warnings.push("You already applied to this one: the same requisition is in your tracker.");
  } else if (role.title !== "" && here.some((p) => p.title === role.title)) {
    warnings.push("You already applied to a role with this title here.");
  }
  const since = now.getTime() - RECENT_DAYS * DAY_MS;
  const recent = here.filter((p) => p.appliedAt !== null && p.appliedAt.getTime() >= since).length;
  if (recent >= 2) warnings.push(`You applied to ${recent} roles here in the last ${RECENT_DAYS} days.`);
  if (role.likelyClosed) warnings.push("This posting has probably closed. Check it before you start.");
  return warnings;
}
