export const ANALYSIS_RESPONSE_SCHEMA = {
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

export class AnalysisNormalizer {
  normalize(value) {
    const source = value && typeof value === "object" ? value : {};

    return {
      summary: this.#string(source.summary),
      questionResponse: this.#string(source.questionResponse),
      themes: this.#stringArray(source.themes),
      actionItems: this.#stringArray(source.actionItems),
      importantDates: this.#stringArray(source.importantDates),
      risks: this.#stringArray(source.risks)
    };
  }

  #string(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  #stringArray(value) {
    if (!Array.isArray(value)) {
      return [];
    }

    return value
      .filter((item) => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
}

export class AnalysisService {
  constructor({
    defaultProvider,
    localProvider,
    openAiProvider,
    normalizer
  }) {
    this.defaultProvider = defaultProvider;
    this.localProvider = localProvider;
    this.openAiProvider = openAiProvider;
    this.normalizer = normalizer;
  }

  parseProvider(value) {
    if (value === "openai") {
      return "openai";
    }

    if (value === "local-agent") {
      return "local-agent";
    }

    return this.defaultProvider === "openai" ? "openai" : "local-agent";
  }

  async analyze({ notes, provider, question }) {
    const parsedProvider = this.parseProvider(provider);
    const result =
      parsedProvider === "openai"
        ? await this.openAiProvider.analyze(notes, question)
        : this.localProvider.analyze(notes, question);

    return {
      ...result,
      analysis: this.normalizer.normalize(result.analysis),
      provider: parsedProvider
    };
  }
}

export class OpenAIAnalysisProvider {
  constructor({
    apiKey,
    model,
    noteCharBudget,
    bodyCharLimit,
    schema,
    normalizer
  }) {
    this.apiKey = apiKey;
    this.model = model;
    this.noteCharBudget = noteCharBudget;
    this.bodyCharLimit = bodyCharLimit;
    this.schema = schema;
    this.normalizer = normalizer;
  }

  async analyze(notes, customQuestion) {
    const question =
      customQuestion ||
      "Find themes, action items, important dates, and risks across these notes.";
    const orderedNotes = this.#sortNotesByRecency(notes);
    let analysisNotes = this.#trimNotesToCharBudget(orderedNotes);
    let lastError = null;

    while (analysisNotes.length > 0) {
      try {
        const analysis = await this.#requestAnalysis(analysisNotes, question);
        return {
          analysis: this.normalizer.normalize(analysis),
          notesUsed: analysisNotes.length,
          notesDropped: orderedNotes.length - analysisNotes.length
        };
      } catch (error) {
        lastError = error;
        if (!this.#isContextLengthError(error) || analysisNotes.length === 1) {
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

  async #requestAnalysis(notes, question) {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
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
                  notes.map((note) => this.#compactNote(note)),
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
            schema: this.schema
          }
        }
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`OpenAI request failed: ${response.status} ${errorText}`);
    }

    const payload = await response.json();
    const textOutput = this.#extractTextOutput(payload);

    if (!textOutput) {
      throw new Error("OpenAI response did not include output_text.");
    }

    return JSON.parse(textOutput);
  }

  #extractTextOutput(payload) {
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

  #sortNotesByRecency(notes) {
    return [...notes].sort((left, right) => {
      const leftTime = this.#noteTimestamp(left);
      const rightTime = this.#noteTimestamp(right);
      return rightTime - leftTime;
    });
  }

  #noteTimestamp(note) {
    const value = Date.parse(note.modifiedAt || note.createdAt || "");
    return Number.isFinite(value) ? value : 0;
  }

  #trimNotesToCharBudget(notes) {
    let totalChars = 0;
    const result = [];

    for (const note of notes) {
      const estimatedChars = JSON.stringify(this.#compactNote(note)).length;

      if (
        result.length > 0 &&
        totalChars + estimatedChars > this.noteCharBudget
      ) {
        break;
      }

      result.push(note);
      totalChars += estimatedChars;
    }

    return result.length > 0 ? result : notes.slice(0, 1);
  }

  #compactNote(note) {
    const body = String(note.body || "");
    const clippedBody =
      body.length > this.bodyCharLimit
        ? `${body.slice(0, this.bodyCharLimit)}\n[truncated]`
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

  #isContextLengthError(error) {
    return (
      error instanceof Error &&
      /context window|context_length_exceeded/i.test(error.message)
    );
  }
}

