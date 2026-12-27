/**
 * The internship terms the tracker keeps, soonest first. A posting that names
 * only other terms is dropped; one that names none is kept, because an unknown
 * term isn't a wrong one. Winter 2028 is here because employers use it for the
 * January start that a semester school calls Spring 2028.
 */
export const WANTED_TERMS: readonly string[] = [
  "Summer 2027",
  "Fall 2027",
  "Winter 2028",
  "Spring 2028",
  "Summer 2028",
];

const WANTED_YEARS = new Set(WANTED_TERMS.map((term) => term.slice(-4)));

export const isWantedTerm = (term: string): boolean => WANTED_TERMS.includes(term);
export const isWantedYear = (year: string): boolean => WANTED_YEARS.has(year);

/** "Summer 2027", "Fall'27". Not the "10" of "Summer 10-Week Internship". */
const SEASON_RE = /\b(summer|fall|autumn|winter|spring)\s*['’]?(20\d{2}|2\d)\b(?!\s*-?\s*(?:weeks?|months?|hours?)\b)/gi;
const YEAR_RE = /\b(20\d{2})\b/g;

/**
 * "Software Engineer Intern (Summer 2027)" → ["Summer 2027"]. A title naming
 * no season gives [] (the detail selector and scoring treat that as unknown,
 * not wrong).
 */
export function termsFromTitle(title: string): string[] {
  const terms = new Set<string>();
  for (const m of title.matchAll(SEASON_RE)) {
    const season = m[1].toLowerCase() === "autumn" ? "Fall" : m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
    const year = m[2].length === 2 ? `20${m[2]}` : m[2];
    terms.add(`${season} ${year}`);
  }
  return [...terms];
}

/**
 * Whether an internship's title rules out every term we track. A title naming
 * seasons needs one of ours ("Fall 2026" is out); one naming only a year needs
 * one of those terms' years ("(2026)" is out, "(2027)" isn't).
 */
export function isForAnotherTerm(title: string): boolean {
  const terms = termsFromTitle(title);
  if (terms.length > 0) return !terms.some(isWantedTerm);
  const years = [...title.matchAll(YEAR_RE)].map((m) => m[1]);
  return years.length > 0 && !years.some(isWantedYear);
}
