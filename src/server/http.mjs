import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

export class StaticAssetServer {
  constructor(publicDir) {
    this.publicDir = publicDir;
  }

  async serve(pathname, res) {
    const requestedPath = pathname === "/" ? "/index.html" : pathname;
    const safePath = normalize(requestedPath).replace(/^(\.\.[/\\])+/, "");
    const filePath = join(this.publicDir, safePath);
    const extension = extname(filePath);

    try {
      const content = await readFile(filePath);
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[extension] || "application/octet-stream"
      });
      res.end(content);
    } catch {
      this.sendJson(res, 404, { error: "Static asset not found." });
    }
  }

  sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8"
    });
    res.end(JSON.stringify(payload));
  }
}

export class NotesAppServer {
  constructor({ config, notesService, analysisService, staticAssetServer }) {
    this.config = config;
    this.notesService = notesService;
    this.analysisService = analysisService;
    this.staticAssetServer = staticAssetServer;
    this.server = http.createServer(this.#handleRequest.bind(this));
  }

  start() {
    this.server.listen(this.config.port, this.config.host, () => {
      console.log(
        `Mac Notes Analyzer listening on http://${this.config.host}:${this.config.port}`
      );
    });
  }

  async #handleRequest(req, res) {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);

      if (req.method === "GET" && url.pathname === "/api/notes") {
        return await this.#handleNotesRequest(url, res);
      }

      if (req.method === "POST" && url.pathname === "/api/analyze") {
        return await this.#handleAnalyzeRequest(req, res);
      }

      if (req.method === "GET") {
        return this.staticAssetServer.serve(url.pathname, res);
      }

      return this.staticAssetServer.sendJson(res, 404, { error: "Not found." });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unexpected server error.";
      return this.staticAssetServer.sendJson(res, 500, { error: message });
    }
  }

  async #handleNotesRequest(url, res) {
    const source = this.notesService.parseSource(url.searchParams.get("source"));
    const notes = await this.notesService.loadNotes(source);

    return this.staticAssetServer.sendJson(res, 200, {
      notes,
      folders: this.notesService.buildFolderIndex(notes),
      openaiConfigured: Boolean(this.config.openAiApiKey),
      source
    });
  }

  async #handleAnalyzeRequest(req, res) {
    const body = await this.#readJsonBody(req);
    const noteIds = Array.isArray(body.noteIds) ? body.noteIds : [];
    const customQuestion =
      typeof body.question === "string" ? body.question.trim() : "";
    const source = this.notesService.parseSource(body.source);
    const provider = this.analysisService.parseProvider(body.provider);

    if (noteIds.length === 0) {
      return this.staticAssetServer.sendJson(res, 400, {
        error: "Select at least one note."
      });
    }

    if (provider === "openai" && !this.config.openAiApiKey) {
      return this.staticAssetServer.sendJson(res, 400, {
        error: "OPENAI_API_KEY is not set."
      });
    }

    const notes = await this.notesService.loadNotes(source);
    const selectedNotes = notes.filter((note) => noteIds.includes(note.id));

    if (selectedNotes.length === 0) {
      return this.staticAssetServer.sendJson(res, 404, {
        error: "Selected notes were not found."
      });
    }

    const result = await this.analysisService.analyze({
      notes: selectedNotes,
      provider,
      question: customQuestion
    });

    return this.staticAssetServer.sendJson(res, 200, {
      analysis: result.analysis,
      notesAnalyzed: result.notesUsed,
      notesRequested: selectedNotes.length,
      notesDropped: result.notesDropped,
      model: provider === "openai" ? this.config.openAiModel : "local-agent",
      provider,
      source
    });
  }

  async #readJsonBody(req) {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }

    if (chunks.length === 0) {
      return {};
    }

    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
}
