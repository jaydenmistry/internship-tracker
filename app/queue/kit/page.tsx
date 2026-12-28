import type { Metadata } from "next";
import Link from "next/link";
import PageHeader from "@/components/PageHeader";
import { loadKitForEditing } from "@/lib/apply/kit-store";
import KitForm from "./KitForm";

export const metadata: Metadata = {
  title: "Application kit · Internship Tracker",
  description: "What application forms ask for, ready to copy.",
};

export const dynamic = "force-dynamic";

export default async function KitPage() {
  const { kit, saved } = await loadKitForEditing();
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-6 py-7 lg:px-10 lg:py-9">
      <PageHeader
        eyebrow={
          <Link href="/queue" className="hover:text-ink">
            ← Apply queue
          </Link>
        }
        title="Application kit"
        description="What application forms keep asking for. Each filled-in field shows beside the role in your apply queue, one click to copy. It's stored only in this app's database, and Claude never sees it."
      />
      <KitForm initial={kit} saved={saved} />
    </div>
  );
}
