import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export class AppConfig {
  static fromEnv() {
    loadDotEnv();

    return new AppConfig({
      host: process.env.HOST || "127.0.0.1",
      port: Number(process.env.PORT || 3000),
      openAiApiKey: process.env.OPENAI_API_KEY || "",
      openAiModel: process.env.OPENAI_MODEL || "gpt-5",
      defaultNotesSource: process.env.NOTES_SOURCE || "apple-notes",
      defaultAnalysisProvider:
        process.env.DEFAULT_ANALYSIS_PROVIDER || "local-agent",
      notesDirectory: process.env.NOTES_DIRECTORY || "",
      analysisNoteCharBudget: Number(
        process.env.ANALYSIS_NOTE_CHAR_BUDGET || 180000
      ),
      analysisBodyCharLimit: Number(
        process.env.ANALYSIS_BODY_CHAR_LIMIT || 12000
      ),
      appleNotesDbPath:
        process.env.APPLE_NOTES_DB_PATH ||
        join(
          homedir(),
          "Library",
          "Group Containers",
          "group.com.apple.notes",
          "NoteStore.sqlite"
        ),
      publicDir: join(process.cwd(), "public")
    });
  }

  constructor(values) {
    Object.assign(this, values);
  }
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
