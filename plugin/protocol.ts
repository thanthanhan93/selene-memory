// Shared worker <-> UI contract for the Bank Orca plugin.

export type Lane = 'triage' | 'todo' | 'ready' | 'running' | 'review' | 'blocked' | 'done';
export type BankFileKind = 'me' | 'guide' | 'howto' | 'gfile' | 'knowledge';
export type BankFileFormat = 'md' | 'json' | 'jsonl';
export type LearnMode = 'day' | 'file';
export type LearnDayKind = 'learn' | 'tidy';
export type LearnDayState = 'empty' | 'waiting' | 'failed' | 'done' | 'partly';
export type LearnDecisionStatus = 'waiting' | 'accepted' | 'rejected' | 'failed';
export type LearnRecommendation = 'accept' | 'reject';
export type LearnFileKind = 'me' | 'guide' | 'howto';
export type LearnFileStatus = 'all' | 'accepted' | 'rejected' | 'waiting';

export interface BankOpenEvent {
  path: string;
  id: string;
}

export interface BankLearnEvent {
  mode: LearnMode;
  key: string;
  id: string;
  number?: number;
  notifyOnly?: boolean;
}

export interface FileView {
  kind: 'file';
  path: string;
  id: string;
}

export interface LearnView {
  kind: 'learn';
  mode: LearnMode;
  key: string;
  id: string;
  number?: number;
}

export type CurrentView = FileView | LearnView;

export interface CardKid {
  id: string;
  key: string;
  title: string;
  done: boolean;
}

export interface KanbanCard {
  project: string;
  id: string;
  key: string;
  title: string;
  kind: string;
  lane: Lane;
  group: string;
  parent: string;
  parentLabel: string;
  family: string;
  familyColor: string;
  pr: number | null;
  prState: string | null;
  kids?: CardKid[];
  date?: string;
  changedMs?: number | null;
  waitsOn?: string;
  todoDone?: number;
  todoTotal?: number;
  pend?: boolean;
}

export interface BoardCard extends KanbanCard {
  assignee: string;
  waitsOn: string;
  ownerWait: boolean;
  tags: string[];
  todoDone: number;
  todoTotal: number;
  changedMs: number | null;
  idle: number | null;
  idleTier: string;
}

export interface DoneItem {
  project: string;
  id: string;
  key: string;
  title: string;
  kind: string;
  date: string;
  pr: number | null;
  prState: string | null;
  parent: string;
  parentLabel: string;
  family: string;
  familyColor: string;
}

export interface DoneSection {
  group: string;
  total: number;
  items: DoneItem[];
}

export interface BoardPickerProject {
  name: string;
  count: number;
}

export interface BoardPickerGroup {
  name: string;
  count: number;
  projects: BoardPickerProject[];
}

export interface BoardRequest {
  rev?: string;
  scope?: string;
  parent?: string;
  q?: string;
  doneMore?: number;
}

export interface BoardView {
  rev: string;
  schema: number;
  pollMs: number;
  lanes: Lane[];
  scope: string;
  parent: string;
  parentLabel: string;
  total: number;
  groups: BoardPickerGroup[];
  cards: BoardCard[];
  done: DoneSection[];
  keys: Record<string, { project: string; id: string }>;
  unchanged?: false;
}

export type BoardResponse = BoardView | { unchanged: true };

export interface TicketRequest {
  project: string;
  id: string;
}

export interface TicketTodo {
  on: boolean;
  text: string;
}

export interface TicketComment {
  d: string;
  h: string;
  w: string;
  t: string;
}

export interface TicketLogRef {
  name: string;
  label: string;
}

export interface TicketParent {
  id: string;
  key: string;
  title: string;
  done: boolean;
}

export interface TicketKid {
  id: string;
  key: string;
  title: string;
  done: boolean;
}

export interface TicketResponse {
  project: string;
  id: string;
  key: string;
  group: string;
  title: string;
  kind: string;
  done: boolean;
  doneDate: string;
  lane: Lane;
  assignee: string;
  created: string;
  waitsOn: string;
  intent: string;
  pr: number | null;
  prState: string | null;
  color: string;
  todos: TicketTodo[];
  comments: TicketComment[];
  notes: string;
  truncated: boolean;
  logs: TicketLogRef[];
  parent: TicketParent | null;
  kids: TicketKid[];
  family: string;
  familyColor: string;
  changedMs?: number | null;
}

