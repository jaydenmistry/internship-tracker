/**
 * Stage 1 of scoring: pure, deterministic, entirely config-driven.
 *
 * `(listing, config, now) → { ruleScore, breakdown, disqualified, reasons }`,
 * where `config` is the settings of the listing's own track (LoadedConfig.configs).
 * No I/O, no Prisma, no `Date.now()` — `now` is always a parameter so tests are
 * stable. Every weight, keyword, ranking, tier and bucket comes from
 * `config/scoring.json`; nothing scoring-related is hardcoded here.
 */

import { deriveCountries } from "@/lib/ingestion/countries";
import { postingTerms, startsBefore } from "@/lib/ingestion/terms";
import { COMPONENT_NAMES, type ComponentName, type ScoringConfig } from "@/lib/scoring/config";
import { parseExperience, type Experience } from "@/lib/scoring/experience";
import { parsePay, type Pay } from "@/lib/scoring/pay";

/**
 * Bump whenever a change here would produce different scores for unchanged
 * input. Stored scores are keyed on config-hash + this version, so a logic
 * change triggers a rescore on the next pass instead of leaving every listing
 * on its old score. (Forgetting to bump is not fatal — the time-based
 * staleness window in rescore.ts re-scores everything within a day anyway.)
 */
export const SCORING_ENGINE_VERSION = 8;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ScoringInput {
  title: string;
  category: string | null;
  postingText: string | null;
  locations: string[];
  countries: string[];
  remote: boolean;
  degrees: string[];
  sponsorship: string | null;
  /** Pay as the source gives it, e.g. "$58-$70/hr". */
  salary: string | null;
  postedAt: Date | null;
  deadline: Date | null;
  likelyClosed: boolean;
  terms: string[];
  company: {
    name: string;
    faangPlus: boolean;
    tierOverride: number | null;
    /** Claude's 1–5 rating of the company for a software engineer, and why (lib/scoring/company.ts). */
    sweTier: number | null;
    sweTierNote: string | null;
  };
}

/**
 * Declared as a type alias, not an interface, on purpose: the breakdown is
 * persisted to a Prisma `Json` column, and only type aliases get the implicit
 * index signature that `Prisma.InputJsonValue` requires. An interface here
 * forces every caller to cast.
 */
export type ComponentScore = {
  points: number;
  max: number;
  evidence: string[];
};

export interface ScoreResult {
  /** Integer 0–100. Forced to 0 when `disqualified`, breakdown kept intact. */
  ruleScore: number;
  /**
   * The same weighted score with techFit EXCLUDED from the denominator, rather
   * than counted as zero. Used to decide which postings are worth fetching: a
   * listing must not be judged on the very data the fetch exists to collect.
   * Without this the pipeline deadlocks — no text means techFit 0, which keeps
   * the score under the gate, which prevents the fetch that would supply text.
   * The term is left out for the same reason: often only the posting names it.
   */
  gateScore: number;
  breakdown: Record<string, ComponentScore>;
  disqualified: boolean;
  disqualifyReasons: string[];
  /** Pay as dollars per hour, and years of experience required, as read above; null when not stated. */
  payHourly: number | null;
  minYears: number | null;
}

// ---------------------------------------------------------------------------
// Small helpers (pure)
// ---------------------------------------------------------------------------

const MS_PER_DAY = 86_400_000;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Compiled-pattern cache. Scoring ~2,800 listings against ~200 config patterns
 * otherwise recompiles the same sources hundreds of thousands of times. Purity
 * is unaffected: the regexes carry no /g flag and therefore no `lastIndex`
 * state, and the cache is keyed on the exact source string.
 */
const regexCache = new Map<string, RegExp>();

function compile(source: string): RegExp {
  let re = regexCache.get(source);
  if (re === undefined) {
    re = new RegExp(source, "i");
    regexCache.set(source, re);
  }
  return re;
}

/** First substring of `text` matched by any pattern, else null. */
function firstMatch(text: string, patterns: readonly string[]): string | null {
  for (const source of patterns) {
    const m = compile(source).exec(text);
    if (m) return m[0];
  }
  return null;
}

function matchesAny(text: string, patterns: readonly string[]): boolean {
  return firstMatch(text, patterns) !== null;
}

function quote(matched: string): string {
  return `"${matched.trim()}"`;
}

function component(points: number, max: number, evidence: string[]): ComponentScore {
  return { points: roundTo(points, 2), max: roundTo(max, 2), evidence };
}

