import { describe, expect, it } from "vitest";
import { parseExperience } from "@/lib/scoring/experience";

const years = (text: string) => parseExperience(text)?.years ?? null;

// Phrasings from live new-grad and entry-level postings, December 2026.
describe("parseExperience", () => {
  it.each([
    ["3+ years of professional software engineering experience", 3],
    ["1–3 years of relevant industry experience", 1],
    ["Minimum of 5 years experience", 5],
    ["two (2) years of experience in software development", 2],
    ["At least three years of experience with distributed systems", 3],
    ["3 or more years building production systems", 3],
    ["2+ yrs. experience", 2],
    ["6+ years of full-stack web application development", 6],
    ["1+ years as a software engineer", 1],
    ["1.5–2 years of relevant experience", 1],
    ["0-2 years of experience", 0],
    // A ceiling asks for nothing.
    ["Less than two years of engineering experience", 0],
    ["Two years or less of relevant experience", 0],
    ["Up to 2 years of full-time work experience", 0],
    ["3 years of experience or less", 0],
    ["Not more than 3 years of professional experience", 0],
    ["At most 3 years of experience", 0],
    ["Between 0 and 3 years of experience", 0],
    ["Between 1 and 3 years of experience", 1],
    ["Between three and five years of experience", 3],
  ])("%s → %d", (text, expected) => expect(years(text)).toBe(expected));

  it.each([
    "Bachelor's degree from an accredited 4 year university",
    "Generous equity grant vested over 4 years",
    "Founded more than 20 years ago and headquartered in Chicago",
    "With over 30 years of industry experience, we are a recognized leader",
    "For 10 years, Scale has provided the data behind modern AI",
    "After 3 years, you will have the flexibility to work anywhere",
    "Match vests on 2 year anniversary",
    "A 2-year rotational program",
    "Must be 18 years of age or older",
    "Raised $5 years ago",
    "With over 10 years of experience in robotics, Acme builds the machines behind modern farms",
    "Work alongside engineers with 5+ years of experience",
    "You'll be mentored by staff with 10 years of industry experience",
    "Employees with 5+ years of service receive an extra week off",
    "Must have resided in the U.S. for at least 3 years",
    "Build things people love.",
  ])("isn't fooled by: %s", (text) => expect(years(text)).toBeNull());

  it("ignores years that are only preferred", () => {
    expect(years("3+ years of experience preferred")).toBeNull();
    expect(years("Ideally 2+ years of experience")).toBeNull();
    expect(years("2+ years of Go experience is a plus")).toBeNull();
    // What follows is optional here, not the years.
    expect(years("3+ years of software experience, preferably with API integrations")).toBe(3);
    expect(years("1–2 years of experience (technology industry preferred)")).toBe(1);
  });

  it("ignores everything under a preferred heading, until the next one", () => {
    const posting = [
      "Minimum qualifications:",
      "1+ years of programming experience",
      "Preferred qualifications:",
      "5+ years of experience with Kubernetes",
      "Benefits",
      "Health insurance",
    ];
    expect(years(posting.join("\n"))).toBe(1);
    expect(years([...posting, "Requirements:", "4+ years of experience in operations"].join("\n"))).toBe(4);
  });

  it("takes the highest of several requirements", () => {
    expect(years("5+ years of software development experience\n2+ years of experience with AWS")).toBe(5);
  });

  it("takes the bachelor's side when a line offers alternatives", () => {
    expect(years("Bachelor's degree and 2 years of experience, or Master's degree and 0 years of experience")).toBe(2);
    expect(years("Master's with 1 year of experience or Bachelor's with 3 years of experience")).toBe(3);
  });

  it("knows a degree can stand in for the years", () => {
    expect(years("Bachelor's degree in CS or 4+ years of equivalent experience")).toBeNull();
    expect(years("4+ years of experience in lieu of a degree")).toBeNull();
    // Both are asked for.
    expect(years("Bachelor's or master's degree and 4+ years of experience")).toBe(4);
  });

  it("doesn't take what stands in for a degree as a requirement on someone with one", () => {
    expect(years("Four (4) years of relevant experience can substitute for a degree")).toBeNull();
    expect(years("Four (4) years of SWE experience on similar projects may be substituted in lieu of a bachelor's degree")).toBeNull();
    expect(years("In lieu of a degree, a total of four (4) or more years of software engineering experience")).toBeNull();
    expect(years("OR: No degree and at least four years of relevant experience")).toBeNull();
    expect(years("3+ years of any intelligence experience OR a Bachelors in a related field")).toBeNull();
    expect(years("Degree with two years of experience or High School education with six years of experience")).toBe(2);
  });

  it("reads a posting open to several levels by its lowest", () => {
    expect(years("Entry: 0-2 years of experience\nJourneyman: 4 - 7 years of experience + Bachelor's Degree\nSenior: 8+ years of experience")).toBe(0);
    expect(years("For entry-level hires, 0-3 years of experience\nFor senior-level hires, at least 6 years of experience with at least 3 years of experience managing teams")).toBe(0);
    expect(years("Level I: 0-2 years of experience\nLevel II: 2-5 years of experience\nLevel III: 5+ years of experience")).toBe(0);
    expect(years("Software Engineer I: 0-2 years of experience\nSoftware Engineer 3: 5+ years of experience")).toBe(0);
    expect(years("New grad through ~5-6 years of experience, with experience in ML research")).toBe(0);
    expect(years("All levels available, from recent graduates to 10+ years of experience")).toBe(0);
  });

  it("reads each level's own lines, and only the first level's count", () => {
    const inline = [
      "Level 1 - 0 years experience with Bachelors in related field; or High School Diploma or equivalent and 4 years relevant experience.",
      "Level 2 - 2 years relevant experience with Bachelors in related field; 0 years experience with Masters in related field.",
      "Level 4 - 9 years relevant experience with Bachelors in related field; 7 years relevant experience with Masters in related field.",
    ];
    expect(years(inline.join("\n"))).toBe(0);
    const headed = [
      "Level 1",
      "Bachelor’s degree or a minimum of 1 year of experience developing software applications.",
      "Level 5",
      "Must possess a minimum of 10 years’ experience applying programming logic.",
    ];
    expect(years(headed.join("\n"))).toBeNull();
    // The levels end at the next heading.
    expect(years([...headed, "Requirements:", "3+ years of experience with Java"].join("\n"))).toBe(3);
  });

  it("asks for nothing when new graduates are welcome too", () => {
    expect(years("5+ years of experience in embedded software development (will consider new graduates).")).toBe(0);
    expect(years("2+ years of experience. We also encourage recent grads to apply.\n3+ years of experience with Go")).toBe(3);
  });

  it("isn't fooled by how long people stay, or what you'd have by the end", () => {
    expect(years("42% of our employees have stayed for 10+ years, citing our culture")).toBeNull();
    expect(years("Come experience why so many employees have been with us for 5 - 10+ years")).toBeNull();
    expect(years("By the time you graduate you'll have gained approximately three years of professional experience")).toBeNull();
    expect(years("This role is the fastest path to 3+ years of experience in 18 months")).toBeNull();
  });

  it("says what it matched", () => {
    expect(parseExperience("You have 3+ years of professional experience.")?.matched).toMatch(/^3\+ years of professional/);
    expect(parseExperience(null)).toBeNull();
  });
});
