import { describe, expect, it } from "vitest";
import { shortTitle } from "../src/orchestrator.js";

describe("shortTitle", () => {
  it("keeps a short first line as is", () => {
    expect(shortTitle("  Fix the login page\nmore detail")).toBe("Fix the login page");
  });
  it("cuts a long line at a word, not mid-word", () => {
    const t = shortTitle(
      'Create a file named hello.txt containing the word héllo ✓, then reply "done". Do nothing else.',
    );
    expect(t).toBe("Create a file named hello.txt containing the word héllo ✓…");
  });
  it("cuts a long word-less line at 60 characters", () => {
    expect(shortTitle("x".repeat(80))).toBe(`${"x".repeat(60)}…`);
  });
});