export interface LogRequest {
  project: string;
  name: string;
}

export interface LogResponse {
  project: string;
  name: string;
  text: string;
  truncated: boolean;
}

export interface MoveRequest {
  project: string;
  id: string;
  status: string;
}

export interface MoveResponse {
  ok: boolean;
  message: string;
}

export interface BankFileRow {
  path: string;
  kind: BankFileKind;
  group: string;
  repo: string;
  name: string;
  summary: string;
  date: string;
  dead: boolean;
}

export interface FilesRequest {
  rev?: string;
}

export interface FilesView {
  unchanged?: false;
  rev: string;
  files: BankFileRow[];
  pollMs?: number;
}

export type FilesResponse = FilesView | { unchanged: true };

export interface FileRequest {
  path: string;
}

export interface FileResponse {
  path: string;
  kind: BankFileKind;
  group: string;
  repo: string;
  name: string;
  format: BankFileFormat;
  title: string;
  summary: string;
  invalidAt: string;
  date: string;
  body: string;
  truncated: boolean;
  raw: string;
  rawTruncated: boolean;
}

export interface BankSearchRequest {
  q: string;
  group?: string;
}

export interface BankSearchHit {
  path: string;
  kind: BankFileKind;
  group: string;
  repo: string;
  name: string;
  summary: string;
  before: string;
  hit: string;
  after: string;
}

export interface BankSearchResponse {
  total: number;
  results: BankSearchHit[];
}

export interface OpenFileRequest {
  path: string;
  notifyOnly?: boolean;
}

export interface OpenFileResponse {
  ok: true;
  path: string;
  id: string;
  opened: boolean;
  message: string;
}

export interface CurrentFileRequest {
  [key: string]: never;
}

export interface CurrentFileResponse {
  path: string;
  id: string;
}

export interface OpenLearnRequest {
  mode: LearnMode;
  key: string;
  number?: number;
  notifyOnly?: boolean;
}

export interface OpenLearnResponse {
  ok: true;
  mode: LearnMode;
  key: string;
  id: string;
  opened: boolean;
  message: string;
  number?: number;
}

export interface CurrentViewRequest {
  [key: string]: never;
}

export type CurrentViewResponse = CurrentView | null;

export interface LearnDaysRequest {
  rev?: string;
  group?: string;
}

export interface LearnDaySummary {
  day: string;
  kind: LearnDayKind;
  count: number;
  waiting: number;
  failed: number;
  accepted: number;
  rejected: number;
  state: LearnDayState;
}

export interface LearnFileSummary {
  target: string;
  kind: LearnFileKind;
  count: number;
  unapproved: number;
}

export interface LearnDaysView {
  unchanged: false;
  rev: string;
  pollMs: number;
  totalWaiting: number;
  neverRun: boolean;
  days: LearnDaySummary[];
  files: LearnFileSummary[];
}

export interface LearnDaysUnchanged {
  unchanged: true;
  rev: string;
  pollMs: number;
}

export type LearnDaysResponse = LearnDaysView | LearnDaysUnchanged;

export interface LearnDiffLine {
  sign: '+' | '-';
  text: string;
}

export interface LearnTarget {
  group?: string;
  target?: string;
  before?: string;
  text?: string;
  section?: string;
  ownerWords?: string;
  agentReply?: string;
  exists?: boolean;
}

export interface LearnSource {
  sourceId?: string;
  evidenceRef?: string;
  ownerWords?: string;
  agentReply?: string;
  at?: string;
  repo?: string;
  session?: string;
  missingEvidence?: boolean;
}

export interface LearnDecision {
  status: LearnDecisionStatus;
  reason?: string;
  at?: string;
}

export interface LearnPriorDecision {
  day?: string;
  number?: number;
  status?: string;
  at?: string;
  reason?: string;
  source?: string;
  rule?: string;
  unavailable?: true;
}

