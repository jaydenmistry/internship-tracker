import { requireSession } from "@/lib/auth-guard";
import { loadResumeFile } from "@/lib/resume/store";

export const dynamic = "force-dynamic";

/**
 * GET → an uploaded resume, as the PDF it was. Like the CSV export, it checks
 * the session itself rather than trusting `proxy.ts` to have matched the path.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireSession();
  } catch {
    return Response.json({ error: "authentication required" }, { status: 401 });
  }

  const resume = await loadResumeFile((await params).id);
  if (!resume) return Response.json({ error: "no such file" }, { status: 404 });

  // The name came from an upload, so it goes in percent-encoded.
  const name = encodeURIComponent(resume.filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return new Response(resume.file, {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="resume.pdf"; filename*=UTF-8''${name}`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
