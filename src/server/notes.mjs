import { execFile } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

const execFileAsync = promisify(execFile);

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

export class NoteRecordFactory {
  create(rawNote) {
    const plainBody = this.#stripHtml(rawNote.body || "");

    return {
      id: rawNote.id,
      title: this.#stripHtml(rawNote.title) || "Untitled note",
      folder: this.#stripHtml(rawNote.folder) || "Unfiled",
      account: this.#stripHtml(rawNote.account) || "Unknown account",
      folderKey: `${this.#stripHtml(rawNote.account) || "Unknown account"}/${this.#stripHtml(rawNote.folder) || "Unfiled"}`,
      createdAt: this.#normalizeDateString(rawNote.createdAt),
      modifiedAt: this.#normalizeDateString(rawNote.modifiedAt),
      preview: String(plainBody || "").slice(0, 280).trim(),
      body: plainBody,
      sourceType: rawNote.sourceType,
      passwordProtected: Boolean(rawNote.passwordProtected),
      deleted: Boolean(rawNote.deleted)
    };
  }

  normalizeFolderName(folderName, folderType) {
    if (Number(folderType) === 1) {
      return "Recently Deleted";
    }

    return this.#stripHtml(String(folderName || "")) || "Unfiled";
  }

  appleNotesTimeToIso(rawValue) {
    const numeric = Number(rawValue);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return "";
    }

    return new Date((numeric + 978307200) * 1000).toISOString();
  }

  #normalizeDateString(value) {
    if (!value) {
      return "";
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "";
    }

    return date.toISOString();
  }

  #stripHtml(value) {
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
}

export class NoteDecoder {
  decode(hexValue, title, snippet) {
    if (!hexValue) {
      return snippet || "";
    }

    let raw;
    try {
      raw = gunzipSync(Buffer.from(hexValue, "hex"));
    } catch {
      return snippet || "";
    }

    const collected = this.#extractReadableSegments(raw);
    if (collected.length === 0) {
      this.#walkProtobufStrings(raw, collected, 0);
    }

    const cleaned = [];
    for (const value of collected) {
      for (const line of this.#sanitizeExtractedLines(value, title)) {
        cleaned.push(line);
      }
    }

    return cleaned.length > 0 ? cleaned.join("\n") : snippet || "";
  }

  #extractReadableSegments(buffer) {
    const segments = [];
    let start = -1;

    for (let index = 0; index < buffer.length; index += 1) {
      const byte = buffer[index];

      if (start === -1) {
        if (this.#isSegmentStartByte(byte)) {
          start = index;
        }
        continue;
      }

      if (!this.#isSegmentBodyByte(byte)) {
        this.#pushReadableSegment(buffer, start, index, segments);
        start = this.#isSegmentStartByte(byte) ? index : -1;
      }
    }

    if (start !== -1) {
      this.#pushReadableSegment(buffer, start, buffer.length, segments);
    }

