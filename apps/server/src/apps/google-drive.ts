import { randomBytes } from "node:crypto";
import type { AppItem } from "@rigcode/contracts";
import { googleApi, googleAuth, googleSignIn, googleText } from "./google-auth.js";
import { ago, appJson, need } from "./http.js";
import { type AppConnector, type AppCtx, AppError } from "./types.js";

/** Read everything, and create (only) the files Rig makes: the "New doc" action. */
export const DRIVE_SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive.file",
];

const APP = "Google Drive";
/** About what an agent can take in one go without drowning the rest of the chat. */
const MAX_CHARS = 40_000;
/** Bigger plain files aren't downloaded at all. */
const MAX_DOWNLOAD_BYTES = 5_000_000;

const DOC = "application/vnd.google-apps.document";
const SHEET = "application/vnd.google-apps.spreadsheet";
const SLIDES = "application/vnd.google-apps.presentation";
const FOLDER = "application/vnd.google-apps.folder";

type File = {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  webViewLink?: string;
  size?: string;
  description?: string;
  ownedByMe?: boolean;
  owners?: { displayName?: string; emailAddress?: string; me?: boolean }[];
  lastModifyingUser?: { displayName?: string; me?: boolean };
};

const FIELDS =
  "id,name,mimeType,modifiedTime,webViewLink,size,description,ownedByMe," +
  "owners(displayName,emailAddress,me),lastModifyingUser(displayName,me)";

const LABELS: Record<string, string> = {
  [DOC]: "Doc",
  [SHEET]: "Sheet",
  [SLIDES]: "Slides",
  [FOLDER]: "Folder",
  "application/vnd.google-apps.form": "Form",
  "application/vnd.google-apps.drawing": "Drawing",
  "application/vnd.google-apps.shortcut": "Shortcut",
  "application/vnd.google-apps.site": "Site",
  "application/pdf": "PDF",
  "text/plain": "Text",
  "text/markdown": "Markdown",
  "text/csv": "CSV",
  "application/json": "JSON",
  "application/zip": "Zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "Word",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "Excel",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "PowerPoint",
};

export function typeLabel(mime: string): string {
  const known = LABELS[mime];
  if (known) return known;
  if (mime.startsWith("image/")) return "Image";
  if (mime.startsWith("video/")) return "Video";
  if (mime.startsWith("audio/")) return "Audio";
  if (mime.startsWith("text/")) return "Text";
  return "File";
}

/** Files whose bytes are text an agent can read as is. */
function isText(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    [
      "application/json",
      "application/xml",
      "application/javascript",
      "application/x-javascript",
      "application/typescript",
      "application/x-sh",
      "application/x-yaml",
      "application/yaml",
      "application/toml",
      "application/sql",
      "application/x-python",
      "application/x-httpd-php",
    ].includes(mime)
  );
}

function owner(f: File): string | undefined {
  if (f.ownedByMe || f.owners?.[0]?.me) return "you";
  return f.owners?.[0]?.displayName ?? f.owners?.[0]?.emailAddress;
}

export function driveItem(f: File): AppItem {
  const who = owner(f);
  return {
    id: f.id,
    title: f.name,
    subtitle: typeLabel(f.mimeType),
    meta: [who && `Owner: ${who}`, f.modifiedTime && `Edited ${ago(f.modifiedTime)}`].filter(
      (m): m is string => !!m,
    ),
    url: f.webViewLink,
    context: f.mimeType !== FOLDER,
  };
}

/** A string inside single quotes in a Drive query. */
export function driveQuoted(s: string): string {
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

const files = (ctx: AppCtx) => `${googleApi(ctx)}/drive/v3/files`;

async function get<T>(ctx: AppCtx, url: string, init: RequestInit & { json?: unknown } = {}) {
  return appJson<T>(ctx, APP, url, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), ...(await googleAuth(ctx)) },
  });
}

async function listFiles(ctx: AppCtx, q: string, orderBy?: string): Promise<File[]> {
  const params = new URLSearchParams({
    q,
    pageSize: "30",
    fields: `files(${FIELDS})`,
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });
  if (orderBy) params.set("orderBy", orderBy);
  const r = await get<{ files?: File[] }>(ctx, `${files(ctx)}?${params}`);
  return r?.files ?? [];
}

/** Google's own files are exported; these are the formats an agent reads best. */
const EXPORTS: Record<string, string[]> = {
  [DOC]: ["text/markdown", "text/plain"],
  [SHEET]: ["text/csv"],
  [SLIDES]: ["text/plain"],
};

function header(f: File): string[] {
  return [
    `Google Drive ${typeLabel(f.mimeType)}: ${f.name}`,
    f.webViewLink ?? "",
    "",
    [
      owner(f) && `Owner: ${owner(f)}`,
      f.modifiedTime && `Last edited: ${f.modifiedTime}`,
      f.lastModifyingUser?.displayName &&
        `Last edited by: ${f.lastModifyingUser.me ? "you" : f.lastModifyingUser.displayName}`,
      f.description && `Description: ${f.description}`,
    ]
      .filter(Boolean)
      .join("\n"),
  ];
}

