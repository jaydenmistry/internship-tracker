"use client";

import { ArrowLeftRight, Briefcase, GraduationCap, type LucideIcon } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useOptimistic, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { createPortal } from "react-dom";
import { setTrackAction } from "@/app/actions";
import { isEditable, isPlainKey } from "@/app/listings/keys";
import Toast, { type ToastData } from "@/components/Toast";
import { onScreenTrack, reportTrack, setSwitching, watchTrack } from "@/components/track-on-screen";
import { otherTrack, TRACK_LABELS, TRACKS, type Track } from "@/lib/tracks";

/**
 * Internships or full-time: which side of the app is showing. A segmented
 * control in the sidebar, an icon on its collapsed rail, a pill on a phone, and
 * M on the keyboard. Both sides are collected and scored all the time, so
 * switching only changes what is on screen.
 *
 * The listings page's filters live in its URL. Each side's are remembered for
 * the browser tab, so going back finds them as they were.
 */

const ICONS: Record<Track, LucideIcon> = { INTERNSHIP: GraduationCap, FULL_TIME: Briefcase };

const queryKey = (track: Track) => `listings-query:${track}`;

// A browser that blocks storage throws on touching it. Then nothing is remembered.
function remember(track: Track, query: string) {
  try {
    sessionStorage.setItem(queryKey(track), query);
  } catch {}
}
function recall(track: Track): string {
  try {
    return sessionStorage.getItem(queryKey(track)) ?? "";
  } catch {
    return "";
  }
}

interface Props {
  track: Track;
  variant: "segmented" | "rail" | "pill";
  /** Listens for M. Only one of the mounted switches should. */
  shortcut?: boolean;
}

export default function TrackSwitch({ track, variant, shortcut = false }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, startTransition] = useTransition();
  useEffect(() => reportTrack(track), [track]);
  const current = useSyncExternalStore(
    watchTrack,
    () => onScreenTrack() ?? track,
    () => track,
  );
  const [shown, show] = useOptimistic(current);
  const [error, setError] = useState<ToastData | null>(null);

  useEffect(() => {
    if (!pending) return;
    setSwitching(true);
    return () => setSwitching(false);
  }, [pending]);

  function switchTo(next: Track) {
    if (next === shown || pending) return;
    setError(null);
    const onListings = pathname === "/";
    if (onListings) remember(shown, window.location.search);
    startTransition(async () => {
      show(next);
      let result: Awaited<ReturnType<typeof setTrackAction>>;
      try {
        result = await setTrackAction({ track: next });
      } catch (err) {
        result = { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
      if (!result.ok) {
        setError({ id: Date.now(), kind: "error", message: result.message });
        return;
      }
      // Now, not when the page arrives, or the switch flips back for a moment then.
      reportTrack(next);
      startTransition(() => {
        // A different address loads the page by itself; refreshing as well
        // would load every listing twice.
        const query = recall(next);
        if (onListings && query !== window.location.search) router.replace(`/${query}`, { scroll: false });
        else router.refresh();
      });
    });
  }

  // One listener for the component's life, reading the latest state through a ref.
  const latest = useRef(switchTo);
  const shownRef = useRef(shown);
  useEffect(() => {
    latest.current = switchTo;
    shownRef.current = shown;
  });
  useEffect(() => {
    if (!shortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "m" || e.defaultPrevented || !isPlainKey(e) || isEditable(e.target)) return;
      // Not from under a dialog, nor where a page has its own M (the import review).
      if (document.querySelector('[aria-modal="true"]') || window.location.pathname === "/import") return;
      e.preventDefault();
      latest.current(otherTrack(shownRef.current));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcut]);

  const other = otherTrack(shown);
  const status = error && createPortal(<Toast toast={error} onClose={() => setError(null)} />, document.body);

  if (variant === "segmented") {
    return (
      <>
        <div role="group" aria-label="Show" aria-busy={pending || undefined} className="track-switch seg flex w-full">
          {TRACKS.map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={t === shown}
              title={t === shown ? undefined : `Switch to ${TRACK_LABELS[t].toLowerCase()} (M)`}
              onClick={() => switchTo(t)}
              className="flex-1 justify-center"
            >
              {TRACK_LABELS[t]}
            </button>
          ))}
        </div>
        {status}
      </>
    );
  }

  const Icon = ICONS[shown];
  const label = `Showing ${TRACK_LABELS[shown].toLowerCase()}. Switch to ${TRACK_LABELS[other].toLowerCase()}`;
  return (
    <>
      <button
        type="button"
        onClick={() => switchTo(other)}
        aria-label={label}
        aria-busy={pending || undefined}
        title={`${label} (M)`}
        className={`track-switch ${
          variant === "rail"
            ? "flex size-8 items-center justify-center rounded-lg bg-raised text-accent hover:text-ink"
            : "ml-2 flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-raised px-2.5 text-callout font-medium text-ink"
        }`}
      >
        <Icon aria-hidden size={variant === "rail" ? 16 : 14} className="text-accent" />
        {variant === "pill" && (
          <>
            {TRACK_LABELS[shown]}
            <ArrowLeftRight aria-hidden size={12} className="text-faint" />
          </>
        )}
      </button>
      {status}
    </>
  );
}
