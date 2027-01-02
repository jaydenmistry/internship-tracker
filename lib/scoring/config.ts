/**
 * Loads and content-hashes `config/scoring.json`.
 *
 * Settled decision: the file is read and hashed on EVERY scoring run — never
 * cached at module load — so editing weights needs no restart, and a hash
 * change is what triggers a rescore of every listing. The only I/O in the
 * scoring package lives here, and it is injectable so tests stay hermetic.
 */

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { isTerm } from "@/lib/ingestion/terms";
import { TRACKS, type Track } from "@/lib/tracks";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/** A regex source string, compiled case-insensitively by the engine. */
const PatternSchema = z.string().min(1).refine(
  (src) => {
    try {
      new RegExp(src, "i");
      return true;
    } catch {
      return false;
    }
  },
  { message: "not a valid regular expression" },
);

const PatternsSchema = z.array(PatternSchema).min(1);

const FractionSchema = z.number().min(0).max(1);

const SkillSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  points: z.number().min(0),
  patterns: PatternsSchema,
});

const RoleClassSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  fraction: FractionSchema,
  patterns: PatternsSchema,
});

const BucketSchema = z.object({
  fraction: FractionSchema,
  label: z.string().min(1),
});

const PatternBucketSchema = BucketSchema.extend({ patterns: PatternsSchema });

/**
 * Component weights. Every key is OPTIONAL: a missing weight means "this
 * component does not count" (weight 0) rather than a load failure, so the
 * config stays editable without knowing the full key set.
 */
export const WeightsSchema = z.object({
  techFit: z.number().min(0).optional(),
  roleType: z.number().min(0).optional(),
  companyTier: z.number().min(0).optional(),
  location: z.number().min(0).optional(),
  freshness: z.number().min(0).optional(),
  deadlineUrgency: z.number().min(0).optional(),
  pay: z.number().min(0).optional(),
  experience: z.number().min(0).optional(),
  term: z.number().min(0).optional(),
});

export const ScoringConfigSchema = z.object({
  version: z.number().int().min(1),
  /** Free-form documentation lines; ignored by the engine. */
  notes: z.array(z.string()).optional(),
  weights: WeightsSchema,
  techFit: z.object({
    maxPoints: z.number().positive(),
    titleOnlyNote: z.string().min(1),
    noMatchNote: z.string().min(1),
    skills: z.array(SkillSchema).min(1),
  }),
  roleType: z.object({
    maxPoints: z.number().positive(),
    matchPostingTextWhenTitleUnmatched: z.boolean(),
    unmatched: BucketSchema,
    notes: z.string().optional(),
    classes: z.array(RoleClassSchema).min(1),
  }),
  companyTier: z.object({
    maxPoints: z.number().positive(),
    faangPlusTier: z.number().int().min(1),
    defaultTier: z.number().int().min(1),
    unknownTierFraction: FractionSchema,
    tiers: z
      .array(
        z.object({
          tier: z.number().int().min(1),
          fraction: FractionSchema,
          label: z.string().min(1),
        }),
      )
      .min(1),
  }),
  location: z.object({
    maxPoints: z.number().positive(),
    usCountryCodes: z.array(z.string().min(1)).min(1),
    remote: BucketSchema,
    homeMetro: PatternBucketSchema,
    hubs: PatternBucketSchema,
    restOfUs: BucketSchema,
    nonUs: BucketSchema,
    unknown: BucketSchema,
  }),
  freshness: z.object({
    maxPoints: z.number().positive(),
    halfLifeDays: z.number().positive(),
    missingPostedAtFraction: FractionSchema,
    missingPostedAtLabel: z.string().min(1),
  }),
  deadlineUrgency: z.object({
    maxPoints: z.number().positive(),
    windowDays: z.number().positive(),
    inWindowFraction: FractionSchema,
    outsideWindowFraction: FractionSchema,
    pastFraction: FractionSchema,
    missingFraction: FractionSchema,
  }),
  pay: z
    .object({
      maxPoints: z.number().positive(),
      /** Dollars per hour that earn nothing, and that earn the full points; a straight line between. */
      hourlyAtZero: z.number().min(0),
      hourlyAtFull: z.number().positive(),
      /** A posting whose stated pay never reaches this is ruled out. */
      ruledOutBelow: z.number().positive().optional(),
      /** How the breakdown says it: "$45/hr" or "$95,000 a year". */
      shownPer: z.enum(["hour", "year"]).optional(),
      missingFraction: FractionSchema,
      missingLabel: z.string().min(1),
    })
    .refine((p) => p.hourlyAtFull > p.hourlyAtZero, { message: "hourlyAtFull must be above hourlyAtZero" }),
  /** How much experience a role asks for. Left out where it doesn't apply. */
  experience: z
    .object({
      maxPoints: z.number().positive(),
      /** A title that says it's for new graduates settles it, whatever the posting's years say. */
      newGradPatterns: PatternsSchema,
      newGradLabel: z.string().min(1),
      /** Years asked for, up to and including `upTo`; the first entry that covers them wins. */
      years: z.array(z.object({ upTo: z.number().int().min(0), fraction: FractionSchema })).min(1),
      /** This many years or more rules the role out. */
      ruledOutFrom: z.number().int().min(1),
      missingFraction: FractionSchema,
      missingLabel: z.string().min(1),
    })
    .optional(),
  /** When an internship runs. Left out where it doesn't apply. */
  term: z
    .object({
      maxPoints: z.number().positive(),
      /** The first term of any use. A posting that names only earlier ones is ruled out. */
      from: z.string().refine(isTerm, { message: 'not a term like "Fall 2027"' }),
      missingFraction: FractionSchema,
      missingLabel: z.string().min(1),
    })
    .optional(),
  disqualifiers: z.object({
    advancedDegrees: z.object({
      reasonPrefix: z.string().optional(),
      bachelorsExempt: z.boolean(),
      bachelorsExemptNote: z.string().optional(),
      bachelorPatterns: PatternsSchema,
      mastersNote: z.string().optional(),
      /** Set when postings that accept master's students are open to the user too. */
      mastersPatterns: PatternsSchema.optional(),
      degrees: z
        .array(
          z.object({
            id: z.string().min(1),
            reason: z.string().min(1),
            patterns: PatternsSchema,
          }),
        )
        .min(1),
      textPatterns: z.array(
        z.object({ pattern: PatternSchema, reason: z.string().min(1) }),
      ),
      textExemptPatterns: z.array(PatternSchema),
    }),
    titleLevel: z.object({
      notes: z.string().optional(),
      /** A title matching any of these is open to undergrads; no rule applies. */
      exemptPatterns: z.array(PatternSchema),
      rules: z.array(
        z.object({
          id: z.string().min(1),
          reason: z.string().min(1),
          patterns: PatternsSchema,
          /** A title matching any of these escapes this rule only. */
          exemptPatterns: PatternsSchema.optional(),
        }),
      ),
    }),
    workAuthorization: z.object({
      reason: z.string().min(1),
      remoteExempt: z.boolean(),
      blockedCountries: z.array(z.string().min(1)),
    }),
    closed: z.object({ reason: z.string().min(1) }),
  }),
  thresholds: z.object({
    detailFetchMin: z.number().min(0).max(100),
    llmMin: z.number().min(0).max(100),
  }),
  llm: z.object({
    enabled: z.boolean(),
    model: z.string().min(1),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
    /** Who the score is for, one statement per line; `@private` stands for the side's own private lines. See candidateLines. */
    candidate: z.array(z.string().trim().min(1)).min(1),
    maxAdjustment: z.number().int().min(0),
    maxPostingTextChars: z.number().int().positive(),
    maxRationaleChars: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
  }),
});

