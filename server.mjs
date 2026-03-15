import http from "node:http";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, normalize, relative, sep } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

loadDotEnv();

const execFileAsync = promisify(execFile);
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 3000);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-5";
const DEFAULT_NOTES_SOURCE = process.env.NOTES_SOURCE || "apple-notes";
const DEFAULT_ANALYSIS_PROVIDER =
  process.env.DEFAULT_ANALYSIS_PROVIDER || "local-agent";
const NOTES_DIRECTORY = process.env.NOTES_DIRECTORY || "";
const ANALYSIS_NOTE_CHAR_BUDGET = Number(
  process.env.ANALYSIS_NOTE_CHAR_BUDGET || 180000
);
const ANALYSIS_BODY_CHAR_LIMIT = Number(
  process.env.ANALYSIS_BODY_CHAR_LIMIT || 12000
);
const APPLE_NOTES_DB_PATH =
  process.env.APPLE_NOTES_DB_PATH ||
  join(
    homedir(),
    "Library",
    "Group Containers",
    "group.com.apple.notes",
    "NoteStore.sqlite"
  );
const PUBLIC_DIR = join(process.cwd(), "public");

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

const ANALYSIS_RESPONSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    questionResponse: { type: "string" },
    themes: {
      type: "array",
      items: { type: "string" }
    },
    actionItems: {
      type: "array",
      items: { type: "string" }
    },
    importantDates: {
      type: "array",
      items: { type: "string" }
    },
    risks: {
      type: "array",
      items: { type: "string" }
    }
  },
  required: [
    "summary",
    "questionResponse",
    "themes",
    "actionItems",
    "importantDates",
    "risks"
  ]
};

const NOTES_JXA_SCRIPT = `
const Notes = Application("Notes");

function safeCall(fn, fallback = "") {
  try {
    const value = fn();
    return value === undefined || value === null ? fallback : value;
  } catch (error) {
    return fallback;
  }
}

function safeArray(fn) {
  try {
    const value = fn();
    if (!value) {
      return [];
    }
    return Array.isArray(value) ? value : [value];
  } catch (error) {
    return [];
  }
}

function toIso(value) {
  if (!value) {
    return "";
  }
  try {
    return new Date(value).toISOString();
  } catch (error) {
    return "";
  }
}

function noteRecord(note, accountName, folderName) {
  const folder = safeCall(() => note.container(), null);
  const resolvedFolderName = folderName || String(folder ? safeCall(() => folder.name(), "") : "");
  const account = folder ? safeCall(() => folder.container(), null) : null;
  const resolvedAccountName =
    accountName || String(account ? safeCall(() => account.name(), "") : "");

  return {
    id: String(safeCall(() => note.id(), "")),
    title: String(safeCall(() => note.name(), "")),
    folder: resolvedFolderName,
    account: resolvedAccountName,
    createdAt: toIso(safeCall(() => note.creationDate(), "")),
    modifiedAt: toIso(safeCall(() => note.modificationDate(), "")),
    body: String(safeCall(() => note.body(), "")),
    passwordProtected: Boolean(safeCall(() => note.passwordProtected(), false))
  };
}

function walkFolder(folder, accountName, bucket) {
  const folderName = String(safeCall(() => folder.name(), ""));
  for (const note of safeArray(() => folder.notes())) {
    bucket.push(noteRecord(note, accountName, folderName));
  }
  for (const childFolder of safeArray(() => folder.folders())) {
    walkFolder(childFolder, accountName, bucket);
  }
}

const collectedNotes = [];
for (const account of safeArray(() => Notes.accounts())) {
  const accountName = String(safeCall(() => account.name(), ""));
  for (const folder of safeArray(() => account.folders())) {
    walkFolder(folder, accountName, collectedNotes);
  }
  for (const note of safeArray(() => account.notes())) {
    collectedNotes.push(noteRecord(note, accountName, "Unfiled"));
  }
}

if (collectedNotes.length === 0) {
  for (const note of safeArray(() => Notes.notes())) {
    collectedNotes.push(noteRecord(note, "", ""));
  }
}

const dedupedNotes = [];
const seenIds = {};
for (const note of collectedNotes) {
  if (!note.id || seenIds[note.id]) {
    continue;
  }
  seenIds[note.id] = true;
  dedupedNotes.push(note);
}

JSON.stringify(dedupedNotes);
`;