    return segments;
  }

  #pushReadableSegment(buffer, start, end, output) {
    if (end - start < 4) {
      return;
    }

    try {
      const value = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(start, end)
      );
      if (value.trim()) {
        output.push(value);
      }
    } catch {
      return;
    }
  }

  #isSegmentStartByte(byte) {
    return (
      byte === 0x09 ||
      byte === 0x0a ||
      (byte >= 0x20 && byte <= 0x7e) ||
      (byte >= 0xc2 && byte <= 0xf4)
    );
  }

  #isSegmentBodyByte(byte) {
    return (
      byte === 0x09 ||
      byte === 0x0a ||
      (byte >= 0x20 && byte <= 0x7e) ||
      (byte >= 0x80 && byte <= 0xbf) ||
      (byte >= 0xc2 && byte <= 0xf4)
    );
  }

  #walkProtobufStrings(buffer, output, depth) {
    if (depth > 6) {
      return;
    }

    let offset = 0;
    while (offset < buffer.length) {
      const key = this.#readVarint(buffer, offset);
      if (!key) {
        return;
      }
      offset = key.nextOffset;

      switch (key.value & 7) {
        case 0: {
          const skipped = this.#readVarint(buffer, offset);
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
          const length = this.#readVarint(buffer, offset);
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

          const maybeText = this.#decodeUtf8(chunk);
          if (maybeText) {
            output.push(maybeText);
            break;
          }
          this.#walkProtobufStrings(chunk, output, depth + 1);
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

  #readVarint(buffer, startOffset) {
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

  #decodeUtf8(buffer) {
    if (buffer.length < 3) {
      return "";
    }

    try {
      const value = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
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
    } catch {
      return "";
    }
  }

  #sanitizeExtractedLines(value, title) {
    return String(value || "")
      .replace(/\r/g, "\n")
      .split(/\n+/)
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .filter((line) => !this.#isMetadataString(line))
      .filter((line) => line !== title.trim())
      .filter((line) => !this.#containsGarbageText(line))
      .filter((line) => this.#hasEnoughSignal(line));
  }

  #isMetadataString(value) {
    return (
      /^com\.apple\./.test(value) ||
      /^[0-9A-F]{8}-[0-9A-F-]{27,}$/i.test(value) ||
      /^[$][0-9A-F-]{8,}$/i.test(value)
    );
  }

  #containsGarbageText(value) {
    if (/[\uFFFD\u25A1\u25A0\u25FB-\u25FF]/u.test(value)) {
      return true;
    }

    return [...value].some((char) => /[\p{Cc}\p{Cs}\p{Co}]/u.test(char));
  }

  #hasEnoughSignal(value) {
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
}

export class AppleNotesRepository {
  constructor({ dbPath, noteDecoder, noteRecordFactory }) {
    this.dbPath = dbPath;
    this.noteDecoder = noteDecoder;
    this.noteRecordFactory = noteRecordFactory;
  }

  async load() {
    try {
      return await this.#loadFromDatabase();
    } catch (databaseError) {
      try {
        return await this.#loadViaAutomation();
      } catch {
        const detail =
          databaseError instanceof Error
            ? databaseError.message
            : String(databaseError);
        throw new Error(
          `Could not read Apple Notes. Database path checked: ${this.dbPath}. ${detail}`
        );
      }
    }
  }

  async #loadFromDatabase() {
    const { stdout, stderr } = await execFileAsync(
      "sqlite3",
      ["-json", this.dbPath, APPLE_NOTES_SQL],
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
        this.noteRecordFactory.create({
          id: String(row.id || ""),
          title: String(row.title || ""),
          folder: this.noteRecordFactory.normalizeFolderName(
            row.folder,
            row.folder_type
          ),
          account: String(row.account || "iCloud"),
          createdAt: this.noteRecordFactory.appleNotesTimeToIso(row.creation_date),
          modifiedAt: this.noteRecordFactory.appleNotesTimeToIso(
            row.modification_date
          ),
          body: this.noteDecoder.decode(row.data_hex, row.title, row.snippet),
          sourceType: "apple-notes-db",
          passwordProtected: false,
          deleted: Boolean(row.marked_for_deletion)
        })
      )
      .filter((note) => note.id);
  }

  async #loadViaAutomation() {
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
      .map((note) =>
        this.noteRecordFactory.create({
          id: String(note.id || ""),
          title: String(note.title || ""),
          folder: String(note.folder || ""),
          account: String(note.account || ""),
          createdAt: String(note.createdAt || ""),
          modifiedAt: String(note.modifiedAt || ""),
          body: String(note.body || ""),
          sourceType: "apple-notes",
          passwordProtected: Boolean(note.passwordProtected)
        })
      )
      .filter((note) => note.id);
  }
}

export class FolderNotesRepository {
  constructor({ directory, noteRecordFactory }) {
    this.directory = directory;
    this.noteRecordFactory = noteRecordFactory;
  }

  async load() {
    if (!this.directory) {
      throw new Error("Set NOTES_DIRECTORY to use folder mode.");
    }

    const entries = await readdir(this.directory, {
      recursive: true,
      withFileTypes: true
    });
    const noteFiles = entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((filePath) =>
        [".md", ".markdown", ".txt"].includes(extname(filePath).toLowerCase())
      )
      .sort((left, right) =>
        left.localeCompare(right, undefined, { sensitivity: "base" })
      );

    const notes = [];
    for (const filePath of noteFiles) {
      const body = await readFile(filePath, "utf8");
      const metadata = await stat(filePath);
      const relativePath = relative(this.directory, filePath);
      const segments = relativePath.split(sep);
      const title = segments.at(-1) || "Untitled note";
      const folderPath = segments.slice(0, -1).join("/");

      notes.push(
        this.noteRecordFactory.create({
          id: filePath,
          title,
          folder: folderPath || "Root",
          account: "Local folder",
          createdAt: metadata.birthtime.toISOString(),
          modifiedAt: metadata.mtime.toISOString(),
          body,
          sourceType: "folder",
          passwordProtected: false
        })
      );
    }

    return notes;
  }
}

export class NotesService {
  constructor({ defaultSource, appleNotesRepository, folderNotesRepository }) {
    this.defaultSource = defaultSource;
    this.appleNotesRepository = appleNotesRepository;
    this.folderNotesRepository = folderNotesRepository;
  }

  parseSource(value) {
    if (value === "folder") {
      return "folder";
    }

    if (value === "apple-notes") {
      return "apple-notes";
    }

    return this.defaultSource === "folder" ? "folder" : "apple-notes";
  }

  async loadNotes(source) {
    const parsedSource = this.parseSource(source);
    if (parsedSource === "folder") {
      return this.folderNotesRepository.load();
    }

    return this.appleNotesRepository.load();
  }

  buildFolderIndex(notes) {
    const map = new Map();

    for (const note of notes) {
      const current = map.get(note.folderKey) || {
        key: note.folderKey,
        account: note.account,
        folder: note.folder,
        count: 0
      };
      current.count += 1;
      map.set(note.folderKey, current);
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
}
