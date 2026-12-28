import { z } from "zod";
import { TRACKS, type Track } from "@/lib/tracks";

/**
 * The application kit: what forms keep asking for, each a click to copy. The
 * user types it in once on /queue/kit.
 *
 * It holds things like an address, a phone number and work authorization, so it
 * lives only in the `Setting` table: never in the repo, and never in a prompt.
 * Pure, so the editor and the tests can use it.
 */

export const KIT_KEY = "apply.kit";

export const KIT_GROUPS = ["about", "school", "work", "answers"] as const;
export type KitGroup = (typeof KIT_GROUPS)[number];
export const KIT_GROUP_LABELS: Record<KitGroup, string> = {
  about: "About you",
  school: "School",
  work: "Work",
  answers: "Answers",
};

export const MAX_KIT_ENTRIES = 80;
export const MAX_KIT_VALUE = 5000;

export const KitEntrySchema = z.object({
  id: z.string().min(1).max(40),
  group: z.enum(KIT_GROUPS),
  label: z.string().trim().min(1).max(80),
  value: z.string().max(MAX_KIT_VALUE).default(""),
  /** The side it's for; null is for both. */
  track: z.enum(TRACKS).nullable().default(null),
});
export type KitEntry = z.infer<typeof KitEntrySchema>;
export const KitSchema = z.array(KitEntrySchema).max(MAX_KIT_ENTRIES);

const entry = (id: string, group: KitGroup, label: string, track: Track | null = null): KitEntry => ({
  id,
  group,
  label,
  value: "",
  track,
});

/** What nearly every form asks, empty until filled in. */
export const DEFAULT_KIT: readonly KitEntry[] = [
  entry("first-name", "about", "First name"),
  entry("last-name", "about", "Last name"),
  entry("email", "about", "Email"),
  entry("phone", "about", "Phone"),
  entry("address", "about", "Address"),
  entry("linkedin", "about", "LinkedIn"),
  entry("github", "about", "GitHub"),
  entry("website", "about", "Website"),
  entry("school", "school", "School"),
  entry("degree", "school", "Degree and major"),
  entry("graduation", "school", "Graduation date"),
  entry("gpa", "school", "GPA"),
  entry("start-internship", "work", "Earliest start", "INTERNSHIP"),
  entry("start-full-time", "work", "Earliest start", "FULL_TIME"),
  entry("authorized", "work", "Authorized to work in the US?"),
  entry("sponsorship", "work", "Need visa sponsorship?"),
  entry("clearance", "work", "Security clearance"),
  entry("salary", "work", "Salary expectations", "FULL_TIME"),
  entry("about-me", "answers", "Tell us about yourself"),
  entry("why", "answers", "Why this company?"),
  entry("heard", "answers", "How did you hear about us?"),
];

/** A stored kit, without any entry that no longer makes sense. */
export function parseKit(raw: unknown): KitEntry[] {
  if (!Array.isArray(raw)) return DEFAULT_KIT.map((e) => ({ ...e }));
  return raw.flatMap((e) => KitEntrySchema.safeParse(e).data ?? []).slice(0, MAX_KIT_ENTRIES);
}

/** What to show beside a role: the filled-in entries for its side, in order. */
export const kitFor = (kit: readonly KitEntry[], track: Track): KitEntry[] =>
  kit.filter((e) => e.value.trim() !== "" && (e.track === null || e.track === track));

/**
 * A first draft from the cover-letter letterhead, which already has the name
 * and contact lines. Only for a kit nobody has saved yet.
 */
export function prefillKit(kit: readonly KitEntry[], letterhead: { name: string; contactLines: readonly string[] }): KitEntry[] {
  const lines = letterhead.contactLines.join(" | ");
  const [first = "", ...rest] = letterhead.name.trim().split(/\s+/);
  const link = (host: string) => new RegExp(String.raw`(?:https?://)?(?:www\.)?${host}/[^\s|,;]+`, "i").exec(lines)?.[0] ?? "";
  const found: Record<string, string> = {
    "first-name": first,
    "last-name": rest.join(" "),
    email: /[^\s|,;]+@[^\s|,;]+\.[a-z]{2,}/i.exec(lines)?.[0] ?? "",
    phone: /\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/.exec(lines)?.[0].trim() ?? "",
    linkedin: link(String.raw`linkedin\.com`),
    github: link(String.raw`github\.com`),
  };
  return kit.map((e) => (e.value === "" && found[e.id] ? { ...e, value: found[e.id] } : { ...e }));
}
