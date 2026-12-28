import type { Metadata } from "next";
import FreshOnBack from "@/components/FreshOnBack";
import TrackOnScreen from "@/components/TrackOnScreen";
import { kitFor } from "@/lib/apply/kit";
import { loadKit } from "@/lib/apply/kit-store";
import { loadQueue } from "@/lib/apply/queue";
import { getActiveResume, resumesWithFile } from "@/lib/resume/store";
import { loadTrack } from "@/lib/track-setting";
import QueueView from "./QueueView";

export const metadata: Metadata = {
  title: "Apply queue · Internship Tracker",
  description: "The roles you picked, one at a time, with everything their forms ask for.",
};

export const dynamic = "force-dynamic";

export default async function QueuePage() {
  // Sequential on purpose: see app/resume/page.tsx.
  const track = await loadTrack();
  const items = await loadQueue(track);
  const kit = kitFor(await loadKit(), track);
  const resume = await getActiveResume(track);
  const hasFile = resume !== null && (await resumesWithFile([resume.id])).has(resume.id);

  return (
    <>
      <TrackOnScreen track={track} />
      <FreshOnBack />
      <QueueView
        key={track}
        track={track}
        items={items}
        kit={kit}
        resume={resume && { id: resume.id, filename: resume.filename, hasFile }}
        nowIso={new Date().toISOString()}
      />
    </>
  );
}
