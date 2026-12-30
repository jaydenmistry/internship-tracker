/**
 * Internship terms: which ones a posting names, and which come first. Pure, so
 * the scoring engine and the table use it too.
 */

/**
 * The first and last terms the tracker keeps. A posting that names only terms
 * outside them is dropped; one that names none is kept, because an unknown term
 * isn't a wrong one. Which of these are of any use now is for scoring to say
 * (`term` in config/scoring.json): what it rules out stays in the catalog.
 */
export const FIRST_TERM = "Summer 2027";
export const LAST_TERM = "Spring 2029";

const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

/**
 * The month each season starts in. Winter and spring are the same: "Winter
 * 2028" is what employers call the January start that a semester school calls
 * Spring 2028.
 */
const SEASON_START: Record<string, number> = { winter: 1, spring: 1, summer: 5, fall: 8 };

/** "Fall 2027" and "August 2027" as one number that sorts by date; null for anything else. */
function termStart(term: string): number | null {
  const m = /^\s*([a-z]+)\s+(20\d{2})\s*$/i.exec(term);
  if (!m) return null;
  const word = m[1].toLowerCase();
  const month = SEASON_START[word] ?? MONTHS.indexOf(word) + 1;
  return month === 0 ? null : Number(m[2]) * 12 + month;
}

export const isTerm = (term: string): boolean => termStart(term) !== null;

/** Whether `term` starts before `from`. No for one we can't read: that isn't known. */
export function startsBefore(term: string, from: string): boolean {
  const [start, limit] = [termStart(term), termStart(from)];
  return start !== null && limit !== null && start < limit;
}

export const isWantedTerm = (term: string): boolean =>
  isTerm(term) && !startsBefore(term, FIRST_TERM) && !startsBefore(LAST_TERM, term);

const isWantedYear = (year: string): boolean => year >= FIRST_TERM.slice(-4) && year <= LAST_TERM.slice(-4);

// ---------------------------------------------------------------------------
// Reading titles
// ---------------------------------------------------------------------------

/** Not the Java framework: "2027 Spring Boot Developer Intern". */
const SEASON = String.raw`(?:summer|fall|autumn|winter|spring(?!\s+boot\b))`;
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?`;
/** "Spring/Summer", "Summer & Fall", "Spring - Fall": open for any of them. */
const SEASONS = String.raw`${SEASON}(?:\s*(?:[/&,+–-]|and\b|or\b)\s*${SEASON})*`;
/** "May/September" is one or the other; "May - December" is a range, and starts in May. */
const MONTHS_LIST = String.raw`${MONTH}(?:\s*(?:[/&,+]|and\b|or\b)\s*${MONTH})*`;
const TO = String.raw`\s*(?:[–-]|to\b|through\b)\s*`;
/** What may stand between a season and its year: "Summer Research Internship 2027". */
const ROLE_WORD = String.raw`(?:research|student|semester|term|session|program|analyst|associate|intern(?:ship)?s?|co-?ops?)`;

/** Who can apply isn't when it runs: "(Graduating December 2028 - June 2029)", "Summer Internship - 2028 Graduates". */
const NOT_GRADUATING = String.raw`(?<!\bgrad(?:\s+year|uation|uating)[\w\s:/,.&–-]*)`;
const NOT_GRADUATES = String.raw`(?!\s*grad(?:s|uates|uation|uating)\b)`;
const forms = (...sources: string[]) => sources.map((source) => new RegExp(NOT_GRADUATING + source, "gi"));

/** Tried in order, each on what the ones before it left, so "Fall 2026 Spring 2027" isn't also "2026 Spring". */
const SEASON_FORMS = forms(
  // "Summer 2027", "Fall '27", "Summer 2027 & 2028", "Winter 2027-28". Not the "10" of "Summer 10-Week Internship".
  String.raw`\b(?<name>${SEASONS})\s*['’]?(?<year>20\d{2}|2\d)\b(?!\s*-?\s*(?:weeks?|months?|hours?)\b)${NOT_GRADUATES}(?:\s*[/&–-]\s*(?<later>20\d{2})\b${NOT_GRADUATES}|[/–-](?<short>2\d)\b)?`,
  // "2027 Fall"
  String.raw`\b(?<year>20\d{2})\s+(?<name>${SEASONS})\b`,
  // "Summer Internship 2027", "Fall Intern/Co-op - 2027"
  String.raw`\b(?<name>${SEASONS})(?:[\s/]+${ROLE_WORD})*[\s,(–-]*(?<year>20\d{2})\b${NOT_GRADUATES}`,
);

const MONTH_FORMS = forms(
  // "June 2027", "May/June - December 2027", "April 2027 - September 2027"
  String.raw`\b(?<name>${MONTHS_LIST})(?:${TO}${MONTHS_LIST})?\s*(?<year>20\d{2})\b${NOT_GRADUATES}(?:${TO}${MONTH}\s*20\d{2}\b)?`,
  // "2027 June"
  String.raw`\b(?<year>20\d{2})\s+(?<name>${MONTHS_LIST})`,
);

const capitalized = (word: string): string => word[0].toUpperCase() + word.slice(1).toLowerCase();
const seasonName = (word: string): string => (/^autumn$/i.test(word) ? "Fall" : capitalized(word));
const monthName = (word: string): string => capitalized(MONTHS.find((m) => m.startsWith(word.slice(0, 3).toLowerCase()))!);

/** Titles are untrusted, and these patterns slow down on absurdly long ones. The longest real one is 163. */
const MAX_TITLE_CHARS = 300;

/**
 * "Software Engineer Intern (Summer 2027)" → ["Summer 2027"], and "(May -
 * December 2027)" → ["May 2027"]. A title that names no term, or a season
 * without its year, gives [].
 */
export function termsFromTitle(title: string): string[] {
  const terms = new Set<string>();
  const read = (ways: readonly RegExp[], word: string, nameOf: (word: string) => string) => {
    let rest = title.slice(0, MAX_TITLE_CHARS);
    for (const form of ways) {
      rest = rest.replace(form, (match, ...args) => {
        const found = args.at(-1) as Record<"name" | "year" | "later" | "short", string | undefined>;
        const words = found.name?.match(new RegExp(word, "gi")) ?? [];
        for (const year of [found.year, found.later, found.short]) {
          if (year) for (const w of words) terms.add(`${nameOf(w)} ${year.slice(-2).padStart(4, "20")}`);
        }
        return " ".repeat(match.length);
      });
    }
  };
  read(SEASON_FORMS, SEASON, seasonName);
  read(MONTH_FORMS, MONTH, monthName);
  return [...terms];
}

/**
 * Every term a posting names, in its source or its title. Sources leave out
 * what a title says plainly ("- 2027 Fall"), and now and then give the start
 * month instead of the term.
 */
export function postingTerms(posting: { title: string; terms: readonly string[] }): string[] {
  const named = posting.terms.map((t) => t.trim()).filter((t) => t !== "" && !/^n\/?a$/i.test(t));
  return [...new Set([...named, ...termsFromTitle(posting.title)])];
}

const YEAR_RE = /\b(20\d{2})\b/g;

/**
 * Whether an internship's title rules out every term we track. A title naming
 * terms needs one of ours ("Fall 2026" is out); one naming only a year needs
 * one of those terms' years ("(2026)" is out, "(2027)" isn't).
 */
export function isForAnotherTerm(title: string): boolean {
  const terms = termsFromTitle(title);
  if (terms.length > 0) return !terms.some(isWantedTerm);
  const years = [...title.matchAll(YEAR_RE)].map((m) => m[1]);
  return years.length > 0 && !years.some(isWantedYear);
}