/**
 * Split into sentence-ish chunks so an exemption only covers its own sentence.
 * A sentence break needs a capital-ish start after the period, so degree
 * abbreviations ("Ph.D. degree is required") stay in one piece. Bullet glyphs
 * — including the hyphen and asterisk bullets ATS text is full of — break a
 * chunk too, so a requirements list with no newlines does not read as one
 * sentence.
 */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])|\n+|(?:^|\s)[•‧·*+]\s*|(?:^|\s)[-–—]\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function scoreTechFit(input: ScoringInput, config: ScoringConfig): ComponentScore {
  const cfg = config.techFit;
  const usingPostingText = input.postingText !== null && input.postingText.trim() !== "";
  const haystack = usingPostingText
    ? (input.postingText as string)
    : [input.title, input.category ?? ""].join(" ");

  const evidence: string[] = [];
  let raw = 0;
  for (const skill of cfg.skills) {
    const matched = firstMatch(haystack, skill.patterns);
    if (matched === null) continue;
    raw += skill.points;
    evidence.push(`${skill.label} (${quote(matched)})`);
  }

  if (evidence.length === 0) evidence.push(cfg.noMatchNote);
  // Thin-signal listings are expected: most sources give a title and nothing else.
  if (!usingPostingText) evidence.push(cfg.titleOnlyNote);

  return component(Math.min(raw, cfg.maxPoints), cfg.maxPoints, evidence);
}

function scoreRoleType(input: ScoringInput, config: ScoringConfig): ComponentScore {
  const cfg = config.roleType;
  const titleText = [input.title, input.category ?? ""].join(" ");

  // Classes are ordered by specificity; first match wins.
  for (const klass of cfg.classes) {
    const matched = firstMatch(titleText, klass.patterns);
    if (matched === null) continue;
    return component(klass.fraction * cfg.maxPoints, cfg.maxPoints, [
      `${klass.label} (title/category matched ${quote(matched)})`,
    ]);
  }

  if (cfg.matchPostingTextWhenTitleUnmatched && input.postingText) {
    for (const klass of cfg.classes) {
      const matched = firstMatch(input.postingText, klass.patterns);
      if (matched === null) continue;
      return component(klass.fraction * cfg.maxPoints, cfg.maxPoints, [
        `${klass.label} (posting text matched ${quote(matched)})`,
      ]);
    }
  }

  return component(cfg.unmatched.fraction * cfg.maxPoints, cfg.maxPoints, [cfg.unmatched.label]);
}

function scoreCompanyTier(input: ScoringInput, config: ScoringConfig): ComponentScore {
  const cfg = config.companyTier;
  const { faangPlus, tierOverride, sweTier, sweTierNote } = input.company;

  let tier: number;
  let source: string;
  if (tierOverride !== null) {
    tier = tierOverride;
    source = "manual tier override";
  } else if (sweTier !== null) {
    tier = sweTier;
    source = `rated by Claude${sweTierNote ? `: ${sweTierNote}` : ""}`;
  } else if (faangPlus) {
    tier = cfg.faangPlusTier;
    source = "FAANG+ flag";
  } else {
    tier = cfg.defaultTier;
    source = "default tier";
  }

  const entry = cfg.tiers.find((t) => t.tier === tier);
  if (!entry) {
    return component(cfg.unknownTierFraction * cfg.maxPoints, cfg.maxPoints, [
      `tier ${tier} not defined in config (${source})`,
    ]);
  }
  return component(entry.fraction * cfg.maxPoints, cfg.maxPoints, [`${entry.label} — ${source}`]);
}

