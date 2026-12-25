import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FileUpload } from "@rigcode/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { documentProblem, saveFiles } from "../src/files.js";
import { attachedFilesNote } from "../src/orchestrator.js";

const b64 = (bytes: Buffer | string) => Buffer.from(bytes).toString("base64");
const zip = (...entries: string[]) =>
  Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(entries.join("\0"))]);

describe("attached documents", () => {
  const prev = process.env.RIG_DATA_DIR;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rig-files-"));
    process.env.RIG_DATA_DIR = dir;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.RIG_DATA_DIR;
    else process.env.RIG_DATA_DIR = prev;
  });

  it("accepts documents whose bytes match their extension", () => {
    expect(documentProblem("pdf", Buffer.from("%PDF-1.7\n…"))).toBeNull();
    expect(documentProblem("docx", zip("[Content_Types].xml", "word/document.xml"))).toBeNull();
    expect(documentProblem("odt", zip("mimetype", "content.xml"))).toBeNull();
    expect(
      documentProblem("xls", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0])),
    ).toBeNull();
    expect(documentProblem("rtf", Buffer.from("{\\rtf1 hello}"))).toBeNull();
    expect(documentProblem("csv", Buffer.from("a,b\n1,2\n"))).toBeNull();
  });

  it("refuses renamed programs and binaries", () => {
    expect(documentProblem("pdf", Buffer.from("MZ\x90\0"))).toBe("isn't a PDF");
    // An APK is a zip with a manifest and dex code, not an Office file.
    expect(documentProblem("docx", zip("AndroidManifest.xml", "classes.dex"))).toBe(
      "is an app package",
    );
    expect(documentProblem("pptx", zip("some/other.bin"))).toBe(
      "isn't an Office or OpenDocument file",
    );
    expect(documentProblem("txt", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0]))).toBe(
      "isn't a text file",
    );
  });

  it("only allows document extensions in the schema", () => {
    expect(FileUpload.safeParse({ name: "Brief.PDF", data: "" }).success).toBe(true);
    for (const name of ["app.apk", "setup.exe", "disk.dmg", "code.zip", "noext"])
      expect(FileUpload.safeParse({ name, data: "" }).success).toBe(false);
  });

  it("saves each file under its own name and tells the agent where", () => {
    const { refs, paths } = saveFiles([
      { name: "../../brief.pdf", data: b64("%PDF-1.4 x") },
      { name: "notes.md", data: b64("# Notes\n") },
    ]);
    expect(refs.map((r) => r.name)).toEqual(["brief.pdf", "notes.md"]);
    expect(paths.every((p) => p.startsWith(join(dir, "attachments", "files")))).toBe(true);
    expect(basename(paths[0] as string)).toBe("brief.pdf");
    expect(readFileSync(paths[1] as string, "utf8")).toBe("# Notes\n");
    expect(attachedFilesNote(paths)).toContain(`- ${paths[0]}`);
    expect(attachedFilesNote([])).toBe("");
  });

  it("saves nothing when any file is refused", () => {
    expect(() =>
      saveFiles([
        { name: "ok.txt", data: b64("fine") },
        { name: "evil.pdf", data: b64("MZ program") },
      ]),
    ).toThrow("evil.pdf can't be attached: it isn't a PDF");
    expect(existsSync(join(dir, "attachments", "files"))).toBe(false);
  });
});
