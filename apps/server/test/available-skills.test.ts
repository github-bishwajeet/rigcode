import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { availableSkills, skillFrontMatter, skillMentionsNote } from "../src/skills/available.js";

const skill = (root: string, folder: string, dir: string, front: string) => {
  mkdirSync(join(root, folder, dir), { recursive: true });
  writeFileSync(join(root, folder, dir, "SKILL.md"), `---\n${front}\n---\n\n# Body\n`);
};

describe("skillFrontMatter", () => {
  it("reads plain, quoted and folded values", () => {
    expect(skillFrontMatter("---\nname: pdf\ndescription: Work with PDFs\n---\n")).toEqual({
      name: "pdf",
      description: "Work with PDFs",
    });
    expect(skillFrontMatter("---\nname: \"web-test\"\ndescription: 'Test: web apps'\n---")).toEqual(
      {
        name: "web-test",
        description: "Test: web apps",
      },
    );
    expect(
      skillFrontMatter("---\nname: x\ndescription: >\n  Line one\n  line two\nlicense: MIT\n---"),
    ).toEqual({ name: "x", description: "Line one line two" });
    expect(skillFrontMatter("# no front matter")).toEqual({});
  });
});

describe("availableSkills", () => {
  let root: string;
  let project: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rig-skills-"));
    project = join(root, "project");
    home = join(root, "home");
    mkdirSync(project);
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("finds project and personal skills in every agent's folder, project first", () => {
    skill(project, ".claude/skills", "deploy", "name: deploy\ndescription: Ship it");
    skill(project, ".agents/skills", "review", "name: review\ndescription: Review code");
    skill(home, ".codex/skills", "notes", "description: Take notes"); // name from the folder
    skill(home, ".claude/skills", "deploy", "name: deploy\ndescription: My own deploy");
    mkdirSync(join(project, ".claude/skills", "not-a-skill"), { recursive: true });

    const found = availableSkills(project, home);
    expect(found.map((s) => [s.name, s.scope, s.description])).toEqual([
      ["deploy", "project", "Ship it"],
      ["review", "project", "Review code"],
      ["notes", "personal", "Take notes"],
    ]);
    expect(found[0]?.path).toBe(join(project, ".claude/skills", "deploy", "SKILL.md"));
  });

  it("follows linked skill folders and skips bad names", () => {
    skill(root, "store", "linked", "name: linked\ndescription: From the store");
    mkdirSync(join(home, ".claude/skills"), { recursive: true });
    symlinkSync(join(root, "store", "linked"), join(home, ".claude/skills", "linked"));
    skill(home, ".agents/skills", "bad", "name: ../escape\ndescription: no");
    const names = availableSkills(project, home).map((s) => s.name);
    expect(names).toEqual(["linked"]);
  });
});

describe("skillMentionsNote", () => {
  const skills = [
    {
      name: "deploy",
      description: "",
      scope: "project" as const,
      path: "/p/.claude/skills/deploy/SKILL.md",
    },
    {
      name: "pdf",
      description: "",
      scope: "personal" as const,
      path: "/h/.agents/skills/pdf/SKILL.md",
    },
  ];

  it("points the agent at the skills named with $", () => {
    const note = skillMentionsNote("Use $deploy then $PDF. Costs $5 and $unknown", skills);
    expect(note).toContain("- $deploy: /p/.claude/skills/deploy/SKILL.md");
    expect(note).toContain("- $pdf: /h/.agents/skills/pdf/SKILL.md");
    expect(note).not.toContain("unknown");
  });

  it("says nothing when no skill is named", () => {
    expect(skillMentionsNote("price is $5, email a$deploy", skills)).toBe("");
    expect(skillMentionsNote("$deploy", [])).toBe("");
  });
});