export interface LearnLine {
  day: string;
  number: number;
  op: string;
  title: string | null;
  situation: string | null;
  rule: string | null;
  reason: string | null;
  recommendation: LearnRecommendation | null;
  answers?: string[];
  evidenceIds?: string[];
  sources?: LearnSource[];
  notChecked?: string[];
  missingEvidence?: true;
  missingEvidenceRefs?: string[];
  priorDecision?: LearnPriorDecision;
  guidePointer?: string;
  decision: LearnDecision;
  targets: LearnTarget[];
  edits?: LearnTarget[];
  ownerWords?: string;
}

export interface LearnUnapprovedEdit {
  target: string;
  sha: string;
  shortSha: string;
  at: string;
  lines: LearnDiffLine[];
}

export interface LearnDayRequest {
  day: string;
}

export interface LearnDayResponse {
  day: string;
  state: LearnDayState;
  count: number;
  waiting: number;
  failed: number;
  recommendedCount: number;
  lines: LearnLine[];
  unapproved: LearnUnapprovedEdit[];
}

export interface LearnFileRequest {
  target: string;
  status?: LearnFileStatus;
  q?: string;
  offset?: number;
  limit?: number;
  nextLimit?: number;
  gitOffset?: number;
  gitLimit?: number;
}

export interface LearnFileHistoryEntry {
  sha: string;
  shortSha: string;
  at: string;
  subject: string;
  lines: LearnDiffLine[];
  unapproved: boolean;
  countsOnly?: true;
  root?: true;
  learn?: true;
  added: number;
  removed: number;
}

export interface LearnFileStatusCounts {
  all: number;
  accepted: number;
  rejected: number;
  waiting: number;
}

export interface LearnFileResponse {
  target: string;
  total: number;
  offset: number;
  limit: number;
  nextOffset?: number;
  lines: LearnLine[];
  statusCounts: LearnFileStatusCounts;
  history: LearnFileHistoryEntry[];
  historyHasMore: boolean;
  hasMore: boolean;
  nextMonth?: string | null;
  fileTotal?: number;
}

export interface LearnSearchRequest {
  q?: string;
  group?: string;
}

export interface LearnSearchHit {
  day: string;
  number: number;
  op: string;
  status: string;
  title: string | null;
  target: string;
  group: string;
  snippet: string;
}

export interface LearnSearchResponse {
  total: number;
  results: LearnSearchHit[];
}

export interface LearnDecideRequest {
  day: string;
  number: number;
  status: 'accepted' | 'rejected';
}

export type LearnDecideResponse =
  | { ok: true; day: string; number: number; status: 'accepted' | 'rejected' }
  | { ok: false; day: string; number: number; stale?: true; message: string };

export interface LearnApplyRecsRequest {
  day: string;
  numbers: number[];
}

export interface LearnApplyError {
  number: number;
  message: string;
}

export interface LearnApplyRecsResponse {
  ok: boolean;
  day: string;
  applied: number[];
  skipped: number;
  errors: LearnApplyError[];
}

export interface Requests {
  board: BoardRequest;
  ticket: TicketRequest;
  log: LogRequest;
  move: MoveRequest;
  files: FilesRequest;
  file: FileRequest;
  bankSearch: BankSearchRequest;
  openFile: OpenFileRequest;
  currentFile: CurrentFileRequest;
  openLearn: OpenLearnRequest;
  currentView: CurrentViewRequest;
  learnDays: LearnDaysRequest;
  learnDay: LearnDayRequest;
  learnFile: LearnFileRequest;
  learnSearch: LearnSearchRequest;
  learnDecide: LearnDecideRequest;
  learnApplyRecs: LearnApplyRecsRequest;
}

export interface Responses {
  board: BoardResponse;
  ticket: TicketResponse;
  log: LogResponse;
  move: MoveResponse;
  files: FilesResponse;
  file: FileResponse;
  bankSearch: BankSearchResponse;
  openFile: OpenFileResponse;
  currentFile: CurrentFileResponse;
  openLearn: OpenLearnResponse;
  currentView: CurrentViewResponse;
  learnDays: LearnDaysResponse;
  learnDay: LearnDayResponse;
  learnFile: LearnFileResponse;
  learnSearch: LearnSearchResponse;
  learnDecide: LearnDecideResponse;
  learnApplyRecs: LearnApplyRecsResponse;
}

export type RequestName = keyof Requests;

export interface BankUi {
  request: <K extends RequestName>(name: K, input: Requests[K]) => Promise<Responses[K]>;
  [key: string]: any;
}
