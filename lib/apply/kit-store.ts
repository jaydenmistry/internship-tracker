import { prisma } from "@/lib/db";
import { loadLetterProfile } from "@/lib/coverletter/profile";
import { DEFAULT_KIT, KIT_KEY, parseKit, prefillKit, type KitEntry } from "./kit";

export async function loadKit(): Promise<KitEntry[]> {
  const row = await prisma.setting.findUnique({ where: { key: KIT_KEY } });
  return row ? parseKit(row.value) : DEFAULT_KIT.map((e) => ({ ...e }));
}

/** For the editor: a kit nobody has saved yet starts from the letterhead. */
export async function loadKitForEditing(): Promise<{ kit: KitEntry[]; saved: boolean }> {
  const row = await prisma.setting.findUnique({ where: { key: KIT_KEY } });
  if (row) return { kit: parseKit(row.value), saved: true };
  return { kit: prefillKit(DEFAULT_KIT, await loadLetterProfile()), saved: false };
}

export async function saveKit(kit: KitEntry[]): Promise<void> {
  await prisma.setting.upsert({ where: { key: KIT_KEY }, create: { key: KIT_KEY, value: kit }, update: { value: kit } });
}