function scoreLocation(input: ScoringInput, config: ScoringConfig): ComponentScore {
  const cfg = config.location;
  const usCodes = new Set(cfg.usCountryCodes.map((c) => c.toUpperCase()));
  const countries = input.countries.map((c) => c.toUpperCase());
  const hasUs = countries.some((c) => usCodes.has(c));
  const unknownCountry = countries.length === 0;

  const candidates: Array<{ fraction: number; evidence: string }> = [];

  // Some sources only say it in the place's name: "Remote in USA".
  const remote =
    (input.remote && (hasUs || unknownCountry)) ||
    input.locations.some((l) => /\bremote\b/i.test(l) && deriveCountries([l], true).some((c) => usCodes.has(c)));
  if (remote) {
    candidates.push({ fraction: cfg.remote.fraction, evidence: cfg.remote.label });
  }

  for (const loc of input.locations) {
    const home = firstMatch(loc, cfg.homeMetro.patterns);
    if (home !== null) {
      candidates.push({ fraction: cfg.homeMetro.fraction, evidence: `${cfg.homeMetro.label} — ${loc}` });
      continue;
    }
    const hub = firstMatch(loc, cfg.hubs.patterns);
    if (hub !== null) {
      candidates.push({ fraction: cfg.hubs.fraction, evidence: `${cfg.hubs.label} — ${loc}` });
      continue;
    }
    if (hasUs || unknownCountry) {
      candidates.push({ fraction: cfg.restOfUs.fraction, evidence: `${cfg.restOfUs.label} — ${loc}` });
    } else {
      candidates.push({ fraction: cfg.nonUs.fraction, evidence: `${cfg.nonUs.label} — ${loc}` });
    }
  }

  if (candidates.length === 0) {
    return component(cfg.unknown.fraction * cfg.maxPoints, cfg.maxPoints, [cfg.unknown.label]);
  }

  let best = candidates[0];
  for (const candidate of candidates) {
    if (candidate.fraction > best.fraction) best = candidate;
  }
  return component(best.fraction * cfg.maxPoints, cfg.maxPoints, [best.evidence]);
}

function scoreFreshness(input: ScoringInput, config: ScoringConfig, now: Date): ComponentScore {
  const cfg = config.freshness;
  if (input.postedAt === null) {
    return component(cfg.missingPostedAtFraction * cfg.maxPoints, cfg.maxPoints, [
      cfg.missingPostedAtLabel,
    ]);
  }
  const ageDays = Math.max(0, (now.getTime() - input.postedAt.getTime()) / MS_PER_DAY);
  const fraction = Math.pow(0.5, ageDays / cfg.halfLifeDays);
  return component(fraction * cfg.maxPoints, cfg.maxPoints, [
    `posted ${roundTo(ageDays, 1)}d ago (half-life ${cfg.halfLifeDays}d)`,
  ]);
}

function scoreDeadlineUrgency(
  input: ScoringInput,
  config: ScoringConfig,
  now: Date,
): ComponentScore {
  const cfg = config.deadlineUrgency;
  if (input.deadline === null) {
    return component(cfg.missingFraction * cfg.maxPoints, cfg.maxPoints, ["no deadline given"]);
  }
  const daysLeft = (input.deadline.getTime() - now.getTime()) / MS_PER_DAY;
  if (daysLeft < 0) {
    // A past deadline is not urgency; closed-ness is the disqualifier's job.
    return component(cfg.pastFraction * cfg.maxPoints, cfg.maxPoints, [
      `deadline passed ${roundTo(-daysLeft, 1)}d ago`,
    ]);
  }
  if (daysLeft <= cfg.windowDays) {
    return component(cfg.inWindowFraction * cfg.maxPoints, cfg.maxPoints, [
      `closes in ${roundTo(daysLeft, 1)}d (within ${cfg.windowDays}d window)`,
    ]);
  }
  return component(cfg.outsideWindowFraction * cfg.maxPoints, cfg.maxPoints, [
    `closes in ${roundTo(daysLeft, 1)}d (outside ${cfg.windowDays}d window)`,
  ]);
}

const WORK_HOURS_PER_YEAR = 2080;

/** "$45/hr" or "$95,000 a year", whichever the track's config asks for. */
function payText(hourly: number, cfg: ScoringConfig["pay"]): string {
  if (cfg.shownPer !== "year") return `$${Math.round(hourly)}/hr`;
  return `$${(Math.round((hourly * WORK_HOURS_PER_YEAR) / 1000) * 1000).toLocaleString("en-US")} a year`;
}

/** By the top of the range, so a posting is out only when no offer it could make is enough. */
function payReason(pay: Pay | null, config: ScoringConfig): string | null {
  const floor = config.pay.ruledOutBelow;
  return floor !== undefined && pay !== null && pay.highest < floor ? `pays under ${payText(floor, config.pay)}` : null;
}

function scorePay(pay: Pay | null, config: ScoringConfig): ComponentScore {
  const cfg = config.pay;
  if (pay === null) {
    return component(cfg.missingFraction * cfg.maxPoints, cfg.maxPoints, [cfg.missingLabel]);
  }
  const fraction = (pay.hourly - cfg.hourlyAtZero) / (cfg.hourlyAtFull - cfg.hourlyAtZero);
  return component(Math.max(0, Math.min(1, fraction)) * cfg.maxPoints, cfg.maxPoints, [
    `about ${payText(pay.hourly, cfg)} (${quote(pay.matched)})`,
  ]);
}

