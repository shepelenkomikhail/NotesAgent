const refreshButton = document.querySelector("#refreshButton");
const analyzeButton = document.querySelector("#analyzeButton");
const sourceSelect = document.querySelector("#sourceSelect");
const fromDateInput = document.querySelector("#fromDateInput");
const toDateInput = document.querySelector("#toDateInput");
const searchInput = document.querySelector("#searchInput");
const selectVisibleButton = document.querySelector("#selectVisibleButton");
const clearVisibleButton = document.querySelector("#clearVisibleButton");
const selectFolderButton = document.querySelector("#selectFolderButton");
const clearSelectionButton = document.querySelector("#clearSelectionButton");
const folderTree = document.querySelector("#folderTree");
const notesList = document.querySelector("#notesList");
const noteViewer = document.querySelector("#noteViewer");
const notesCountText = document.querySelector("#notesCountText");
const resultBox = document.querySelector("#resultBox");
const questionInput = document.querySelector("#questionInput");
const analysisProviderSelect = document.querySelector("#analysisProviderSelect");
const statusBadge = document.querySelector("#statusBadge");
const selectionSummary = document.querySelector("#selectionSummary");
const openAiProviderOption = analysisProviderSelect.querySelector(
  'option[value="openai"]'
);

const state = {
  notes: [],
  folders: [],
  selectedIds: new Set(),
  activeFolderKey: "ALL",
  activeNoteId: "",
  source: sourceSelect.value,
  openaiConfigured: false
};

refreshButton.addEventListener("click", loadNotes);
analyzeButton.addEventListener("click", analyzeSelection);
sourceSelect.addEventListener("change", loadNotes);
fromDateInput.addEventListener("input", render);
toDateInput.addEventListener("input", render);
searchInput.addEventListener("input", render);
selectVisibleButton.addEventListener("click", () => applySelectionToVisible(true));
clearVisibleButton.addEventListener("click", () => applySelectionToVisible(false));
selectFolderButton.addEventListener("click", () => applySelectionToFolder(true));
clearSelectionButton.addEventListener("click", clearSelection);

loadNotes();

async function loadNotes() {
  setStatus("Loading notes...");
  renderPlainResult("No analysis yet.");
  state.activeFolderKey = "ALL";
  state.activeNoteId = "";
  state.selectedIds.clear();

  try {
    state.source = sourceSelect.value;
    const response = await fetch(
      `/api/notes?source=${encodeURIComponent(state.source)}`
    );
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error || "Could not load notes.");
    }

    state.notes = payload.notes || [];
    state.folders = payload.folders || [];
    state.openaiConfigured = Boolean(payload.openaiConfigured);
    if (state.notes.length > 0) {
      state.activeNoteId = state.notes[0].id;
    }

    syncAnalysisProviderAvailability();

    render();
    setStatus(
      payload.openaiConfigured
        ? `Loaded ${state.notes.length} notes from ${payload.source}. Local agent and OpenAI are available.`
        : `Loaded ${state.notes.length} notes from ${payload.source}. Local agent is available; OpenAI needs OPENAI_API_KEY.`
    );
  } catch (error) {
    state.notes = [];
    state.folders = [];
    state.openaiConfigured = false;
    syncAnalysisProviderAvailability();
    render();
    notesList.innerHTML = `<p class="empty-state">${escapeHtml(error.message)}</p>`;
    noteViewer.innerHTML =
      '<p class="empty-state">No note viewer available because the notes request failed.</p>';
    setStatus("Failed");
  }
}

function render() {
  const scopedNotes = getScopedNotes();
  const visibleNotes = filterByActiveFolder(scopedNotes);
  ensureActiveNote(visibleNotes);
  renderFolderTree(scopedNotes);
  renderNotesList(visibleNotes);
  renderNoteViewer();
  renderSelectionSummary(visibleNotes);
}

