class NotesApiClient {
  async loadNotes(source) {
    const response = await fetch(`/api/notes?source=${encodeURIComponent(source)}`);
    return this.#readJson(response, "Could not load notes.");
  }

  async analyze(payload) {
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    return this.#readJson(response, "Analysis failed.");
  }

  async #readJson(response, fallbackMessage) {
    const payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.error || fallbackMessage);
    }

    return payload;
  }
}

class AnalysisRenderer {
  constructor(resultElement) {
    this.resultElement = resultElement;
  }

  renderPlain(text) {
    this.resultElement.textContent = text;
  }

  renderAnalysisResult(payload) {
    const metaParts = [
      `${payload.notesAnalyzed} analyzed`,
      this.#providerLabel(payload.provider, payload.model),
      payload.source
    ];

    if (payload.notesDropped > 0) {
      metaParts.push(`${payload.notesDropped} older notes skipped to fit context`);
    }

    this.resultElement.innerHTML = `
      <section class="analysis-meta">
        ${metaParts.map((part) => `<span>${escapeHtml(part)}</span>`).join("")}
      </section>
      ${this.#renderSection("Summary", payload.analysis.summary)}
      ${this.#renderSection("Question Response", payload.analysis.questionResponse)}
      ${this.#renderList("Themes", payload.analysis.themes)}
      ${this.#renderList("Action Items", payload.analysis.actionItems)}
      ${this.#renderList("Important Dates", payload.analysis.importantDates)}
      ${this.#renderList("Risks", payload.analysis.risks)}
    `;
  }

  #providerLabel(provider, model) {
    return provider === "local-agent" ? "local agent" : model || "OpenAI";
  }

  #renderSection(title, text) {
    if (!text) {
      return "";
    }

    return `
      <section class="analysis-section">
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(text)}</p>
      </section>
    `;
  }

  #renderList(title, items) {
    if (!Array.isArray(items) || items.length === 0) {
      return "";
    }

    return `
      <section class="analysis-section">
        <h3>${escapeHtml(title)}</h3>
        <ul>
          ${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}
        </ul>
      </section>
    `;
  }
}

class NotesApp {
  constructor(document, apiClient) {
    this.apiClient = apiClient;
    this.elements = this.#captureElements(document);
    this.analysisRenderer = new AnalysisRenderer(this.elements.resultBox);
    this.state = {
      notes: [],
      folders: [],
      selectedIds: new Set(),
      activeFolderKey: "ALL",
      activeNoteId: "",
      source: this.elements.sourceSelect.value,
      openaiConfigured: false
    };
  }

  init() {
    this.#bindEvents();
    this.loadNotes();
  }