const APPLE_NOTES_SQL = `
SELECT
  COALESCE(NULLIF(n.ZIDENTIFIER, ''), printf('note-%d', n.Z_PK)) AS id,
  COALESCE(NULLIF(n.ZTITLE1, ''), NULLIF(n.ZTITLE, ''), 'Untitled note') AS title,
  COALESCE(n.ZSNIPPET, '') AS snippet,
  COALESCE(f.ZTITLE2, 'Unfiled') AS folder,
  COALESCE(f.ZFOLDERTYPE, 0) AS folder_type,
  COALESCE(
    (
      SELECT acct.ZNAME
      FROM ZICCLOUDSYNCINGOBJECT acct
      WHERE acct.Z_ENT = 14
      ORDER BY acct.Z_PK
      LIMIT 1
    ),
    'iCloud'
  ) AS account,
  COALESCE(n.ZCREATIONDATE, 0) AS creation_date,
  COALESCE(n.ZMODIFICATIONDATE, 0) AS modification_date,
  COALESCE(n.ZMARKEDFORDELETION, 0) AS marked_for_deletion,
  COALESCE(hex(d.ZDATA), '') AS data_hex
FROM ZICCLOUDSYNCINGOBJECT n
LEFT JOIN ZICCLOUDSYNCINGOBJECT f ON n.ZFOLDER = f.Z_PK
LEFT JOIN ZICNOTEDATA d ON d.Z_PK = n.ZNOTEDATA
WHERE n.Z_ENT = 12
ORDER BY COALESCE(n.ZMODIFICATIONDATE, n.ZCREATIONDATE) DESC
`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/api/notes") {
      const source = parseSource(url.searchParams.get("source"));
      const notes = await loadNotes(source);

      return sendJson(res, 200, {
        notes,
        folders: buildFolderIndex(notes),
        openaiConfigured: Boolean(OPENAI_API_KEY),
        source
      });
    }

    if (req.method === "POST" && url.pathname === "/api/analyze") {
      const body = await readJsonBody(req);
      const noteIds = Array.isArray(body.noteIds) ? body.noteIds : [];
      const customQuestion =
        typeof body.question === "string" ? body.question.trim() : "";
      const source = parseSource(body.source);
      const provider = parseAnalysisProvider(body.provider);

      if (noteIds.length === 0) {
        return sendJson(res, 400, { error: "Select at least one note." });
      }

      if (provider === "openai" && !OPENAI_API_KEY) {
        return sendJson(res, 400, { error: "OPENAI_API_KEY is not set." });
      }

      const notes = await loadNotes(source);
      const selectedNotes = notes.filter((note) => noteIds.includes(note.id));

      if (selectedNotes.length === 0) {
        return sendJson(res, 404, { error: "Selected notes were not found." });
      }

      const analysisResult =
        provider === "openai"
          ? await analyzeNotesWithOpenAI(selectedNotes, customQuestion)
          : analyzeNotesLocally(selectedNotes, customQuestion);

      return sendJson(res, 200, {
        analysis: normalizeAnalysisObject(analysisResult.analysis),
        notesAnalyzed: analysisResult.notesUsed,
        notesRequested: selectedNotes.length,
        notesDropped: analysisResult.notesDropped,
        model: provider === "openai" ? OPENAI_MODEL : "local-agent",
        provider,
        source
      });
    }

    if (req.method === "GET") {
      return serveStaticFile(url.pathname, res);
    }

    return sendJson(res, 404, { error: "Not found." });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unexpected server error.";
    return sendJson(res, 500, { error: message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Mac Notes Analyzer listening on http://${HOST}:${PORT}`);
});

async function loadNotes(source) {
  if (source === "folder") {
    return loadFolderNotes();
  }

  return loadAppleNotes();
}

async function loadAppleNotes() {
  try {
    return await loadAppleNotesFromDatabase();
  } catch (databaseError) {
    try {
      return await loadAppleNotesViaAutomation();
    } catch {
      const detail =
        databaseError instanceof Error ? databaseError.message : String(databaseError);
      throw new Error(
        `Could not read Apple Notes. Database path checked: ${APPLE_NOTES_DB_PATH}. ${detail}`
      );
    }
  }
}