function renderFolderTree(scopedNotes) {
  const counts = new Map();
  for (const note of scopedNotes) {
    counts.set(note.folderKey, (counts.get(note.folderKey) || 0) + 1);
  }

  const accounts = new Map();
  for (const folder of state.folders) {
    if (!accounts.has(folder.account)) {
      accounts.set(folder.account, []);
    }
    accounts.get(folder.account).push(folder);
  }

  let html = `
    <button class="folder-link ${state.activeFolderKey === "ALL" ? "is-active" : ""}" data-folder-key="ALL" type="button">
      <span>All notes</span>
      <strong>${scopedNotes.length}</strong>
    </button>
  `;

  for (const [account, folders] of accounts) {
    html += `<section class="folder-group"><h3>${escapeHtml(account)}</h3>`;
    for (const folder of folders) {
      const count = counts.get(folder.key) || 0;
      html += `
        <button
          class="folder-link ${state.activeFolderKey === folder.key ? "is-active" : ""}"
          data-folder-key="${escapeHtml(folder.key)}"
          type="button"
        >
          <span>${escapeHtml(folder.folder)}</span>
          <strong>${count}</strong>
        </button>
      `;
    }
    html += "</section>";
  }

  folderTree.innerHTML = html;
  for (const button of folderTree.querySelectorAll("[data-folder-key]")) {
    button.addEventListener("click", () => {
      state.activeFolderKey = button.dataset.folderKey;
      render();
    });
  }
}

function renderNotesList(visibleNotes) {
  if (visibleNotes.length === 0) {
    notesCountText.textContent = "No notes match the current filters.";
    notesList.innerHTML =
      '<p class="empty-state">Change the folder, date range, or search query.</p>';
    return;
  }

  notesCountText.textContent = `${visibleNotes.length} visible notes`;
  notesList.innerHTML = visibleNotes
    .map((note) => {
      const dateLabel = formatDate(note.modifiedAt || note.createdAt);
      const activeClass = note.id === state.activeNoteId ? " is-active" : "";
      const selected = state.selectedIds.has(note.id) ? "checked" : "";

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

  for (const checkbox of notesList.querySelectorAll("[data-select-note]")) {
    checkbox.addEventListener("change", () => {
      const noteId = checkbox.dataset.selectNote;
      if (checkbox.checked) {
        state.selectedIds.add(noteId);
      } else {
        state.selectedIds.delete(noteId);
      }
      renderSelectionSummary(visibleNotes);
    });
  }

  for (const button of notesList.querySelectorAll("[data-open-note]")) {
    button.addEventListener("click", () => {
      state.activeNoteId = button.dataset.openNote;
      render();
    });
  }
}

function renderNoteViewer() {
  const note = state.notes.find((item) => item.id === state.activeNoteId);

  if (!note) {
    noteViewer.innerHTML =
      '<p class="empty-state">Select a note to see its full contents.</p>';
    return;
  }

  noteViewer.innerHTML = `
    <header class="viewer-header">
      <h3>${escapeHtml(note.title)}</h3>
      <p>${escapeHtml(note.account)} / ${escapeHtml(note.folder)}</p>
      <div class="viewer-meta">
        <span>Created: ${escapeHtml(formatDate(note.createdAt))}</span>
        <span>Modified: ${escapeHtml(formatDate(note.modifiedAt))}</span>
      </div>
    </header>
    <pre class="viewer-body">${escapeHtml(note.body || "Empty note")}</pre>
  `;
}

function renderSelectionSummary(visibleNotes) {
  const visibleSelectedCount = visibleNotes.filter((note) =>
    state.selectedIds.has(note.id)
  ).length;
  selectionSummary.textContent =
    `${state.selectedIds.size} selected (${visibleSelectedCount} visible)`;
}

function getScopedNotes() {
  const search = searchInput.value.trim().toLowerCase();
  const fromDate = fromDateInput.value
    ? new Date(`${fromDateInput.value}T00:00:00`)
    : null;
  const toDate = toDateInput.value ? new Date(`${toDateInput.value}T23:59:59`) : null;

  return state.notes.filter((note) => {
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

function filterByActiveFolder(notes) {
  if (state.activeFolderKey === "ALL") {
    return notes;
  }

  return notes.filter((note) => note.folderKey === state.activeFolderKey);
}

function applySelectionToVisible(shouldSelect) {
  for (const note of filterByActiveFolder(getScopedNotes())) {
    toggleSelection(note.id, shouldSelect);
  }
  render();
}

function applySelectionToFolder(shouldSelect) {
  if (state.activeFolderKey === "ALL") {
    return;
  }

  const targetNotes = filterByActiveFolder(getScopedNotes());

  for (const note of targetNotes) {
    toggleSelection(note.id, shouldSelect);
  }

  render();
}

function clearSelection() {
  state.selectedIds.clear();
  render();
}

function toggleSelection(noteId, shouldSelect) {
  if (shouldSelect) {
    state.selectedIds.add(noteId);
  } else {
    state.selectedIds.delete(noteId);
  }
}

async function analyzeSelection() {
  const noteIds = Array.from(state.selectedIds);
  const provider = analysisProviderSelect.value;
  if (noteIds.length === 0) {
    renderPlainResult("Select at least one note.");
    return;
  }

  setStatus("Analyzing...");
  renderPlainResult(
    provider === "openai"
      ? "Sending selected notes to OpenAI..."
      : "Analyzing selected notes locally on this Mac..."
  );

  try {
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        noteIds,
        question: questionInput.value,
        source: state.source,
        provider
      })
    });
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error || "Analysis failed.");
    }

    renderAnalysisResult(payload);
    if (payload.notesDropped > 0) {
      setStatus(
        `Analyzed newest ${payload.notesAnalyzed} of ${payload.notesRequested} notes with ${providerLabel(payload.provider, payload.model)}`
      );
    } else {
      setStatus(
        `Analyzed ${payload.notesAnalyzed} notes from ${payload.source} with ${providerLabel(payload.provider, payload.model)}`
      );
    }
  } catch (error) {
    renderPlainResult(error.message);
    setStatus("Analysis failed");
  }
}