export type ScoringConfig = z.infer<typeof ScoringConfigSchema>;
export type ComponentName = keyof z.infer<typeof WeightsSchema>;

/** The weighted components, in breakdown order. */
export const COMPONENT_NAMES = [
  "techFit",
  "roleType",
  "companyTier",
  "location",
  "freshness",
  "deadlineUrgency",
  "pay",
  "experience",
  "term",
] as const satisfies readonly ComponentName[];

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

const DEFAULT_RELATIVE_PATH = path.join("config", "scoring.json");

function resolveConfigPath(): string {
  const override = process.env.SCORING_CONFIG_PATH;
  if (override && override.trim() !== "") return path.resolve(override);
  // In containers the file is volume-mounted at <workdir>/config/scoring.json.
  return path.resolve(process.cwd(), DEFAULT_RELATIVE_PATH);
}

/**
 * `<repo>/config/scoring.json`, or `SCORING_CONFIG_PATH` when set. Resolved at
 * module load for callers that just want to show the path; `loadScoringConfig`
 * re-resolves on every call so a late env change still takes effect.
 */
export const SCORING_CONFIG_PATH: string = resolveConfigPath();

/** Kept beside scoring.json, out of git: what Claude should know about the user but the public repo shouldn't. */
const PRIVATE_CANDIDATE_FILE = "candidate.private.txt";
const MAX_PRIVATE_CANDIDATE_CHARS = 2000;
/** In `llm.candidate`, where the side's own private lines go. */
const PRIVATE_LINES = "@private";

/** The private lines: one side's own, and the ones both sides get. */
export type PrivateCandidate = Record<Track | "both", string[]>;

/**
 * The private lines about the candidate, all empty when there is no such file.
 * Lines under an `[INTERNSHIP]` or `[FULL_TIME]` heading are for that side
 * only; the ones above any heading are for both.
 */
