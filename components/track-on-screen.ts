import type { Track } from "@/lib/tracks";

/**
 * Which side the page on screen is showing. Browser only.
 *
 * A page loads afresh on every visit, but the layout around it, and the switch
 * in it, does not. So after picking a side on another device or in another tab,
 * the next page here is on that side while the switch still says the old one.
 * Whatever rendered last says what is showing, and the switch goes by that.
 */
let onScreen: Track | null = null;
const watchers = new Set<() => void>();

export const onScreenTrack = (): Track | null => onScreen;

export function reportTrack(track: Track): void {
  if (track === onScreen) return;
  onScreen = track;
  for (const watcher of watchers) watcher();
}

export function watchTrack(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}

/**
 * True from the click until the other side is on screen. The listings table
 * must not write the address meanwhile: Next would take that for a navigation
 * and drop the one that is bringing the other side.
 */
let switching = false;
export const isSwitching = (): boolean => switching;
export const setSwitching = (value: boolean): void => void (switching = value);