async function loadAppleNotesFromDatabase() {
  const { stdout, stderr } = await execFileAsync(
    "sqlite3",
    ["-json", APPLE_NOTES_DB_PATH, APPLE_NOTES_SQL],
    { maxBuffer: 50 * 1024 * 1024 }
  );

  if (stderr && stderr.trim()) {
    throw new Error(stderr.trim());
  }

  let rows;
  try {
    rows = JSON.parse(stdout || "[]");
  } catch {
    throw new Error("Could not parse NoteStore.sqlite output.");
  }

  return rows
    .map((row) =>
      normalizeNoteRecord({
        id: String(row.id || ""),
        title: String(row.title || ""),
        folder: normalizeFolderName(row.folder, row.folder_type),
        account: String(row.account || "iCloud"),
        createdAt: appleNotesTimeToIso(row.creation_date),
        modifiedAt: appleNotesTimeToIso(row.modification_date),
        body: extractTextFromNoteData(row.data_hex, row.title, row.snippet),
        sourceType: "apple-notes-db",
        passwordProtected: false,
        deleted: Boolean(row.marked_for_deletion)
      })
    )
    .filter((note) => note.id);
}

async function loadAppleNotesViaAutomation() {
  const { stdout, stderr } = await execFileAsync(
    "osascript",
    ["-l", "JavaScript", "-e", NOTES_JXA_SCRIPT],
    { maxBuffer: 20 * 1024 * 1024 }
  );

  if (stderr && stderr.trim()) {
    throw new Error(stderr.trim());
  }

  let notes;
  try {
    notes = JSON.parse(stdout || "[]");
  } catch {
    throw new Error(
      "Could not parse Apple Notes data. macOS automation may be blocked."
    );
  }

  return notes
    .map((note) => normalizeNoteRecord({
      id: String(note.id || ""),
      title: String(note.title || ""),
      folder: String(note.folder || ""),
      account: String(note.account || ""),
      createdAt: String(note.createdAt || ""),
      modifiedAt: String(note.modifiedAt || ""),
      body: String(note.body || ""),
      sourceType: "apple-notes",
      passwordProtected: Boolean(note.passwordProtected)
    }))
    .filter((note) => note.id);
}

async function loadFolderNotes() {
  if (!NOTES_DIRECTORY) {
    throw new Error("Set NOTES_DIRECTORY to use folder mode.");
  }

  const entries = await readdir(NOTES_DIRECTORY, {
    recursive: true,
    withFileTypes: true
  });
  const noteFiles = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((filePath) =>
      [".md", ".markdown", ".txt"].includes(extname(filePath).toLowerCase())
    )
    .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }));

  const notes = [];

  for (const filePath of noteFiles) {
    const body = await readFile(filePath, "utf8");
    const metadata = await stat(filePath);
    const relativePath = relative(NOTES_DIRECTORY, filePath);
    const segments = relativePath.split(sep);
    const title = segments.at(-1) || "Untitled note";
    const folderPath = segments.slice(0, -1).join("/");

    notes.push(normalizeNoteRecord({
      id: filePath,
      title,
      folder: folderPath || "Root",
      account: "Local folder",
      createdAt: metadata.birthtime.toISOString(),
      modifiedAt: metadata.mtime.toISOString(),
      body,
      sourceType: "folder",
      passwordProtected: false
    }));
  }

  return notes;
}

async function analyzeNotesWithOpenAI(notes, customQuestion) {
  const question =
    customQuestion ||
    "Find themes, action items, important dates, and risks across these notes.";

  const orderedNotes = sortNotesByRecency(notes);
  let analysisNotes = trimNotesToCharBudget(orderedNotes);
  let lastError = null;

  while (analysisNotes.length > 0) {
    try {
      const analysis = await requestAnalysis(analysisNotes, question);
      return {
        analysis,
        notesUsed: analysisNotes.length,
        notesDropped: orderedNotes.length - analysisNotes.length
      };
    } catch (error) {
      lastError = error;
      if (!isContextLengthError(error) || analysisNotes.length === 1) {
        throw error;
      }

      analysisNotes = analysisNotes.slice(
        0,
        Math.max(1, Math.floor(analysisNotes.length * 0.7))
      );
    }
  }

  throw lastError || new Error("Analysis failed.");
}

