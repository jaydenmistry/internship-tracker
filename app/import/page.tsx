import type { Metadata } from "next";
import TrackOnScreen from "@/components/TrackOnScreen";
import { loadTrack } from "@/lib/track-setting";
import ImportFlow from "./ImportFlow";

export const metadata: Metadata = {
  title: "Import applications · Internship Tracker",
  description: "Bulk-import roles you have already applied to.",
};

// The side the import goes to is a stored setting.
export const dynamic = "force-dynamic";

/**
 * Server Component shell. All the interactive work lives in ImportFlow, which
 * talks to the server through the actions in ./actions.ts — the listing catalog
 * is never sent to the browser.
 */
export default async function ImportPage() {
  const track = await loadTrack();
  return (
    <div className="flex flex-1 flex-col px-6 py-7 lg:px-10 lg:py-9">
      <TrackOnScreen track={track} />
      <ImportFlow track={track} />
    </div>
  );
}
