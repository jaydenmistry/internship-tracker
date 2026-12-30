import { describe, expect, it } from "vitest";
import { isForAnotherTerm, isTerm, isWantedTerm, postingTerms, startsBefore, termsFromTitle } from "@/lib/ingestion/terms";

describe("termsFromTitle", () => {
  it.each([
    ["SWE Intern - Summer '27", ["Summer 2027"]],
    ["Intern, Fall ’27", ["Fall 2027"]],
    ["Intern (Autumn 2026)", ["Fall 2026"]],
    // ByteDance and TikTok put the year first.
    ["Site Reliability Engineer Intern (Data Infra) - 2027 Fall", ["Fall 2027"]],
    ["2027 Spring/Summer Intern, Memory", ["Spring 2027", "Summer 2027"]],
    ["Test Intern (Spring / Summer / Fall 2027)", ["Spring 2027", "Summer 2027", "Fall 2027"]],
    ["Co-Op/Intern (Summer & Fall 2027)", ["Summer 2027", "Fall 2027"]],
    ["Intern (Fall 2027, Spring/Summer 2028)", ["Fall 2027", "Spring 2028", "Summer 2028"]],
    ["Investment Intern - Summer 2027 & 2028", ["Summer 2027", "Summer 2028"]],
    ["Intern, Fall 2026 Spring 2027", ["Fall 2026", "Spring 2027"]],
    ["Co-op, 2026 Fall - 2027 Spring", ["Fall 2026", "Spring 2027"]],
    ["Avionics Engineer - Summer Internship 2027", ["Summer 2027"]],
    ["Summer Research Program Intern 2027, AI", ["Summer 2027"]],
    ["Hardware Engineer (Summer Co-Op 2027)", ["Summer 2027"]],
    ["Fall Intern/Co-op - 2027", ["Fall 2027"]],
    ["Data Intern, Winter 2027-28", ["Winter 2027", "Winter 2028"]],
    // "/" gives a choice of months; a range starts in its first.
    ["Software Engineering Intern (May/September 2027)", ["May 2027", "September 2027"]],
    ["Software Engineering Intern (January 2027/August 2027)", ["January 2027", "August 2027"]],
    ["Software Engineering Intern (May/June - December 2027)", ["May 2027", "June 2027"]],
    ["Software Engineering Intern (April 2027 - September 2027)", ["April 2027"]],
    ["Co-op Spring Opportunities (Jan-Jun 2027)", ["January 2027"]],
    ["2027 June Co-op - Electrical Engineering", ["June 2027"]],
  ])("reads %s", (title, terms) => {
    expect(termsFromTitle(title)).toEqual(terms);
  });

  it.each([
    "Software Engineer Intern",
    "2027 Software Engineer Intern",
    // A season without its year could be any.
    "Summer Intern - Security",
    "Summer 10-Week Software Engineering Internship",
    "Summer 24 Week Internship",
    // Neither a term: the framework, the town, and when you graduate.
    "2027 Spring Boot Developer Intern",
    "Software Intern - Spring, TX 2027",
    "Undergrad Software Engineering Intern (Grad Year: Winter 2027)",
    "Software Engineer Intern (Graduating December 2028 - June 2029)",
    "Summer Internship - 2028 Graduates",
  ])("finds none in %s", (title) => {
    expect(termsFromTitle(title)).toEqual([]);
  });

  it("takes the year of the internship over the year of its graduates", () => {
    expect(termsFromTitle("SWE Intern, Summer 2027 - 2028 Grads")).toEqual(["Summer 2027"]);
    expect(termsFromTitle("Summer 2027 Graduate Engineer Internship")).toEqual(["Summer 2027"]);
  });

  it("stays quick on a title no one would write", () => {
    const start = performance.now();
    for (const part of ["summer/", "may/", "2027 ", "summer intern "]) termsFromTitle(part.repeat(20_000));
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("postingTerms", () => {
  it("puts the source's terms and the title's together", () => {
    expect(postingTerms({ title: "AI Co-op | Fall 2027", terms: ["July 2027"] })).toEqual(["July 2027", "Fall 2027"]);
    expect(postingTerms({ title: "SWE Intern, Summer 2027", terms: ["Summer 2027"] })).toEqual(["Summer 2027"]);
  });

  it("drops N/A, blanks and repeats", () => {
    expect(postingTerms({ title: "SWE Intern", terms: ["N/A", " Summer 2027 ", "Summer 2027", "n/a", ""] })).toEqual(["Summer 2027"]);
  });
});

describe("comparing terms", () => {
  it("goes by when they start, seasons and months alike", () => {
    for (const early of ["Summer 2027", "July 2027", "Winter 2027", "Fall 2026"]) expect(startsBefore(early, "Fall 2027"), early).toBe(true);
    for (const late of ["Fall 2027", "August 2027", "December 2027", "Winter 2028"]) expect(startsBefore(late, "Fall 2027"), late).toBe(false);
    // Employers call the January start Winter; semester schools call it Spring.
    expect(startsBefore("Winter 2028", "Spring 2028")).toBe(false);
  });

  it("doesn't call one it can't read early", () => {
    expect(isTerm("Year-round")).toBe(false);
    expect(startsBefore("Year-round", "Fall 2027")).toBe(false);
  });
});

describe("which internships the tracker takes in", () => {
  it("keeps Summer 2027 to Spring 2029", () => {
    for (const term of ["Summer 2027", "Fall 2027", "Winter 2028", "Fall 2028", "Spring 2029"]) expect(isWantedTerm(term), term).toBe(true);
    for (const term of ["Spring 2027", "Fall 2026", "Summer 2029", "Year-round"]) expect(isWantedTerm(term), term).toBe(false);
  });

  it("drops a title only when it rules out all of them", () => {
    for (const title of ["SWE Intern (Fall 2026)", "SWE Intern - 2027 Spring", "SWE Intern 2026", "Co-op (Jan-Jun 2027)"]) {
      expect(isForAnotherTerm(title), title).toBe(true);
    }
    for (const title of ["SWE Intern", "SWE Intern 2027", "SWE Intern (Spring/Summer 2027)", "SWE Intern - 2027 Fall", "Co-op (May-Dec 2027)", "Intern (January/May/September 2027)", "Intern (Graduating December 2028 - June 2029)"]) {
      expect(isForAnotherTerm(title), title).toBe(false);
    }
  });
});
