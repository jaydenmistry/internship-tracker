import type { Metadata } from "next";
import { format, formatDistanceToNowStrict } from "date-fns";
import Badge from "@/components/Badge";
import { buildVocabulary, extractKeywords } from "@/lib/resume/match";
import { MAX_RESUME_CHARS } from "@/lib/resume/limits";
import { listActiveResumes, listResumeHistory, resumesWithFile, type StoredResume } from "@/lib/resume/store";
import { loadScoringConfig } from "@/lib/scoring/config";
import { TRACK_LABELS } from "@/lib/tracks";
import StopUsingButton from "./StopUsingButton";
import UploadForm from "./UploadForm";

export const metadata: Metadata = {
  title: "Resume · Internship Tracker",
  description: "The resumes that postings are matched against and letters are written from.",
};

// The active resume changes on upload; never serve a cached copy of this page.
export const dynamic = "force-dynamic";

/** How many of the found keywords to show before collapsing to a count. */
const KEYWORD_PREVIEW = 20;
/** Enough of the text to confirm the right document was parsed. */
const TEXT_PREVIEW_CHARS = 600;

export default async function ResumePage() {
  // Sequential on purpose: concurrent queries through the `prisma dev` proxy
  // intermittently fail with "bind message supplies N parameters". Both are tiny.
  const resumes = await listActiveResumes();
  const withFile = await resumesWithFile(resumes.map((r) => r.id));
  const history = await listResumeHistory();

  let vocabulary: ReturnType<typeof buildVocabulary> | null = null;
  try {
    vocabulary = buildVocabulary(loadScoringConfig().config);
  } catch {
    // A broken config/scoring.json is a scoring problem, not a reason to lose
    // the upload form. The keyword preview is simply omitted.
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-6 py-7 lg:px-10 lg:py-9">
      <header>
        <h1 className="text-headline leading-tight font-bold tracking-[-0.025em]">Resume</h1>
        <p className="mt-1 max-w-prose text-dim">
          Upload one for both internships and full-time roles, or one for each. A resume for one side is used there
          instead of the shared one, for keyword matching, cover letters and message drafts.
        </p>
      </header>

      {resumes.length === 0 && (
        <p className="rounded border border-line border-dashed px-3 py-6 text-center text-dim">
          No resume uploaded yet. Until there is one, the detail panel lists a
          posting&apos;s keywords without saying which you already cover.
        </p>
      )}
      {resumes.map((resume) => (
        <ActiveResume
          key={resume.id}
          resume={resume}
          keywords={vocabulary && extractKeywords(resume.text, vocabulary)}
          hasFile={withFile.has(resume.id)}
        />
      ))}

      <UploadForm />

      {history.length > 0 && (
        <section className="card">
          <div className="border-b border-line-soft px-4 py-2.5 eyebrow">
            replaced
          </div>
          <ul className="divide-y divide-line-soft">
            {history.map((old) => (
              <li key={old.id} className="flex items-baseline gap-3 px-3 py-1.5">
                <span className="min-w-0 flex-1 truncate font-mono text-callout text-dim">
                  {old.filename}
                </span>
                <span className="shrink-0 font-mono text-subhead tabular-nums text-faint">
                  {old.chars.toLocaleString("en-US")} chars
                </span>
                <time
                  dateTime={old.uploadedAt.toISOString()}
                  title={absolute(old.uploadedAt)}
                  className="shrink-0 text-subhead text-faint"
                >
                  {relative(old.uploadedAt)}
                </time>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function ActiveResume({
  resume,
  keywords,
  hasFile,
}: {
  resume: StoredResume;
  /** Null when the scoring config couldn't be read. */
  keywords: string[] | null;
  hasFile: boolean;
}) {
  return (
    <section className="card">
      <div className="flex items-center justify-between border-b border-line-soft px-4 py-2.5">
        <span className="eyebrow">{resume.track ? `${TRACK_LABELS[resume.track]} resume` : "Shared resume"}</span>
        <span className="flex items-center gap-2">
          {resume.track && <StopUsingButton id={resume.id} />}
          <Badge tone="ok" solid>
            in use
          </Badge>
        </span>
      </div>

      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-6 gap-y-1.5 px-4 py-4">
        <dt className="text-callout text-faint">File</dt>
        {/* Browser-supplied name: sanitized at save, rendered as text. */}
        <dd className="min-w-0 truncate font-mono text-callout">
          {hasFile ? (
            <a href={`/api/resume/${resume.id}`} className="text-accent hover:underline">
              {resume.filename}
            </a>
          ) : (
            resume.filename
          )}
        </dd>

        <dt className="text-callout text-faint">Uploaded</dt>
        <dd>
          <time dateTime={resume.uploadedAt.toISOString()} title={absolute(resume.uploadedAt)}>
            {relative(resume.uploadedAt)}
          </time>
        </dd>

        <dt className="text-callout text-faint">Extracted</dt>
        <dd className="tabular-nums">
          {resume.text.length.toLocaleString("en-US")} chars
          {resume.text.length >= MAX_RESUME_CHARS && (
            <span className="ml-2 text-subhead text-warn">
              at the {MAX_RESUME_CHARS.toLocaleString("en-US")} character cap
            </span>
          )}
        </dd>

        <dt className="text-callout text-faint">Keywords</dt>
        <dd>
          {keywords === null ? (
            <span className="text-faint">unavailable (scoring config could not be read)</span>
          ) : keywords.length === 0 ? (
            <span className="text-warn">
              none recognised — the text extracted, but none of the tracked skills appear in it
            </span>
          ) : (
            <span className="tabular-nums">{keywords.length} found</span>
          )}
        </dd>
      </dl>

      {keywords !== null && keywords.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-line-soft px-4 py-3">
          {keywords.slice(0, KEYWORD_PREVIEW).map((label) => (
            <span
              key={label}
              className="rounded-full bg-ok/12 px-2.5 py-0.5 text-callout font-medium text-ok"
            >
              {label}
            </span>
          ))}
          {keywords.length > KEYWORD_PREVIEW && (
            <span className="text-subhead text-faint">
              +{keywords.length - KEYWORD_PREVIEW} more
            </span>
          )}
        </div>
      )}

      <details className="border-t border-line-soft px-3 py-2">
        <summary className="cursor-pointer text-callout text-dim hover:text-ink">
          Extracted text preview
        </summary>
        {/* PDF text layers are untrusted input; React escapes it as text. */}
        <p className="mt-2 max-h-40 overflow-y-auto font-mono text-subhead leading-5 whitespace-pre-wrap text-faint">
          {resume.text.slice(0, TEXT_PREVIEW_CHARS)}
          {resume.text.length > TEXT_PREVIEW_CHARS && " …"}
        </p>
      </details>
    </section>
  );
}

/** "3 days ago" — the absolute timestamp rides along in the title attribute. */
function relative(date: Date): string {
  return `${formatDistanceToNowStrict(date)} ago`;
}

function absolute(date: Date): string {
  return format(date, "yyyy-MM-dd HH:mm");
}
