export type EndpointKind = 'lan' | 'tailscale' | 'tunnel' | 'custom' | 'relay';

export interface HostEndpoint {
  kind: EndpointKind;
  host: string;
  port: number;
  secure: boolean;
  basePath?: string;
}

export interface HostAppearance {
  icon: string;
  color: string;
}

export interface PairedHost {
  id: string;
  name: string;
  platform: string;
  deviceId?: string;
  appearance?: HostAppearance;
  endpoints: HostEndpoint[];
  pinnedEndpointKey?: string | null;
  lastConnectedAt: number;
  createdAt: number;
}

export interface HostIdentity {
  hostId: string;
  apiVersion: number;
}

export interface PairingOffer {
  v: 2;
  hostId: string;
  name: string;
  platform: string;
  endpoints: HostEndpoint[];
  token: string;
}

export interface PairDeviceRequest {
  name?: string;
  platform?: string;
}

export interface PairDeviceResponse {
  hostId: string;
  deviceId: string;
  token: string;
  credential: 'pairing-code' | 'password' | string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  path: string;
  kind: 'single_repo' | 'workspace' | 'scratch' | string;
  sessionPrefix: string;
  folderMissing?: boolean;
  orchestratorAgent?: string;
  resolveError?: string;
}

export interface ProjectDetail extends ProjectSummary {
  config?: Record<string, unknown>;
}

export interface SessionActivity {
  state?: 'active' | 'idle' | 'waiting_input' | 'blocked' | 'exited' | string;
  lastActivityAt?: string;
}

export interface SessionPRSummary {
  number?: number;
  title?: string;
  state?: string;
  url?: string;
  isDraft?: boolean;
}

export interface SessionView {
  id: string;
  projectId: string;
  displayName?: string;
  kind?: 'worker' | 'orchestrator' | string;
  mode?: 'chat' | 'tui' | string;
  status?: string;
  displayStatus?: string;
  kanbanColumn?: string;
  harness?: string;
  roleAgent?: string;
  model?: string;
  effort?: string;
  branch?: string;
  issueId?: string;
  isPinned?: boolean;
  pinnedAt?: string | null;
  isTerminated?: boolean;
  needsResume?: boolean;
  terminalHandleId?: string;
  terminalTitle?: string;
  previewUrl?: string;
  activity?: SessionActivity;
  prs?: SessionPRSummary[];
  createdAt?: string;
  updatedAt?: string;
  lastEventAt?: string;
  lastInteractionAt?: string | null;
  lastUserMessageAt?: string | null;
}

export interface SessionListQuery {
  project?: string;
  active?: boolean;
  orchestratorOnly?: boolean;
  fresh?: boolean;
  kind?: 'worker' | 'orchestrator';
  limit?: number;
  cursor?: string;
  prState?: 'open' | 'draft' | 'merged' | 'closed';
}

export interface SessionListResponse {
  sessions: SessionView[];
  nextCursor?: string;
  total?: number;
  version?: string;
  prState?: string;
}

export interface AttachmentInput {
  mimeType: string;
  data: string;
  uploadId?: string;
}

export interface SpawnSessionRequest {
  projectId: string;
  prompt?: string;
  displayName?: string;
  displayNameExplicit?: boolean;
  harness?: string;
  model?: string;
  effort?: string;
  approvalMode?: string;
  mode?: 'chat' | 'tui' | string;
  kind?: 'worker' | 'orchestrator' | string;
  branch?: string;
  baseBranch?: string;
  accountId?: string;
  fastMode?: boolean;
  autoCompactWindow?: string;
  attachments?: AttachmentInput[];
  clientRequestId?: string;
  async?: boolean;
}

export interface SpawnSessionResponse {
  session: SessionView;
  promptBytes?: number;
  systemPromptBytes?: number;
}

export interface DelegateTaskRequest {
  projectId: string;
  brief: string;
  agent?: string;
  model?: string;
  effort?: string;
  approvalMode?: string;
  mode?: string;
  branch?: string;
  baseBranch?: string;
  accountId?: string;
  fastMode?: boolean;
  attachments?: AttachmentInput[];
  clientRequestId?: string;
}

export interface DelegateTaskResponse {
  ok: boolean;
  orchestratorId?: string;
  workerId?: string;
}

export interface ConversationImageAttachment {
  mimeType: string;
  data: string;
}

export interface ConversationContentSummary {
  type: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  text?: string;
  comment?: string;
  annotationId?: string;
  annotationOrder?: number;
  sourceConversationId?: string;
  sourceMessageId?: string;
  sourceRevision?: number;
  snapshot?: Record<string, unknown>;
  fileReference?: Record<string, unknown>;
  /** Some hosts embed a small base64 payload directly; optional. */
  data?: string;
}

export type ConversationContentSummaryResponse = ConversationContentSummary;

export interface ConversationMessage {
  id: string;
  sequence: number;
  role: 'user' | 'assistant' | 'system' | string;
  kind?: string;
  text: string;
  turnId?: string;
  clientMessageId?: string;
  authoredByUser?: boolean;
  continuation?: boolean;
  streaming?: boolean;
  revision?: number;
  origin?: string;
  senderDisplayName?: string;
  senderSessionId?: string;
  createdAt?: string;
  /** Server-authoritative prompt blocks; old servers may return a wrapping object. */
  content?: ConversationContentSummary[] | Record<string, unknown>;
}

