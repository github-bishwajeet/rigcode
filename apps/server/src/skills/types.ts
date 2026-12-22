import type { SkillCategory } from "@rigcode/contracts";

/** One reviewed skill, pinned to a commit, with the fingerprint of every file in it. */
export type CatalogSkill = {
  id: string;
  /** The folder name agents see; matches `name` in its SKILL.md. */
  name: string;
  title: string;
  summary: string;
  /** What the agent reads to decide when to use it (for agents without native skills). */
  description: string;
  category: SkillCategory;
  publisher: string;
  repo: string;
  commit: string;
  /** Folder inside the repo. */
  path: string;
  license: string;
  scripts: boolean;
  needs: string[];
  note?: string;
  files: { path: string; size: number; sha256: string; executable?: boolean }[];
};
