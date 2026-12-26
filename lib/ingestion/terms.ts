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
