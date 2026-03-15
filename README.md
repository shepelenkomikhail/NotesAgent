# Mac Notes Analyzer

A small local Node app for macOS that:

1. Reads notes from Apple Notes through macOS automation, or from a local folder of `.md` and `.txt` files.
2. Shows the full note list with account, folder, created date, modified date, and full note contents.
3. Lets you navigate folders, search note text, and filter notes by date range.
4. Lets you bulk-select all visible notes or all notes in the current folder.
5. Can analyze the selected notes locally on your Mac, or send the selected notes to OpenAI.
6. Returns a structured analysis with themes, action items, dates, and risks.

## Requirements

- macOS with the Notes app
- Node.js 18+ with native `fetch`
- An `OPENAI_API_KEY`

## Run

```bash
cp .env.example .env
npm start
```

Then open [http://127.0.0.1:3000](http://127.0.0.1:3000).

## Source modes

- `NOTES_SOURCE=apple-notes`
  Reads from the local Notes database at `~/Library/Group Containers/group.com.apple.notes/NoteStore.sqlite`.
  This is where iCloud Notes are stored after they sync to your Mac, so it exposes the real folder structure.
- `NOTES_SOURCE=folder`
  Reads `.md`, `.markdown`, and `.txt` files from `NOTES_DIRECTORY`.

## Browsing and selection

- Folder sidebar groups notes by account and folder.
- Date filters use each note's modified date, or created date when modified date is missing.
- Search matches title, preview, body, folder, and account.
- The note viewer shows the complete text of the currently opened note.
- Analysis uses the notes you explicitly selected in the browser.
- `Local agent` mode keeps the analysis inside this app and does not send note content to OpenAI.
- `OpenAI` mode sends only the selected notes for remote analysis.
- Both providers return the same structured analysis shape: `summary`, `questionResponse`, `themes`, `actionItems`, `importantDates`, and `risks`.
- If the selected notes exceed the model context window, the app automatically retries with the newest subset of selected notes.

## Notes access

The preferred Apple Notes path now reads the local SQLite store directly, so it does not depend on Apple Events authorization to the Notes app.

For iCloud notes, they still need to be synced into the macOS Notes app on this Mac, because the app reads the local `NoteStore.sqlite` copy. If macOS blocks access to that path, grant Full Disk Access to Terminal or the app runtime you use to launch Node.

## OpenAI API choice

This app uses the Responses API with a JSON schema output format. OpenAI recommends the Responses API for new text-generation apps, especially when using reasoning models.

Docs used:

- [Responses guide](https://platform.openai.com/docs/guides/text?api-mode=responses)
- [JavaScript library setup](https://platform.openai.com/docs/libraries/javascript)
- [Responses API reference](https://platform.openai.com/docs/api-reference/responses/create?api-mode=responses)
- [Migrate to Responses](https://platform.openai.com/docs/guides/migrate-to-responses)