/** A title that says new grad settles it: such a posting's "3 years" is usually coursework, or a typo. */
function newGradTitle(input: ScoringInput, cfg: NonNullable<ScoringConfig["experience"]>): string | null {
  return firstMatch(input.title, cfg.newGradPatterns);
}

function scoreExperience(
  input: ScoringInput,
  experience: Experience | null,
  cfg: NonNullable<ScoringConfig["experience"]>,
): ComponentScore {
  const newGrad = newGradTitle(input, cfg);
  if (newGrad !== null) return component(cfg.maxPoints, cfg.maxPoints, [`${cfg.newGradLabel} (${quote(newGrad)})`]);
  if (experience === null) {
    return component(cfg.missingFraction * cfg.maxPoints, cfg.maxPoints, [cfg.missingLabel]);
  }
  const band = cfg.years.find((y) => experience.years <= y.upTo);
  return component((band?.fraction ?? 0) * cfg.maxPoints, cfg.maxPoints, [`asks for ${quote(experience.matched)}`]);
}

/** The posting's terms that are still of use; one we can't read counts, since it isn't known to be over. */
const openTerms = (terms: readonly string[], cfg: NonNullable<ScoringConfig["term"]>): string[] =>
  terms.filter((t) => !startsBefore(t, cfg.from));

function scoreTerm(terms: readonly string[], cfg: NonNullable<ScoringConfig["term"]>): ComponentScore {
  if (terms.length === 0) {
    return component(cfg.missingFraction * cfg.maxPoints, cfg.maxPoints, [cfg.missingLabel]);
  }
  const open = openTerms(terms, cfg);
  return open.length > 0
    ? component(cfg.maxPoints, cfg.maxPoints, [`open for ${open.join(", ")}`])
    : component(0, cfg.maxPoints, [`only for ${terms.join(", ")}`]);
}

// ---------------------------------------------------------------------------
// Disqualifiers
// ---------------------------------------------------------------------------

/**
 * PhD, MBA and new-grad roles (for full-time, senior ones instead), read from
 * the title alone. Kept apart from
 * `advancedDegreeReasons` on purpose: sources tag graduate roles with degrees
 * ["Bachelor's"] — the degree you must already hold — so that function's
 * bachelor exemption would wave them through. Here only the title itself can
 * exempt a listing ("BS/MS/PhD", "MS/PhD").
 */
function titleLevelReasons(input: ScoringInput, config: ScoringConfig): string[] {
  const cfg = config.disqualifiers.titleLevel;
  if (matchesAny(input.title, cfg.exemptPatterns)) return [];
  const reasons: string[] = [];
  for (const rule of cfg.rules) {
    if (rule.exemptPatterns && matchesAny(input.title, rule.exemptPatterns)) continue;
    if (matchesAny(input.title, rule.patterns) && !reasons.includes(rule.reason)) {
      reasons.push(rule.reason);
    }
  }
  return reasons;
}

function experienceReason(
  input: ScoringInput,
  experience: Experience | null,
  config: ScoringConfig,
): string | null {
  const cfg = config.experience;
  if (!cfg || experience === null || experience.years < cfg.ruledOutFrom) return null;
  return newGradTitle(input, cfg) === null ? `asks for ${experience.years}+ years of experience` : null;
}

function termReason(terms: readonly string[], config: ScoringConfig): string | null {
  const cfg = config.term;
  return cfg && terms.length > 0 && openTerms(terms, cfg).length === 0 ? `only for ${terms.join(", ")}` : null;
}