export class LocalAgentAnalysisProvider {
  analyze(notes, customQuestion) {
    const orderedNotes = this.#sortNotesByRecency(notes);
    const noteLines = orderedNotes.flatMap((note) => this.#splitNoteIntoLines(note));
    const topFolders = this.#summarizeFolders(orderedNotes);
    const themes = this.#buildThemes(orderedNotes, topFolders);
    const actionItems = this.#extractActionItems(noteLines);
    const importantDates = this.#extractImportantDates(orderedNotes, noteLines);
    const risks = this.#extractRisks(noteLines);
    const questionResponse = this.#buildQuestionResponse(
      orderedNotes,
      noteLines,
      customQuestion
    );

    return {
      analysis: {
        summary: this.#buildSummary(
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

  #sortNotesByRecency(notes) {
    return [...notes].sort((left, right) => {
      const leftTime = Date.parse(left.modifiedAt || left.createdAt || "");
      const rightTime = Date.parse(right.modifiedAt || right.createdAt || "");
      return (Number.isFinite(rightTime) ? rightTime : 0) -
        (Number.isFinite(leftTime) ? leftTime : 0);
    });
  }

  #splitNoteIntoLines(note) {
    return String(note.body || "")
      .split(/\n+/)
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .map((text, index) => ({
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

  #summarizeFolders(notes) {
    const counts = new Map();

    for (const note of notes) {
      const current = counts.get(note.folderKey) || {
        account: note.account,
        folder: note.folder,
        count: 0
      };
      current.count += 1;
      counts.set(note.folderKey, current);
    }

    return Array.from(counts.values())
      .sort((left, right) => right.count - left.count)
      .slice(0, 5);
  }

  #buildThemes(notes, topFolders) {
    const themes = [];

    for (const folder of topFolders.slice(0, 3)) {
      themes.push(
        `${folder.folder} in ${folder.account} is a main context area (${folder.count} notes).`
      );
    }

    for (const keyword of this.#extractRepeatedKeywords(notes).slice(0, 4)) {
      themes.push(`Repeated keyword across notes: ${keyword}.`);
    }

    return themes.slice(0, 6);
  }

  #extractRepeatedKeywords(notes) {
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
      const matches =
        `${note.title}\n${note.folder}\n${note.preview || ""}`
          .toLowerCase()
          .match(/[\p{L}\p{N}][\p{L}\p{N}-]{2,}/gu) || [];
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

  #extractActionItems(lines) {
    const matcher =
      /^(?:[-*•]\s+|\[\s?\]\s*|\d+\.\s+)?(?:todo|to do|need to|must|should|follow up|call|email|send|buy|book|schedule|prepare|review|fix|update|renew|pay|submit|finish|complete)\b/i;

    return this.#uniqueStrings(
      lines
        .filter((line) => matcher.test(line.text))
        .map((line) => `${line.noteTitle}: ${line.text}`)
        .slice(0, 12)
    );
  }

  #extractImportantDates(notes, lines) {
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
      return `${note.title}: ${this.#formatDate(timestamp)}`;
    });
  }

  #extractRisks(lines) {
    const matcher =
      /\b(risk|issue|problem|blocker|blocked|urgent|delay|delayed|stuck|overdue|missing|failed|failure|debt|warning)\b/i;

    return this.#uniqueStrings(
      lines
        .filter((line) => matcher.test(line.text))
        .map((line) => `${line.noteTitle}: ${line.text}`)
        .slice(0, 10)
    );
  }

  #buildQuestionResponse(notes, lines, customQuestion) {
    if (!customQuestion) {
      return "Local agent mode is active. Add a custom question to focus the analysis.";
    }

    const keywords = this.#extractQuestionKeywords(customQuestion);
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

  #extractQuestionKeywords(question) {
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

    return this.#uniqueStrings(
      (question.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{2,}/gu) || []).filter(
        (token) => !stopwords.has(token)
      )
    );
  }

  #buildSummary(notes, topFolders, actionItems, importantDates, risks, customQuestion) {
    const folderSummary =
      topFolders.length > 0
        ? `Top folders: ${topFolders
            .slice(0, 3)
            .map((folder) => `${folder.folder} (${folder.count})`)
            .join(", ")}.`
        : "";
    const focus = customQuestion ? ` Focus question: ${customQuestion}.` : "";

    return `Local agent reviewed ${notes.length} selected notes.${this.#describeNoteRange(notes)}${focus} ${folderSummary} Found ${actionItems.length} candidate action items, ${importantDates.length} date references, and ${risks.length} risk signals.`
      .replace(/\s+/g, " ")
      .trim();
  }

  #describeNoteRange(notes) {
    const timestamps = notes
      .map((note) => note.modifiedAt || note.createdAt)
      .filter(Boolean)
      .map((value) => Date.parse(value))
      .filter(Number.isFinite)
      .sort((left, right) => left - right);

    if (timestamps.length === 0) {
      return "";
    }

    return ` Notes span ${this.#formatDate(
      new Date(timestamps[0]).toISOString()
    )} to ${this.#formatDate(new Date(timestamps[timestamps.length - 1]).toISOString())}.`;
  }

  #formatDate(value) {
    if (!value) {
      return "unknown date";
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "unknown date";
    }

    return date.toISOString().slice(0, 10);
  }

  #uniqueStrings(values) {
    return Array.from(new Set(values.filter(Boolean)));
  }
}
