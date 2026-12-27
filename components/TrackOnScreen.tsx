"use client";

import { useEffect } from "react";
import { reportTrack } from "@/components/track-on-screen";
import type { Track } from "@/lib/tracks";

/** Goes on every page that belongs to one side, so the switch agrees with it. */
export default function TrackOnScreen({ track }: { track: Track }) {
  useEffect(() => reportTrack(track), [track]);
  return null;
}