function advancedDegreeReasons(input: ScoringInput, config: ScoringConfig): string[] {
  const cfg = config.disqualifiers.advancedDegrees;
  const reasons: string[] = [];

  // 1. Structured degrees[]. Sources list the degrees a posting ACCEPTS, so an
  //    entry the user has (or is about to start) means they qualify — not a
  //    disqualifier.
  const open = [...(cfg.bachelorsExempt ? cfg.bachelorPatterns : []), ...(cfg.mastersPatterns ?? [])];
  if (input.degrees.some((d) => matchesAny(d, open))) {
    // Structured source data saying so outranks any regex over prose, so the
    // posting-text pass below is skipped entirely too.
    return reasons;
  }

  for (const degree of input.degrees) {
    for (const rule of cfg.degrees) {
      if (matchesAny(degree, rule.patterns) && !reasons.includes(rule.reason)) {
        reasons.push(rule.reason);
      }
    }
  }

  // 2. Posting text, evaluated sentence by sentence so an exemption
  //    ("Bachelor's or Master's degree") only covers its own sentence.
  if (input.postingText) {
    for (const sentence of sentences(input.postingText)) {
      if (matchesAny(sentence, cfg.textExemptPatterns)) continue;
      for (const rule of cfg.textPatterns) {
        if (new RegExp(rule.pattern, "i").test(sentence) && !reasons.includes(rule.reason)) {
          reasons.push(rule.reason);
        }
      }
    }
  }

  return reasons;
}

function workAuthorizationReason(input: ScoringInput, config: ScoringConfig): string | null {
  const cfg = config.disqualifiers.workAuthorization;
  if (input.countries.length === 0) return null;
  if (cfg.remoteExempt && input.remote) return null;
  const blocked = new Set(cfg.blockedCountries.map((c) => c.toUpperCase()));
  const allBlocked = input.countries.every((c) => blocked.has(c.toUpperCase()));
  return allBlocked ? cfg.reason : null;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Score one listing. Disqualified listings keep their full breakdown (hiding
 * them is a UI toggle) but get `ruleScore` 0.
 *
 * ruleScore = round(100 × Σ(weightᵢ × pointsᵢ/maxᵢ) / Σ weightᵢ).
 * A weight missing from the config counts as 0.
 */
export function scoreListing(
  input: ScoringInput,
  config: ScoringConfig,
  now: Date,
): ScoreResult {
  const pay = parsePay(input.salary, input.postingText);
  const experience = config.experience ? parseExperience(input.postingText) : null;
  const terms = config.term ? postingTerms(input) : [];
  const breakdown: Partial<Record<ComponentName, ComponentScore>> = {
    techFit: scoreTechFit(input, config),
    roleType: scoreRoleType(input, config),
    companyTier: scoreCompanyTier(input, config),
    location: scoreLocation(input, config),
    freshness: scoreFreshness(input, config, now),
    deadlineUrgency: scoreDeadlineUrgency(input, config, now),
    pay: scorePay(pay, config),
    ...(config.experience ? { experience: scoreExperience(input, experience, config.experience) } : {}),
    ...(config.term ? { term: scoreTerm(terms, config.term) } : {}),
  };

  const disqualifyReasons: string[] = [
    ...advancedDegreeReasons(input, config),
    ...titleLevelReasons(input, config),
  ];
  const yearsReason = experienceReason(input, experience, config);
  if (yearsReason) disqualifyReasons.push(yearsReason);
  const tooLittle = payReason(pay, config);
  if (tooLittle) disqualifyReasons.push(tooLittle);
  const tooEarly = termReason(terms, config);
  if (tooEarly) disqualifyReasons.push(tooEarly);
  const authReason = workAuthorizationReason(input, config);
  if (authReason) disqualifyReasons.push(authReason);
  if (input.likelyClosed) disqualifyReasons.push(config.disqualifiers.closed.reason);

  let weightSum = 0;
  let weighted = 0;
  // Same sum with techFit and the term left out entirely — not scored 0, but
  // excluded from the denominator. See gateScore above.
  let gateWeightSum = 0;
  let gateWeighted = 0;
  for (const name of COMPONENT_NAMES) {
    const weight = config.weights[name] ?? 0;
    const scored = breakdown[name];
    if (weight <= 0 || !scored) continue;
    const { points, max } = scored;
    const fraction = max > 0 ? points / max : 0;
    weightSum += weight;
    weighted += weight * fraction;
    if (name !== "techFit" && name !== "term") {
      gateWeightSum += weight;
      gateWeighted += weight * fraction;
    }
  }

  const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
  const disqualified = disqualifyReasons.length > 0;
  const normalized = weightSum > 0 ? (100 * weighted) / weightSum : 0;
  const gateNormalized = gateWeightSum > 0 ? (100 * gateWeighted) / gateWeightSum : 0;

  return {
    ruleScore: disqualified ? 0 : clamp(normalized),
    gateScore: disqualified ? 0 : clamp(gateNormalized),
    breakdown,
    disqualified,
    disqualifyReasons,
    payHourly: pay?.hourly ?? null,
    minYears: experience?.years ?? null,
  };
}
