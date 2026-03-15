import { AppConfig } from "./src/server/config.mjs";
import {
  AnalysisNormalizer,
  ANALYSIS_RESPONSE_SCHEMA,
  AnalysisService,
  LocalAgentAnalysisProvider,
  OpenAIAnalysisProvider
} from "./src/server/analysis.mjs";
import {
  AppleNotesRepository,
  FolderNotesRepository,
  NoteDecoder,
  NoteRecordFactory,
  NotesService
} from "./src/server/notes.mjs";
import { NotesAppServer, StaticAssetServer } from "./src/server/http.mjs";

const config = AppConfig.fromEnv();
const normalizer = new AnalysisNormalizer();
const noteRecordFactory = new NoteRecordFactory();
const noteDecoder = new NoteDecoder();

const notesService = new NotesService({
  defaultSource: config.defaultNotesSource,
  appleNotesRepository: new AppleNotesRepository({
    dbPath: config.appleNotesDbPath,
    noteDecoder,
    noteRecordFactory
  }),
  folderNotesRepository: new FolderNotesRepository({
    directory: config.notesDirectory,
    noteRecordFactory
  })
});

const analysisService = new AnalysisService({
  defaultProvider: config.defaultAnalysisProvider,
  localProvider: new LocalAgentAnalysisProvider(),
  openAiProvider: new OpenAIAnalysisProvider({
    apiKey: config.openAiApiKey,
    model: config.openAiModel,
    noteCharBudget: config.analysisNoteCharBudget,
    bodyCharLimit: config.analysisBodyCharLimit,
    schema: ANALYSIS_RESPONSE_SCHEMA,
    normalizer
  }),
  normalizer
});

const appServer = new NotesAppServer({
  config,
  notesService,
  analysisService,
  staticAssetServer: new StaticAssetServer(config.publicDir)
});

appServer.start();
