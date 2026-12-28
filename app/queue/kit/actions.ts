"use server";

import { refresh } from "next/cache";
import { KitSchema } from "@/lib/apply/kit";
import { saveKit } from "@/lib/apply/kit-store";
import { requireSession } from "@/lib/auth-guard";

export async function saveKitAction(payload: unknown): Promise<{ ok: true } | { ok: false; message: string }> {
  // Checks the session itself rather than relying on proxy.ts.
  await requireSession();
  const parsed = KitSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, message: issue ? `${issue.path.join(".") || "kit"}: ${issue.message}` : "invalid payload" };
  }
  try {
    await saveKit(parsed.data);
  } catch (err) {
    return { ok: false, message: `Saving failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  refresh();
  return { ok: true };
}