async function content(ctx: AppCtx, f: File): Promise<{ text: string; cut: boolean } | string> {
  const id = encodeURIComponent(f.id);
  const exports = EXPORTS[f.mimeType];
  if (exports) {
    let last: unknown;
    for (const mime of exports) {
      try {
        return await googleText(
          ctx,
          APP,
          `${files(ctx)}/${id}/export?mimeType=${encodeURIComponent(mime)}`,
          MAX_CHARS,
        );
      } catch (e) {
        // Markdown export is newer; older files or accounts may only give plain text.
        last = e;
      }
    }
    throw last;
  }
  if (isText(f.mimeType)) {
    if (Number(f.size ?? 0) > MAX_DOWNLOAD_BYTES)
      return "(The file is too big to read here. Open it in Drive.)";
    return googleText(ctx, APP, `${files(ctx)}/${id}?alt=media&supportsAllDrives=true`, MAX_CHARS);
  }
  return f.mimeType === FOLDER
    ? "(This is a folder.)"
    : `(Rig can't read ${typeLabel(f.mimeType)} files as text, so only the details are here. Open it in Drive to see it.)`;
}

/** The parts of a multipart/related upload: JSON metadata, then the text Drive converts. */
export function multipartBody(meta: unknown, text: string, boundary: string): string {
  return [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(meta),
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    text,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

export const googleDrive: AppConnector = {
  id: "google-drive",
  label: "Google Drive",
  description:
    "Your recent and shared Docs, Sheets and Slides. Hand one to the agent, or turn notes into a Doc.",
  category: "Docs",
  auth: "oauth",
  fields: [],
  note: "Google hasn't verified Rig for Drive, so Google warns you when you sign in: choose Advanced, then Go to Rig to continue. Google also lets only the first 100 people sign in. If it says Rig is blocked or has reached its limit, Drive can't be added for now.",
  views: [
    {
      id: "recent",
      label: "Recent",
      actions: [
        {
          id: "new-doc",
          label: "New doc",
          fields: [
            { key: "title", label: "Title", placeholder: "Design notes" },
            { key: "content", label: "Text", kind: "textarea", optional: true },
          ],
        },
      ],
    },
    { id: "search", label: "Search", searchable: true, placeholder: "Search Drive" },
    { id: "shared", label: "Shared with me" },
  ],

  signIn(ctx, done) {
    return googleSignIn(ctx, "google-drive", DRIVE_SCOPES, done);
  },

  async verify(ctx) {
    return ctx.creds.email ?? null;
  },

  async list(ctx, view, { query }) {
    let found: File[];
    if (view === "search") {
      const text = query?.trim();
      if (!text) return { items: [], note: "Type to search your Drive." };
      const s = driveQuoted(text);
      // Drive sorts full-text results by relevance; it doesn't allow another order with them.
      found = await listFiles(
        ctx,
        `(name contains ${s} or fullText contains ${s}) and trashed = false`,
      );
      return {
        items: found.map(driveItem),
        note: found.length ? undefined : "Nothing in Drive matches that.",
      };
    }
    if (view === "shared") {
      found = await listFiles(
        ctx,
        "sharedWithMe = true and trashed = false",
        "sharedWithMeTime desc",
      );
      return {
        items: found.map(driveItem),
        note: found.length ? undefined : "Nobody has shared anything with you yet.",
      };
    }
    found = await listFiles(ctx, "trashed = false", "modifiedTime desc");
    return { items: found.map(driveItem), note: found.length ? undefined : "Your Drive is empty." };
  },

  async context(ctx, id) {
    const f = await get<File>(
      ctx,
      `${files(ctx)}/${encodeURIComponent(id)}?fields=${encodeURIComponent(FIELDS)}&supportsAllDrives=true`,
    );
    const body = await content(ctx, f);
    const lines = header(f);
    if (typeof body === "string") lines.push("", body);
    else {
      lines.push("", body.text.trim() || "(It's empty.)");
      if (body.cut)
        lines.push(
          "",
          `(Cut off after ${MAX_CHARS.toLocaleString("en-US")} characters. Open it in Drive for the rest.)`,
        );
    }
    return lines
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  },

  async act(ctx, action, _id, input) {
    if (action !== "new-doc") throw new AppError("Google Drive can't do that.");
    const name = need(input, "title", "Title");
    const boundary = `rig-${randomBytes(12).toString("hex")}`;
    const f = await get<File>(
      ctx,
      `${googleApi(ctx)}/upload/drive/v3/files?uploadType=multipart&fields=${encodeURIComponent(FIELDS)}`,
      {
        method: "POST",
        headers: { "content-type": `multipart/related; boundary=${boundary}` },
        body: multipartBody({ name, mimeType: DOC }, input.content ?? "", boundary),
      },
    );
    return { message: `Created “${f.name}”`, url: f.webViewLink };
  },
};