function setStatus(text) {
  statusBadge.textContent = text;
}

function syncAnalysisProviderAvailability() {
  openAiProviderOption.disabled = !state.openaiConfigured;
  openAiProviderOption.textContent = state.openaiConfigured
    ? "OpenAI"
    : "OpenAI (set OPENAI_API_KEY)";

  if (!state.openaiConfigured && analysisProviderSelect.value === "openai") {
    analysisProviderSelect.value = "local-agent";
  }
}

function ensureActiveNote(visibleNotes) {
  if (visibleNotes.some((note) => note.id === state.activeNoteId)) {
    return;
  }

  state.activeNoteId = visibleNotes[0]?.id || "";
}

function formatDate(value) {
  if (!value) {
    return "Unknown date";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "Unknown date";
  }

  return date.toLocaleString();
}

function providerLabel(provider, model) {
  if (provider === "local-agent") {
    return "local agent";
  }

  return model || "OpenAI";
}

function renderPlainResult(text) {
  resultBox.textContent = text;
}

function renderAnalysisResult(payload) {
  const metaParts = [
    `${payload.notesAnalyzed} analyzed`,
    `${providerLabel(payload.provider, payload.model)}`,
    payload.source
  ];

  if (payload.notesDropped > 0) {
    metaParts.push(`${payload.notesDropped} older notes skipped to fit context`);
  }

  resultBox.innerHTML = `
    <section class="analysis-meta">
      ${metaParts.map((part) => `<span>${escapeHtml(part)}</span>`).join("")}
    </section>
    ${renderAnalysisSection("Summary", payload.analysis.summary)}
    ${renderAnalysisSection("Question Response", payload.analysis.questionResponse)}
    ${renderAnalysisList("Themes", payload.analysis.themes)}
    ${renderAnalysisList("Action Items", payload.analysis.actionItems)}
    ${renderAnalysisList("Important Dates", payload.analysis.importantDates)}
    ${renderAnalysisList("Risks", payload.analysis.risks)}
  `;
}

function renderAnalysisSection(title, text) {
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

function renderAnalysisList(title, items) {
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

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