export interface ConversationActivity {
  id: string;
  sequence: number;
  kind?: string;
  activityKind?: 'approval' | 'user_input' | string;
  requestId?: string;
  turnId?: string;
  providerItemId?: string;
  status?: string;
  summary?: string;
  revision?: number;
  detail?: Record<string, unknown>;
  createdAt?: string;
}

export interface ConversationTurn {
  id: string;
  state?: string;
  providerTurnId?: string;
  requestedAt?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  errorMessage?: string;
  failureCode?: string;
  rolledBack?: boolean;
  hasHumanPrompt?: boolean;
}

export interface ConversationSettings {
  model?: string;
  reasoningEffort?: string;
  approvalMode?: string;
  fastMode?: boolean;
  planMode?: boolean;
  autoCompactWindow?: string;
}

export interface ConversationUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  contextUsed?: number;
  contextWindow?: number;
  cost?: number;
  currency?: string;
}

export interface ConversationSnapshot {
  conversationId: string;
  sessionId: string;
  mode?: string;
  controller?: string;
  harness?: string;
  title?: string;
  latestSequence: number;
  oldestSequence?: number;
  afterSequence?: number;
  hasMoreBefore: boolean;
  turns: ConversationTurn[];
  messages: ConversationMessage[];
  activities: ConversationActivity[];
  settings?: ConversationSettings;
  usage?: ConversationUsage;
  capabilities?: string[];
  threadState?: Record<string, unknown>;
  rateLimits?: Record<string, unknown>;
}

export interface ConversationQuery {
  beforeSequence?: number;
  afterSequence?: number;
  limit?: number;
  outputLimit?: number;
  /** Transport-level deadline; never serialized into the query string. */
  timeoutMs?: number;
}

export interface SendConversationMessageRequest {
  text: string;
  clientMessageId?: string;
  continuation?: boolean;
  attachments?: ConversationImageAttachment[];
  excerpts?: Record<string, unknown>[];
  fileReferences?: Record<string, unknown>[];
  resources?: Record<string, unknown>[];
}

export interface SendConversationMessageResponse {
  duplicate: boolean;
  turnId?: string;
  providerTurnId?: string;
  state?: string;
}

export interface SteerConversationRequest {
  text: string;
  clientMessageId?: string;
  attachments?: ConversationImageAttachment[];
  recoverOnly?: boolean;
  senderSessionId?: string;
}

export interface SteerOrSendResponse {
  outcome: 'steered' | 'sent' | string;
  duplicate: boolean;
  turnId?: string;
  providerTurnId?: string;
  state?: string;
  activityId?: string;
}

export interface HistoryTurn {
  userRequest: string;
  agentResponse: string;
  at: string;
  harness?: string;
}

export interface SessionHistoryResponse {
  turns: HistoryTurn[];
  total: number;
  offset: number;
}

export interface StageAttachmentsRequest {
  attachments: AttachmentInput[];
  draft?: boolean;
}

export interface StageAttachmentsResponse {
  paths: string[];
  sessionId: string;
}

export interface ResolveApprovalRequest {
  decisionId: string;
}

export interface ResolveInputRequest {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

export interface GlobalApprovalItem {
  id: string;
  sessionId?: string;
  action?: string;
  site?: string;
  summary?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface GlobalApprovalsResult {
  supported: boolean;
  pending: GlobalApprovalItem[];
}

export interface NotificationTarget {
  kind: 'session' | 'pr' | string;
  sessionId?: string;
  prUrl?: string;
}

export interface NotificationItem {
  id: string;
  type: string;
  title: string;
  body?: string;
  status?: 'unread' | 'read' | string;
  sessionId?: string;
  projectId?: string;
  prUrl?: string;
  target?: NotificationTarget | string;
  createdAt?: string;
  resolvedAt?: string | null;
}

export interface NotificationListQuery {
  status?: 'unread' | 'all' | 'unresolved';
  limit?: number;
  cursor?: string;
}

export interface NotificationListResponse {
  notifications: NotificationItem[];
  unreadCount: number;
  unresolvedCount: number;
  nextCursor?: string;
}

export interface AgentInfo {
  id: string;
  label?: string;
  authStatus?: string;
  usageCount?: number;
  lastUsedAt?: string;
}

export interface ListAgentsResponse {
  supported: AgentInfo[];
  installed: AgentInfo[];
  authorized: AgentInfo[];
}

export interface AgentModelInfo {
  id: string;
  label?: string;
  provider?: string;
  contextWindow?: number;
  defaultEffort?: string;
  efforts?: string[];
  isDefault?: boolean;
  supportsFast?: boolean;
  unavailableReason?: string;
}

export interface AgentModelsResponse {
  agentId: string;
  models: AgentModelInfo[];
  source?: string;
  stale?: boolean;
  refreshState?: string;
  warning?: string;
}

export interface AOStreamEvent {
  id?: string;
  event: string;
  rawData: string;
  data: unknown;
  receivedAt: number;
}
