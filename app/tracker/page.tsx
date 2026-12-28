import PageHeader from "@/components/PageHeader";
import FreshOnBack from "@/components/FreshOnBack";
import TrackOnScreen from "@/components/TrackOnScreen";
import type { Metadata } from "next";
import { loadDashboardStats, loadTrackerApplications } from "@/lib/applications/tracker";
import { loadHeatmap } from "@/lib/applications/progress";
import { loadTrack } from "@/lib/track-setting";
import Dashboard from "./Dashboard";
import Heatmap from "./Heatmap";
import TrackerView from "./TrackerView";

export const metadata: Metadata = {
  title: "Tracker · Internship Tracker",
  description: "Applications by stage, with notes and a response-rate summary.",
};

// Always read current applications — status changes call refresh().
export const dynamic = "force-dynamic";

export default async function TrackerPage({ searchParams }: PageProps<"/tracker">) {
  const { view } = await searchParams;
  // Sequential on purpose: two concurrent queries through the `prisma dev`
  // proxy intermittently fail with "bind message supplies N parameters". Both
  // are tiny (one row per application), so there is nothing to gain from racing.
  const track = await loadTrack();
  const apps = await loadTrackerApplications(track);
  const stats = await loadDashboardStats(track);
  const heatmap = await loadHeatmap();

  return (
    <div className="flex flex-col gap-5 px-6 py-7 lg:px-10 lg:py-9">
      <TrackOnScreen track={track} />
      <FreshOnBack />
      <PageHeader
        title="Tracker"
        description={`Every ${track === "FULL_TIME" ? "full-time" : "internship"} application you've sent, by stage. Drag a card to move it.`}
      />
      <Dashboard stats={stats} />
      <Heatmap data={heatmap} />
      <TrackerView key={track} apps={apps} view={view === "list" ? "list" : "kanban"} nowIso={new Date().toISOString()} />
    </div>
  );
}
