import { describe, expect, it } from "vitest";

import { parsePay } from "@/lib/scoring/pay";

const hourly = (salary: string | null, text: string | null = null) => {
  const pay = parsePay(salary, text);
  return pay === null ? null : Math.round(pay.hourly * 10) / 10;
};

describe("parsePay — the source's pay field", () => {
  // Formats seen in intern-list and Ashby data, 2026-12.
  it.each([
    ["$45-$70/hr", 57.5],
    ["$42.75-$42.75/hr", 42.8],
    ["$7650-$12667/mon", 58.6],
    ["$8K – $10K per month", 51.9],
    ["$105K", 50.5],
    ["$108K - $126K", 56.3],
    ["Unpaid", 0],
    ["N/A", null],
  ])("%s → %s", (salary, expected) => {
    expect(hourly(salary)).toBe(expected);
  });
});

describe("parsePay — posting text", () => {
  // Sentences from live postings, 2026-12.
  it.each([
    ["The hourly rate we reasonably expect to pay is $21.00-$28.12.", 24.6],
    ["Hourly Pay Range $27—$40 USD Our Culture At SharkNinja", 33.5],
    ["The typical base salary range for this position is $57 - $57 per hour.", 57],
    ["The weekly base pay for this role will be between $5,800/Week (Bachelors) and $5,800/Week (PhD)", 145],
    ["The salary range for this role is $8,100 – $10,300 per month.", 53.1],
    ["Compensation Monthly Salary of $16,500 plus a signing bonus", 95.2],
    ["The range for this position is $1,635.00 - $3,185.00 biweekly.", 30.1],
    ["The annual base salary is $130,000 (USD), which will be prorated", 62.5],
    ["Salary Range: $ 38,100 - $ 57,200 Work Location", 22.9],
    ["Pay: $17-$19/hour Mentorship with regular peer review", 18],
    ["Salary $45-70/hr depending on experience", 57.5],
    ["Must be able to lift up to 50 pounds Salary $32-$37 hourly", 34.5],
    ["Hourly Rate: $33.00 Housing stipend for interns relocating", 33],
    ["This is an unpaid internship for academic credit.", 0],
  ])("%s", (text, expected) => {
    expect(hourly(null, text)).toBe(expected);
  });

  it("takes the middle of a pay table", () => {
    expect(hourly(null, "The hourly rate is $47/hr for Undergrad, $53/hr for Masters, and $70/hr for PhD students.")).toBe(53);
  });

  it.each([
    ["money raised", "Founded in 2019, Starfish has raised over $150M in venture capital funding."],
    ["money managed", "We oversee more than $2 trillion in assets under supervision and pay well."],
    ["a stipend", "Benefits: a $2,000 housing stipend and $500 per month for commuting."],
    ["a bonus", "Interns also earn a $5,000 sign-on bonus."],
    ["another country's dollars", "The base salary range is $94,500—$118,000 CAD."],
    ["an amount that fits no unit", "Combined Salary Range USD $0.01 - USD $0.02 /Yr."],
    ["no money at all", "Competitive pay and unpaid leave for exams."],
  ])("ignores %s", (_what, text) => {
    expect(hourly(null, text)).toBeNull();
  });

  it("stays fast on text built to make a pattern backtrack", () => {
    const started = performance.now();
    // Em spaces, which the HTML cleaner leaves in, between two amounts; and other long runs.
    for (const filler of ["\u2003".repeat(20_000), " ".repeat(20_000), "a ".repeat(10_000), "$1,".repeat(6_000)]) {
      hourly(null, `Pay: $50${filler}x$60 ${filler} per hour`);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("trusts the source's field over the text, and the text when the field says nothing", () => {
    expect(hourly("$60/hr", "Pay: $20/hr")).toBe(60);
    expect(hourly("N/A", "Pay: $20/hr")).toBe(20);
    expect(parsePay(null, null)).toBeNull();
  });

  it("reads a range with the unit after each end", () => {
    expect(hourly(null, "Pay Range $50,000.00/yr - $70,000.00/yr")).toBe(28.8);
    expect(hourly(null, "Target Range: $70,304.00 /Yr. - $80,000.00 /Yr")).toBe(36.1);
  });

  it("knows the most a posting offers, and when it only says where pay starts", () => {
    const highest = (text: string) => Math.round((parsePay(null, text)?.highest ?? NaN) * 2080);
    expect(highest("Salary: $70,000 - $95,000 a year")).toBe(95_000);
    expect(highest("Base salary: Denver $75,000 a year; Long Beach $80,000 a year")).toBe(80_000);
    expect(highest("Competitive pay starting at $80,000 with a $5,000 sign on bonus")).toBe(Infinity);
    expect(highest("We expect the salary for this role to start at $60k a year")).toBe(Infinity);
    expect(highest("Salary: $85,000+ a year")).toBe(Infinity);
  });

  it("doesn't take a life insurance policy for a salary", () => {
    expect(hourly(null, "Base pay and equity. 8 paid holidays. $50,000 life insurance policy")).toBeNull();
  });

  it("keeps the posting's own wording", () => {
    expect(parsePay(null, "The pay range is $40.00 -\n $60.00 per hour.")?.matched).toBe("$40.00 - $60.00");
  });
});
