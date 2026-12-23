import type { WriterRequest } from "@rigcode/contracts";
import { describe, expect, it } from "vitest";
import { cleanAnswer, Writer, writerPrompt } from "../src/writer.js";

const req = (over: Partial<WriterRequest> = {}): WriterRequest => ({
  provider: null,
  model: null,
  app: "Slack",
  window: "#design",
  url: "",
  label: "Message #design",
  placeholder: "",
  value: "",
  selection: "",
  inField: true,
  before: "Priya: can you send the mockups by Thursday?",
  after: "",
  ...over,
});

describe("writing help", () => {
  it("asks for the next message when the field is empty, and for a write-up of the user's notes", () => {
    const empty = writerPrompt(req());
    expect(empty).toContain("The field is empty");
    expect(empty).toContain("Priya: can you send the mockups");
    expect(empty).not.toContain("<field_now>");
    const notes = writerPrompt(req({ value: "yes, thu" }));
    expect(notes).toContain("<field_now>\nyes, thu\n</field_now>");
    expect(notes).toContain("draft, or notes");
  });

  it("rewrites a selection in a field, and replies to one on a page", () => {
    const inField = writerPrompt(req({ value: "see you thu", selection: "thu", inField: true }));
    expect(inField).toContain("replacement for just that part");
    expect(inField).toContain("<selected>\nthu\n</selected>");
    const onPage = writerPrompt(req({ selection: "Can you join the call at 3?", inField: false }));
    expect(onPage).toContain("outside any text field");
    expect(onPage).toContain("for the user to send");
  });

  it("keeps only the text nearest the field", () => {
    const long = `${"old ".repeat(10_000)}NEWEST`;
    const p = writerPrompt(req({ before: long }));
    expect(p).toContain("NEWEST");
    expect(p.length).toBeLessThan(16_000);
  });

  it("takes off the wrapping models sometimes add", () => {
    expect(cleanAnswer("```\nHi there\n```")).toBe("Hi there");
    expect(cleanAnswer('"Sounds good!"')).toBe("Sounds good!");
    expect(cleanAnswer('He said "yes" and "no"')).toBe('He said "yes" and "no"');
    expect(cleanAnswer("  plain  ")).toBe("plain");
  });

  it("uses the agent asked for when it's ready, else the first ready one", () => {
    const providers = {
      list: () => [
        { id: "claude", ready: false },
        { id: "codex", ready: true },
        { id: "gemini", ready: true },
      ],
      adapter: () => undefined,
    };
    // biome-ignore lint/suspicious/noExplicitAny: a stand-in registry
    const w = new Writer(providers as any);
    expect(w.pick("gemini")).toBe("gemini");
    expect(w.pick("claude")).toBe("codex");
    expect(w.pick(null)).toBe("codex");
  });
});