export function loadPrivateCandidate(
  readFile: (filePath: string) => string = (filePath) => readFileSync(filePath, "utf8"),
): PrivateCandidate {
  const lines: PrivateCandidate = { both: [], INTERNSHIP: [], FULL_TIME: [] };
  const filePath = path.join(path.dirname(resolveConfigPath()), PRIVATE_CANDIDATE_FILE);
  let text: string;
  try {
    text = readFile(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return lines;
    throw err;
  }
  let side: keyof PrivateCandidate = "both";
  for (const line of text.slice(0, MAX_PRIVATE_CANDIDATE_CHARS).split("\n").map((raw) => raw.trim())) {
    if (line === "" || line.startsWith("#")) continue;
    const heading = /^\[(.+)\]$/.exec(line)?.[1];
    if (heading === undefined) {
      lines[side].push(line);
      continue;
    }
    const track = TRACKS.find((t) => t === heading);
    if (!track) throw new ScoringConfigError(filePath, `no such track as ${heading} (use ${TRACKS.join(", ")})`);
    side = track;
  }
  return lines;
}

/**
 * Everything Claude is told about the candidate for one side: the config's
 * lines, with the side's private ones where `@private` stands (last if it
 * doesn't), then the private ones for both.
 */
export function candidateLines(shared: readonly string[], own: PrivateCandidate, track: Track): string[] {
  const at = shared.indexOf(PRIVATE_LINES);
  const [before, after] = at === -1 ? [shared, []] : [shared.slice(0, at), shared.slice(at + 1)];
  return [...before, ...own[track], ...after, ...own.both];
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/**
 * Deterministic JSON: object keys sorted, array order preserved (arrays are
 * meaningful here — role-class order encodes specificity). Two files that
 * differ only in key order or whitespace hash identically.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(",")}}`;
}

export function hashScoringConfig(config: unknown): string {
  return createHash("sha256").update(stableStringify(config), "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Tracks
// ---------------------------------------------------------------------------

/**
 * One track's settings laid over the shared ones: objects merge key by key,
 * lists and plain values replace, and null takes a shared setting away.
 */
function overlay(shared: unknown, own: unknown): unknown {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(shared) || !isObject(own)) return own;
  const out: Record<string, unknown> = { ...shared };
  for (const [key, value] of Object.entries(own)) {
    if (value === null) delete out[key];
    else out[key] = key in out ? overlay(out[key], value) : value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export class ScoringConfigError extends Error {
  readonly path: string;
  constructor(configPath: string, detail: string, options?: { cause?: unknown }) {
    super(`Invalid scoring config at ${configPath}: ${detail}`, options);
    this.name = "ScoringConfigError";
    this.path = configPath;
  }
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
}

export interface LoadedConfig {
  /** Each track's complete settings: the shared ones, with `tracks.<TRACK>` laid over them. */
  configs: Record<Track, ScoringConfig>;
  /** The shared settings, which are the internship side's. */
  config: ScoringConfig;
  hash: string;
}

/**
 * Read, validate and hash the scoring config. Called on every scoring run —
 * there is no module-level cache on purpose.
 *
 * @param readFile injectable reader (defaults to `fs.readFileSync(path, "utf8")`).
 * @throws {ScoringConfigError} when the file is missing, unparseable, or fails
 *         validation. The message always names the path and the Zod issue.
 */
export function loadScoringConfig(
  readFile: (filePath: string) => string = (filePath) => readFileSync(filePath, "utf8"),
): LoadedConfig {
  const configPath = resolveConfigPath();

  let text: string;
  try {
    text = readFile(configPath);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new ScoringConfigError(configPath, `could not read file (${detail})`, { cause });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new ScoringConfigError(configPath, `not valid JSON (${detail})`, { cause });
  }

  const overrides = (parsedJson as { tracks?: Partial<Record<Track, unknown>> } | null)?.tracks ?? {};
  // Zod drops keys it doesn't know, so a misspelled track would quietly score by the shared settings.
  const unknown = Object.keys(overrides).filter((key) => !key.startsWith("_") && !TRACKS.some((t) => t === key));
  if (unknown.length > 0) {
    throw new ScoringConfigError(configPath, `tracks: no such track as ${unknown.join(", ")} (use ${TRACKS.join(", ")})`);
  }
  const configs = {} as Record<Track, ScoringConfig>;
  for (const track of TRACKS) {
    const own = overrides[track];
    // Validated whole, after the overlay: a bad override fails here, by name.
    const result = ScoringConfigSchema.safeParse(own === undefined ? parsedJson : overlay(parsedJson, own));
    if (!result.success) {
      const where = own === undefined ? "" : `tracks.${track}: `;
      throw new ScoringConfigError(configPath, `${where}${formatIssues(result.error)}`, { cause: result.error });
    }
    configs[track] = result.data;
  }

  // Hash the validated configs so cosmetic edits (key order, whitespace,
  // comment-ish "notes" reordering is still content, so it still counts) do not
  // trigger a pointless rescore.
  return { configs, config: configs.INTERNSHIP, hash: hashScoringConfig(configs) };
}