function analyzeNotesLocally(notes, customQuestion) {
  const orderedNotes = sortNotesByRecency(notes);
  const question =
    customQuestion ||
    "Summarize the selected notes, extract action items, dates, and risks.";
  const noteLines = orderedNotes.flatMap((note) => splitNoteIntoLines(note));
  const topFolders = summarizeFolders(orderedNotes);
  const themes = buildLocalThemes(orderedNotes, topFolders);
  const actionItems = extractLocalActionItems(noteLines);
  const importantDates = extractLocalDates(orderedNotes, noteLines);
  const risks = extractLocalRisks(noteLines);
  const questionResponse = buildQuestionResponse(
    orderedNotes,
    noteLines,
    customQuestion
  );

  return {
    analysis: {
      summary: buildLocalSummary(
        orderedNotes,
        topFolders,
        actionItems,
        importantDates,
        risks,
        customQuestion
      ),
      questionResponse,
      themes,
      actionItems,
      importantDates,
      risks
    },
    notesUsed: orderedNotes.length,
    notesDropped: 0
  };
}

async function requestAnalysis(notes, question) {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      reasoning: { effort: "low" },
      input: [
        {
          role: "developer",
          content: [
            {
              type: "input_text",
              text:
                "Analyze the provided notes. Stay grounded in the content, highlight cross-note patterns, avoid speculation, and return JSON that matches the schema exactly. Keep array items short and standalone. No markdown."
            }
          ]
        },
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: `${question}\n\nNotes:\n${JSON.stringify(
                notes.map(compactNoteForAnalysis),
                null,
                2
              )}`
            }
          ]
        }
      ],
      text: {
        format: {
          type: "json_schema",
          name: "notes_analysis",
          strict: true,
          schema: ANALYSIS_RESPONSE_SCHEMA
        }
      }
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenAI request failed: ${response.status} ${errorText}`);
  }

  const payload = await response.json();
  const textOutput = extractTextOutput(payload);

  if (!textOutput) {
    throw new Error("OpenAI response did not include output_text.");
  }

  return normalizeAnalysisObject(JSON.parse(textOutput));
}

async function serveStaticFile(pathname, res) {
  const requestedPath = pathname === "/" ? "/index.html" : pathname;
  const safePath = normalize(requestedPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = join(PUBLIC_DIR, safePath);
  const extension = extname(filePath);

  try {
    const content = await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[extension] || "application/octet-stream"
    });
    res.end(content);
  } catch {
    sendJson(res, 404, { error: "Static asset not found." });
  }
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8"
  });
  res.end(JSON.stringify(payload));
}

function normalizeNoteRecord(note) {
  const plainBody = stripHtml(note.body || "");

  return {
    id: note.id,
    title: stripHtml(note.title) || "Untitled note",
    folder: stripHtml(note.folder) || "Unfiled",
    account: stripHtml(note.account) || "Unknown account",
    folderKey: `${stripHtml(note.account) || "Unknown account"}/${stripHtml(note.folder) || "Unfiled"}`,
    createdAt: normalizeDateString(note.createdAt),
    modifiedAt: normalizeDateString(note.modifiedAt),
    preview: createPreview(plainBody),
    body: plainBody,
    sourceType: note.sourceType,
    passwordProtected: note.passwordProtected,
    deleted: Boolean(note.deleted)
  };
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(div|p|li|h1|h2|h3|h4|h5|h6|ul|ol)>/gi, "\n")
    .replace(/<li>/gi, "• ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function createPreview(value) {
  return String(value || "").slice(0, 280).trim();
}

function normalizeAnalysisObject(value) {
  const source = value && typeof value === "object" ? value : {};

  return {
    summary: ensureAnalysisString(source.summary),
    questionResponse: ensureAnalysisString(source.questionResponse),
    themes: ensureAnalysisStringArray(source.themes),
    actionItems: ensureAnalysisStringArray(source.actionItems),
    importantDates: ensureAnalysisStringArray(source.importantDates),
    risks: ensureAnalysisStringArray(source.risks)
  };
}

function ensureAnalysisString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function ensureAnalysisStringArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeDateString(value) {
  if (!value) {
    return "";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return date.toISOString();
}

function extractTextOutput(payload) {
  if (typeof payload.output_text === "string" && payload.output_text) {
    return payload.output_text;
  }

  if (!Array.isArray(payload.output)) {
    return "";
  }

  const textParts = [];

  for (const item of payload.output) {
    if (!Array.isArray(item.content)) {
      continue;
    }

    for (const contentItem of item.content) {
      if (contentItem.type === "output_text" && contentItem.text) {
        textParts.push(contentItem.text);
      }
    }
  }

  return textParts.join("\n").trim();
}

function buildFolderIndex(notes) {
  const map = new Map();

  for (const note of notes) {
    const key = note.folderKey;
    const current = map.get(key) || {
      key,
      account: note.account,
      folder: note.folder,
      count: 0
    };
    current.count += 1;
    map.set(key, current);
  }

  return Array.from(map.values()).sort((left, right) => {
    if (left.account !== right.account) {
      return left.account.localeCompare(right.account, undefined, {
        sensitivity: "base"
      });
    }

    return left.folder.localeCompare(right.folder, undefined, {
      sensitivity: "base"
    });
  });
}

function extractTextFromNoteData(hexValue, title, snippet) {
  if (!hexValue) {
    return snippet || "";
  }

  let raw;
  try {
    raw = gunzipSync(Buffer.from(hexValue, "hex"));
  } catch {
    return snippet || "";
  }

  const collected = extractReadableSegments(raw);
  if (collected.length === 0) {
    walkProtobufStrings(raw, collected, 0);
  }

  const cleaned = [];
  for (const value of collected) {
    for (const line of sanitizeExtractedLines(value, title)) {
      cleaned.push(line);
    }
  }

  if (cleaned.length === 0) {
    return snippet || "";
  }

  return cleaned.join("\n");
}

function extractReadableSegments(buffer) {
  const segments = [];
  let start = -1;

  for (let index = 0; index < buffer.length; index += 1) {
    const byte = buffer[index];

    if (start === -1) {
      if (isSegmentStartByte(byte)) {
        start = index;
      }
      continue;
    }

    if (!isSegmentBodyByte(byte)) {
      pushReadableSegment(buffer, start, index, segments);
      start = isSegmentStartByte(byte) ? index : -1;
    }
  }

  if (start !== -1) {
    pushReadableSegment(buffer, start, buffer.length, segments);
  }

  return segments;
}

function pushReadableSegment(buffer, start, end, output) {
  if (end - start < 4) {
    return;
  }

  let value = "";
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(start, end)
    );
  } catch {
    return;
  }

  if (value.trim()) {
    output.push(value);
  }
}

function isSegmentStartByte(byte) {
  return (
    byte === 0x09 ||
    byte === 0x0a ||
    (byte >= 0x20 && byte <= 0x7e) ||
    (byte >= 0xc2 && byte <= 0xf4)
  );
}

function isSegmentBodyByte(byte) {
  return (
    byte === 0x09 ||
    byte === 0x0a ||
    (byte >= 0x20 && byte <= 0x7e) ||
    (byte >= 0x80 && byte <= 0xbf) ||
    (byte >= 0xc2 && byte <= 0xf4)
  );
}

function walkProtobufStrings(buffer, output, depth) {
  if (depth > 6) {
    return;
  }

  let offset = 0;
  while (offset < buffer.length) {
    const key = readVarint(buffer, offset);
    if (!key) {
      return;
    }
    offset = key.nextOffset;

    switch (key.value & 7) {
      case 0: {
        const skipped = readVarint(buffer, offset);
        if (!skipped) {
          return;
        }
        offset = skipped.nextOffset;
        break;
      }
      case 1:
        offset += 8;
        break;
      case 2: {
        const length = readVarint(buffer, offset);
        if (!length) {
          return;
        }
        offset = length.nextOffset;
        const end = offset + length.value;
        if (end > buffer.length) {
          return;
        }
        const chunk = buffer.subarray(offset, end);
        offset = end;

        const maybeText = decodeUtf8(chunk);
        if (maybeText) {
          output.push(maybeText);
          break;
        }
        walkProtobufStrings(chunk, output, depth + 1);
        break;
      }
      case 5:
        offset += 4;
        break;
      default:
        return;
    }
  }
}

function readVarint(buffer, startOffset) {
  let result = 0;
  let shift = 0;
  let offset = startOffset;

  while (offset < buffer.length && shift < 35) {
    const byte = buffer[offset];
    result |= (byte & 0x7f) << shift;
    offset += 1;

    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: offset };
    }

    shift += 7;
  }

  return null;
}

function decodeUtf8(buffer) {
  if (buffer.length < 3) {
    return "";
  }

  let value = "";
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return "";
  }

  const normalized = value.replace(/\0/g, "").trim();
  if (!/[A-Za-z0-9\u00C0-\u024F\u0400-\u04FF]/.test(normalized)) {
    return "";
  }
  if (/[\uFFFD\u25A1\u25A0\u25FB\u25FC\u25FD\u25FE\u25FF]/u.test(normalized)) {
    return "";
  }
  if (/[\p{Cc}\p{Cs}\p{Co}]/u.test(normalized)) {
    return "";
  }

  return normalized;
}

function isMetadataString(value) {
  return (
    /^com\.apple\./.test(value) ||
    /^[0-9A-F]{8}-[0-9A-F-]{27,}$/i.test(value) ||
    /^[$][0-9A-F-]{8,}$/i.test(value)
  );
}

function appleNotesTimeToIso(rawValue) {
  const numeric = Number(rawValue);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return "";
  }

  return new Date((numeric + 978307200) * 1000).toISOString();
}

function normalizeFolderName(folderName, folderType) {
  if (Number(folderType) === 1) {
    return "Recently Deleted";
  }

  return stripHtml(String(folderName || "")) || "Unfiled";
}

function sanitizeExtractedLines(value, title) {
  return String(value || "")
    .replace(/\r/g, "\n")
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .filter((line) => !isMetadataString(line))
    .filter((line) => line !== title.trim())
    .filter((line) => !containsGarbageText(line))
    .filter((line) => hasEnoughSignal(line));
}

function containsGarbageText(value) {
  if (/[\uFFFD\u25A1\u25A0\u25FB-\u25FF]/u.test(value)) {
    return true;
  }

  const characters = [...value];
  const suspiciousCount = characters.filter((char) =>
    /[\p{Cc}\p{Cs}\p{Co}]/u.test(char)
  ).length;

  return suspiciousCount > 0;
}

function hasEnoughSignal(value) {
  const characters = [...value];
  const wordishCount = characters.filter((char) =>
    /[\p{L}\p{N}]/u.test(char)
  ).length;

  if (characters.length <= 2) {
    return wordishCount >= 2;
  }

  if (characters.length > 6 && wordishCount / characters.length < 0.25) {
    return false;
  }

  return wordishCount > 0;
}

function sortNotesByRecency(notes) {
  return [...notes].sort((left, right) => {
    const leftTime = noteTimestamp(left);
    const rightTime = noteTimestamp(right);
    return rightTime - leftTime;
  });
}

function noteTimestamp(note) {
  const value = Date.parse(note.modifiedAt || note.createdAt || "");
  return Number.isFinite(value) ? value : 0;
}

function trimNotesToCharBudget(notes) {
  let totalChars = 0;
  const result = [];

  for (const note of notes) {
    const compact = compactNoteForAnalysis(note);
    const estimatedChars = JSON.stringify(compact).length;

    if (
      result.length > 0 &&
      totalChars + estimatedChars > ANALYSIS_NOTE_CHAR_BUDGET
    ) {
      break;
    }

    result.push(note);
    totalChars += estimatedChars;
  }

  return result.length > 0 ? result : notes.slice(0, 1);
}

function compactNoteForAnalysis(note) {
  const body = String(note.body || "");
  const clippedBody =
    body.length > ANALYSIS_BODY_CHAR_LIMIT
      ? `${body.slice(0, ANALYSIS_BODY_CHAR_LIMIT)}\n[truncated]`
      : body;

  return {
    id: note.id,
    title: note.title,
    folder: note.folder,
    account: note.account,
    createdAt: note.createdAt,
    modifiedAt: note.modifiedAt,
    body: clippedBody
  };
}

function isContextLengthError(error) {
  return (
    error instanceof Error &&
    /context window|context_length_exceeded/i.test(error.message)
  );
}

function splitNoteIntoLines(note) {
  const bodyLines = String(note.body || "")
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  return bodyLines.map((text, index) => ({
    noteId: note.id,
    noteTitle: note.title,
    folder: note.folder,
    account: note.account,
    text,
    lineIndex: index,
    modifiedAt: note.modifiedAt,
    createdAt: note.createdAt
  }));
}

function summarizeFolders(notes) {
  const counts = new Map();

  for (const note of notes) {
    const key = note.folderKey;
    const current = counts.get(key) || {
      account: note.account,
      folder: note.folder,
      count: 0
    };
    current.count += 1;
    counts.set(key, current);
  }

  return Array.from(counts.values())
    .sort((left, right) => right.count - left.count)
    .slice(0, 5);
}

function buildLocalThemes(notes, topFolders) {
  const themes = [];

  for (const folder of topFolders.slice(0, 3)) {
    themes.push(
      `${folder.folder} in ${folder.account} is a main context area (${folder.count} notes).`
    );
  }

  const repeatedKeywords = extractRepeatedKeywords(notes).slice(0, 4);
  for (const keyword of repeatedKeywords) {
    themes.push(`Repeated keyword across notes: ${keyword}.`);
  }

  return themes.slice(0, 6);
}

function extractRepeatedKeywords(notes) {
  const stopwords = new Set([
    "about",
    "after",
    "again",
    "also",
    "been",
    "from",
    "have",
    "into",
    "just",
    "more",
    "notes",
    "that",
    "them",
    "they",
    "this",
    "with",
    "your",
    "were",
    "when",
    "will",
    "would",
    "there",
    "their",
    "what",
    "where",
    "which",
    "todo"
  ]);
  const counts = new Map();

  for (const note of notes) {
    const text = `${note.title}\n${note.folder}\n${note.preview || ""}`;
    const matches = text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{2,}/gu) || [];
    const seenInNote = new Set();

    for (const token of matches) {
      if (stopwords.has(token) || /^\d+$/.test(token)) {
        continue;
      }
      if (seenInNote.has(token)) {
        continue;
      }
      seenInNote.add(token);
      counts.set(token, (counts.get(token) || 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .filter(([, count]) => count > 1)
    .sort((left, right) => right[1] - left[1])
    .map(([token]) => token);
}

function extractLocalActionItems(lines) {
  const matcher =
    /^(?:[-*•]\s+|\[\s?\]\s*|\d+\.\s+)?(?:todo|to do|need to|must|should|follow up|call|email|send|buy|book|schedule|prepare|review|fix|update|renew|pay|submit|finish|complete)\b/i;

  return uniqueStrings(
    lines
      .filter((line) => matcher.test(line.text))
      .map((line) => `${line.noteTitle}: ${line.text}`)
      .slice(0, 12)
  );
}

function extractLocalDates(notes, lines) {
  const matches = [];
  const seen = new Set();
  const patterns = [
    /\b\d{4}-\d{2}-\d{2}\b/g,
    /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g
  ];

  for (const line of lines) {
    for (const pattern of patterns) {
      for (const match of line.text.matchAll(pattern)) {
        const value = `${match[0]} in ${line.noteTitle}`;
        if (!seen.has(value)) {
          seen.add(value);
          matches.push(value);
        }
      }
    }
  }

  if (matches.length > 0) {
    return matches.slice(0, 12);
  }

  return notes.slice(0, 6).map((note) => {
    const timestamp = note.modifiedAt || note.createdAt;
    return `${note.title}: ${formatDateForAnalysis(timestamp)}`;
  });
}

function extractLocalRisks(lines) {
  const riskMatcher =
    /\b(risk|issue|problem|blocker|blocked|urgent|delay|delayed|stuck|overdue|missing|failed|failure|debt|warning)\b/i;

  return uniqueStrings(
    lines
      .filter((line) => riskMatcher.test(line.text))
      .map((line) => `${line.noteTitle}: ${line.text}`)
      .slice(0, 10)
  );
}

function buildQuestionResponse(notes, lines, customQuestion) {
  if (!customQuestion) {
    return "Local agent mode is active. Add a custom question to focus the analysis.";
  }

  const keywords = extractQuestionKeywords(customQuestion);
  if (keywords.length === 0) {
    return `Local agent reviewed ${notes.length} notes for: ${customQuestion}`;
  }

  const scored = [];
  for (const line of lines) {
    const text = `${line.noteTitle}\n${line.text}`.toLowerCase();
    let score = 0;
    for (const keyword of keywords) {
      if (text.includes(keyword)) {
        score += 1;
      }
    }
    if (score > 0) {
      scored.push({
        score,
        text: `${line.noteTitle}: ${line.text}`,
        modifiedAt: line.modifiedAt || line.createdAt
      });
    }
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    return Date.parse(right.modifiedAt || "") - Date.parse(left.modifiedAt || "");
  });

  if (scored.length === 0) {
    return `No direct keyword matches were found for "${customQuestion}". The summary below reflects the broader note context instead.`;
  }

  return `Best local matches for "${customQuestion}": ${scored
    .slice(0, 5)
    .map((item) => item.text)
    .join(" | ")}`;
}

function extractQuestionKeywords(question) {
  const stopwords = new Set([
    "about",
    "after",
    "agent",
    "analyze",
    "analysis",
    "context",
    "find",
    "from",
    "into",
    "notes",
    "please",
    "show",
    "summarize",
    "tell",
    "them",
    "these",
    "those",
    "what",
    "when",
    "where",
    "which",
    "with"
  ]);

  return uniqueStrings(
    (question.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{2,}/gu) || []).filter(
      (token) => !stopwords.has(token)
    )
  );
}

function buildLocalSummary(
  notes,
  topFolders,
  actionItems,
  importantDates,
  risks,
  customQuestion
) {
  const range = describeNoteRange(notes);
  const folderSummary =
    topFolders.length > 0
      ? `Top folders: ${topFolders
          .slice(0, 3)
          .map((folder) => `${folder.folder} (${folder.count})`)
          .join(", ")}.`
      : "";
  const focus = customQuestion ? ` Focus question: ${customQuestion}.` : "";

  return `Local agent reviewed ${notes.length} selected notes.${range}${focus} ${folderSummary} Found ${actionItems.length} candidate action items, ${importantDates.length} date references, and ${risks.length} risk signals.`
    .replace(/\s+/g, " ")
    .trim();
}

function describeNoteRange(notes) {
  const timestamps = notes
    .map((note) => note.modifiedAt || note.createdAt)
    .filter(Boolean)
    .map((value) => Date.parse(value))
    .filter(Number.isFinite)
    .sort((left, right) => left - right);

  if (timestamps.length === 0) {
    return "";
  }

  const oldest = formatDateForAnalysis(new Date(timestamps[0]).toISOString());
  const newest = formatDateForAnalysis(
    new Date(timestamps[timestamps.length - 1]).toISOString()
  );

  return ` Notes span ${oldest} to ${newest}.`;
}

function formatDateForAnalysis(value) {
  if (!value) {
    return "unknown date";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "unknown date";
  }

  return date.toISOString().slice(0, 10);
}

function uniqueStrings(values) {
  return Array.from(new Set(values.filter(Boolean)));
}

function parseSource(value) {
  if (value === "folder") {
    return "folder";
  }

  if (value === "apple-notes") {
    return "apple-notes";
  }

  return DEFAULT_NOTES_SOURCE === "folder" ? "folder" : "apple-notes";
}

function parseAnalysisProvider(value) {
  if (value === "openai") {
    return "openai";
  }

  if (value === "local-agent") {
    return "local-agent";
  }

  return DEFAULT_ANALYSIS_PROVIDER === "openai"
    ? "openai"
    : "local-agent";
}

function loadDotEnv() {
  const envPath = join(process.cwd(), ".env");

  try {
    const content = readFileSync(envPath, "utf8");

    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }

      const separatorIndex = trimmed.indexOf("=");
      if (separatorIndex === -1) {
        continue;
      }

      const key = trimmed.slice(0, separatorIndex).trim();
      const value = trimmed.slice(separatorIndex + 1).trim();

      if (key && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch {
    return;
  }
}
