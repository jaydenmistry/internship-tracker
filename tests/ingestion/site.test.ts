import { describe, expect, it } from "vitest";
import { siteOf } from "@/lib/ingestion/detail/net";

describe("siteOf — what counts as one site for the rate limit", () => {
  it.each([
    // Every company on Workday is one service, asked at one pace.
    ["nvidia.wd5.myworkdayjobs.com", "myworkdayjobs.com"],
    ["ge.wd1.myworkdayjobs.com", "myworkdayjobs.com"],
    ["boards-api.greenhouse.io", "greenhouse.io"],
    ["Careers.AMD.com", "amd.com"],
    ["careers.example.co.uk", "example.co.uk"],
    ["example.com", "example.com"],
    ["localhost", "localhost"],
    ["127.0.0.1", "127.0.0.1"],
  ])("%s → %s", (host, site) => expect(siteOf(host)).toBe(site));
});