  async loadNotes() {
    this.#setStatus("Loading notes...");
    this.analysisRenderer.renderPlain("No analysis yet.");
    this.state.activeFolderKey = "ALL";
    this.state.activeNoteId = "";
    this.state.selectedIds.clear();

    try {
      this.state.source = this.elements.sourceSelect.value;
      const payload = await this.apiClient.loadNotes(this.state.source);
      this.state.notes = payload.notes || [];
      this.state.folders = payload.folders || [];
      this.state.openaiConfigured = Boolean(payload.openaiConfigured);
      if (this.state.notes.length > 0) {
        this.state.activeNoteId = this.state.notes[0].id;
      }

      this.#syncAnalysisProviderAvailability();
      this.render();
      this.#setStatus(
        payload.openaiConfigured
          ? `Loaded ${this.state.notes.length} notes from ${payload.source}. Local agent and OpenAI are available.`
          : `Loaded ${this.state.notes.length} notes from ${payload.source}. Local agent is available; OpenAI needs OPENAI_API_KEY.`
      );
    } catch (error) {
      this.state.notes = [];
      this.state.folders = [];
      this.state.openaiConfigured = false;
      this.#syncAnalysisProviderAvailability();
      this.render();
      this.elements.notesList.innerHTML = `<p class="empty-state">${escapeHtml(error.message)}</p>`;
      this.elements.noteViewer.innerHTML =
        '<p class="empty-state">No note viewer available because the notes request failed.</p>';
      this.#setStatus("Failed");
    }
  }

  render() {
    const scopedNotes = this.#getScopedNotes();
    const visibleNotes = this.#filterByActiveFolder(scopedNotes);
    this.#ensureActiveNote(visibleNotes);
    this.#renderFolderTree(scopedNotes);
    this.#renderNotesList(visibleNotes);
    this.#renderNoteViewer();
    this.#renderSelectionSummary(visibleNotes);
  }

  async analyzeSelection() {
    const noteIds = Array.from(this.state.selectedIds);
    const provider = this.elements.analysisProviderSelect.value;

    if (noteIds.length === 0) {
      this.analysisRenderer.renderPlain("Select at least one note.");
      return;
    }

    this.#setStatus("Analyzing...");
    this.analysisRenderer.renderPlain(
      provider === "openai"
        ? "Sending selected notes to OpenAI..."
        : "Analyzing selected notes locally on this Mac..."
    );

    try {
      const payload = await this.apiClient.analyze({
        noteIds,
        question: this.elements.questionInput.value,
        source: this.state.source,
        provider
      });

      this.analysisRenderer.renderAnalysisResult(payload);
      if (payload.notesDropped > 0) {
        this.#setStatus(
          `Analyzed newest ${payload.notesAnalyzed} of ${payload.notesRequested} notes with ${this.#providerLabel(payload.provider, payload.model)}`
        );
      } else {
        this.#setStatus(
          `Analyzed ${payload.notesAnalyzed} notes from ${payload.source} with ${this.#providerLabel(payload.provider, payload.model)}`
        );
      }
    } catch (error) {
      this.analysisRenderer.renderPlain(error.message);
      this.#setStatus("Analysis failed");
    }
  }

  #captureElements(document) {
    return {
      refreshButton: document.querySelector("#refreshButton"),
      analyzeButton: document.querySelector("#analyzeButton"),
      sourceSelect: document.querySelector("#sourceSelect"),
      fromDateInput: document.querySelector("#fromDateInput"),
      toDateInput: document.querySelector("#toDateInput"),
      searchInput: document.querySelector("#searchInput"),
      selectVisibleButton: document.querySelector("#selectVisibleButton"),
      clearVisibleButton: document.querySelector("#clearVisibleButton"),
      selectFolderButton: document.querySelector("#selectFolderButton"),
      clearSelectionButton: document.querySelector("#clearSelectionButton"),
      folderTree: document.querySelector("#folderTree"),
      notesList: document.querySelector("#notesList"),
      noteViewer: document.querySelector("#noteViewer"),
      notesCountText: document.querySelector("#notesCountText"),
      resultBox: document.querySelector("#resultBox"),
      questionInput: document.querySelector("#questionInput"),
      analysisProviderSelect: document.querySelector("#analysisProviderSelect"),
      statusBadge: document.querySelector("#statusBadge"),
      selectionSummary: document.querySelector("#selectionSummary")
    };
  }

  #bindEvents() {
    this.elements.refreshButton.addEventListener("click", () => this.loadNotes());
    this.elements.analyzeButton.addEventListener("click", () =>
      this.analyzeSelection()
    );
    this.elements.sourceSelect.addEventListener("change", () => this.loadNotes());
    this.elements.fromDateInput.addEventListener("input", () => this.render());
    this.elements.toDateInput.addEventListener("input", () => this.render());
    this.elements.searchInput.addEventListener("input", () => this.render());
    this.elements.selectVisibleButton.addEventListener("click", () =>
      this.#applySelectionToVisible(true)
    );
    this.elements.clearVisibleButton.addEventListener("click", () =>
      this.#applySelectionToVisible(false)
    );
    this.elements.selectFolderButton.addEventListener("click", () =>
      this.#applySelectionToFolder(true)
    );
    this.elements.clearSelectionButton.addEventListener("click", () =>
      this.#clearSelection()
    );
  }

  #renderFolderTree(scopedNotes) {
    const counts = new Map();
    for (const note of scopedNotes) {
      counts.set(note.folderKey, (counts.get(note.folderKey) || 0) + 1);
    }

    const accounts = new Map();
    for (const folder of this.state.folders) {
      if (!accounts.has(folder.account)) {
        accounts.set(folder.account, []);
      }
      accounts.get(folder.account).push(folder);
    }

    let html = `
      <button class="folder-link ${this.state.activeFolderKey === "ALL" ? "is-active" : ""}" data-folder-key="ALL" type="button">
        <span>All notes</span>
        <strong>${scopedNotes.length}</strong>
      </button>
    `;

    for (const [account, folders] of accounts) {
      html += `<section class="folder-group"><h3>${escapeHtml(account)}</h3>`;
      for (const folder of folders) {
        html += `
          <button
            class="folder-link ${this.state.activeFolderKey === folder.key ? "is-active" : ""}"
            data-folder-key="${escapeHtml(folder.key)}"
            type="button"
          >
            <span>${escapeHtml(folder.folder)}</span>
            <strong>${counts.get(folder.key) || 0}</strong>
          </button>
        `;
      }
      html += "</section>";
    }

    this.elements.folderTree.innerHTML = html;
    for (const button of this.elements.folderTree.querySelectorAll("[data-folder-key]")) {
      button.addEventListener("click", () => {
        this.state.activeFolderKey = button.dataset.folderKey;
        this.render();
      });
    }
  }

  #renderNotesList(visibleNotes) {
    if (visibleNotes.length === 0) {
      this.elements.notesCountText.textContent = "No notes match the current filters.";
      this.elements.notesList.innerHTML =
        '<p class="empty-state">Change the folder, date range, or search query.</p>';
      return;
    }

    this.elements.notesCountText.textContent = `${visibleNotes.length} visible notes`;
    this.elements.notesList.innerHTML = visibleNotes
      .map((note) => {
        const dateLabel = this.#formatDate(note.modifiedAt || note.createdAt);
        const activeClass = note.id === this.state.activeNoteId ? " is-active" : "";
        const selected = this.state.selectedIds.has(note.id) ? "checked" : "";

        return `
          <article class="note-card${activeClass}" data-note-id="${escapeHtml(note.id)}">
            <label class="note-select">
              <input type="checkbox" data-select-note="${escapeHtml(note.id)}" ${selected} />
              <span>Select</span>
            </label>
            <button class="note-open" data-open-note="${escapeHtml(note.id)}" type="button">
              <div class="note-card-top">
                <strong>${escapeHtml(note.title)}</strong>
                <span>${escapeHtml(dateLabel)}</span>
              </div>
              <p>${escapeHtml(note.preview || "Empty note")}</p>
              <small>${escapeHtml(note.account)} / ${escapeHtml(note.folder)}</small>
            </button>
          </article>
        `;
      })
      .join("");

    for (const checkbox of this.elements.notesList.querySelectorAll("[data-select-note]")) {
      checkbox.addEventListener("change", () => {
        const noteId = checkbox.dataset.selectNote;
        this.#toggleSelection(noteId, checkbox.checked);
        this.#renderSelectionSummary(visibleNotes);
      });
    }

    for (const button of this.elements.notesList.querySelectorAll("[data-open-note]")) {
      button.addEventListener("click", () => {
        this.state.activeNoteId = button.dataset.openNote;
        this.render();
      });
    }
  }

  #renderNoteViewer() {
    const note = this.state.notes.find((item) => item.id === this.state.activeNoteId);

    if (!note) {
      this.elements.noteViewer.innerHTML =
        '<p class="empty-state">Select a note to see its full contents.</p>';
      return;
    }

    this.elements.noteViewer.innerHTML = `
      <header class="viewer-header">
        <h3>${escapeHtml(note.title)}</h3>
        <p>${escapeHtml(note.account)} / ${escapeHtml(note.folder)}</p>
        <div class="viewer-meta">
          <span>Created: ${escapeHtml(this.#formatDate(note.createdAt))}</span>
          <span>Modified: ${escapeHtml(this.#formatDate(note.modifiedAt))}</span>
        </div>
      </header>
      <pre class="viewer-body">${escapeHtml(note.body || "Empty note")}</pre>
    `;
  }

  #renderSelectionSummary(visibleNotes) {
    const visibleSelectedCount = visibleNotes.filter((note) =>
      this.state.selectedIds.has(note.id)
    ).length;

    this.elements.selectionSummary.textContent =
      `${this.state.selectedIds.size} selected (${visibleSelectedCount} visible)`;
  }

  #getScopedNotes() {
    const search = this.elements.searchInput.value.trim().toLowerCase();
    const fromDate = this.elements.fromDateInput.value
      ? new Date(`${this.elements.fromDateInput.value}T00:00:00`)
      : null;
    const toDate = this.elements.toDateInput.value
      ? new Date(`${this.elements.toDateInput.value}T23:59:59`)
      : null;

    return this.state.notes.filter((note) => {
      const effectiveDate = note.modifiedAt || note.createdAt;
      if (fromDate || toDate) {
        if (!effectiveDate) {
          return false;
        }

        const noteDate = new Date(effectiveDate);
        if (fromDate && noteDate < fromDate) {
          return false;
        }
        if (toDate && noteDate > toDate) {
          return false;
        }
      }

      if (!search) {
        return true;
      }

      const haystack =
        `${note.title}\n${note.preview}\n${note.body}\n${note.folder}\n${note.account}`.toLowerCase();
      return haystack.includes(search);
    });
  }

  #filterByActiveFolder(notes) {
    if (this.state.activeFolderKey === "ALL") {
      return notes;
    }

    return notes.filter((note) => note.folderKey === this.state.activeFolderKey);
  }

  #applySelectionToVisible(shouldSelect) {
    for (const note of this.#filterByActiveFolder(this.#getScopedNotes())) {
      this.#toggleSelection(note.id, shouldSelect);
    }
    this.render();
  }

  #applySelectionToFolder(shouldSelect) {
    if (this.state.activeFolderKey === "ALL") {
      return;
    }

    for (const note of this.#filterByActiveFolder(this.#getScopedNotes())) {
      this.#toggleSelection(note.id, shouldSelect);
    }
    this.render();
  }

  #clearSelection() {
    this.state.selectedIds.clear();
    this.render();
  }

  #toggleSelection(noteId, shouldSelect) {
    if (shouldSelect) {
      this.state.selectedIds.add(noteId);
    } else {
      this.state.selectedIds.delete(noteId);
    }
  }

  #ensureActiveNote(visibleNotes) {
    if (visibleNotes.some((note) => note.id === this.state.activeNoteId)) {
      return;
    }

    this.state.activeNoteId = visibleNotes[0]?.id || "";
  }

  #syncAnalysisProviderAvailability() {
    const openAiProviderOption = this.elements.analysisProviderSelect.querySelector(
      'option[value="openai"]'
    );

    openAiProviderOption.disabled = !this.state.openaiConfigured;
    openAiProviderOption.textContent = this.state.openaiConfigured
      ? "OpenAI"
      : "OpenAI (set OPENAI_API_KEY)";

    if (
      !this.state.openaiConfigured &&
      this.elements.analysisProviderSelect.value === "openai"
    ) {
      this.elements.analysisProviderSelect.value = "local-agent";
    }
  }

  #providerLabel(provider, model) {
    return provider === "local-agent" ? "local agent" : model || "OpenAI";
  }

  #setStatus(text) {
    this.elements.statusBadge.textContent = text;
  }

  #formatDate(value) {
    if (!value) {
      return "Unknown date";
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "Unknown date";
    }

    return date.toLocaleString();
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

new NotesApp(document, new NotesApiClient()).init();
