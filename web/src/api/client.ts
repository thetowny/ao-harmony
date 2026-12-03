import { listGlobalApprovals, submitGlobalApprovalDecision } from './approvals';
import {
  compactConversation,
  getConversation,
  getConversationModels,
  getSessionHistory,
  interruptConversation,
  resolveConversationApproval,
  resolveConversationInput,
  sendConversationMessage,
  stageSessionAttachments,
  steerConversation,
  steerOrSendConversation,
  updateConversationSettings,
  updateConversationTitle,
} from './conversation';
import { AOHttpClient, type AOHttpClientConfig } from './httpClient';
import {
  clearNotifications,
  deleteNotification,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from './notifications';
import { fetchHostEndpoints, unpairDevice } from './pairing';
import { getProject, listProjects } from './projects';
import {
  deleteSession,
  delegateTask,
  getSession,
  killSession,
  listAgentModels,
  listAgents,
  listOrchestrators,
  listSessions,
  pinSession,
  renameSession,
  restoreSession,
  sendSessionInput,
  spawnOrchestrator,
  spawnSession,
  stopSessionTurn,
  unpinSession,
} from './sessions';
import type {
  ConversationQuery,
  ConversationSettings,
  DelegateTaskRequest,
  NotificationListQuery,
  ResolveApprovalRequest,
  ResolveInputRequest,
  SendConversationMessageRequest,
  SessionListQuery,
  SpawnSessionRequest,
  StageAttachmentsRequest,
  SteerConversationRequest,
} from './types';

/**
 * High-level facade over AOHttpClient for M1-2A (Projects/Sessions) and M1-2B (Chat/Approvals).
 */
export class AOApiClient {
  readonly http: AOHttpClient;

  constructor(config: AOHttpClientConfig) {
    this.http = new AOHttpClient(config);
  }

  // Endpoints & Device
  fetchEndpoints = () => fetchHostEndpoints(this.http);
  unpairDevice = (id: string) => unpairDevice(this.http, id);

  // Projects
  listProjects = () => listProjects(this.http);
  getProject = (projectId: string) => getProject(this.http, projectId);

  // Sessions & Orchestrators
  listSessions = (query?: SessionListQuery) => listSessions(this.http, query);
  getSession = (sessionId: string, options?: { timeoutMs?: number }) =>
    getSession(this.http, sessionId, options);
  spawnSession = (input: SpawnSessionRequest) => spawnSession(this.http, input);
  renameSession = (sessionId: string, displayName: string) =>
    renameSession(this.http, sessionId, displayName);
  deleteSession = (
    sessionId: string,
    options?: { cleanup?: boolean; keepArtifacts?: boolean },
  ) => deleteSession(this.http, sessionId, options);
  killSession = (sessionId: string) => killSession(this.http, sessionId);
  restoreSession = (sessionId: string) => restoreSession(this.http, sessionId);
  pinSession = (sessionId: string) => pinSession(this.http, sessionId);
  unpinSession = (sessionId: string) => unpinSession(this.http, sessionId);
  sendSessionInput = (
    sessionId: string,
    input: { message: string; attachment?: string; userAuthored?: boolean },
  ) => sendSessionInput(this.http, sessionId, input);
  stopSessionTurn = (sessionId: string) => stopSessionTurn(this.http, sessionId);
  listOrchestrators = (projectId?: string) => listOrchestrators(this.http, projectId);
  spawnOrchestrator = (input: {
    projectId: string;
    harness?: string;
    model?: string;
    effort?: string;
  }) => spawnOrchestrator(this.http, input);
  delegateTask = (input: DelegateTaskRequest) => delegateTask(this.http, input);
  listAgents = () => listAgents(this.http);
  listAgentModels = (agent: string) => listAgentModels(this.http, agent);

  // Conversation, Attachments & Conversation-level Approvals/Inputs
  getConversation = (sessionId: string, query?: ConversationQuery) =>
    getConversation(this.http, sessionId, query);
  getSessionHistory = (sessionId: string, query?: { offset?: number; limit?: number }) =>
    getSessionHistory(this.http, sessionId, query);
  sendConversationMessage = (sessionId: string, body: SendConversationMessageRequest) =>
    sendConversationMessage(this.http, sessionId, body);
  steerConversation = (sessionId: string, body: SteerConversationRequest) =>
    steerConversation(this.http, sessionId, body);
  steerOrSendConversation = (sessionId: string, body: SteerConversationRequest) =>
    steerOrSendConversation(this.http, sessionId, body);
  interruptConversation = (sessionId: string, turnId?: string) =>
    interruptConversation(this.http, sessionId, turnId);
  compactConversation = (sessionId: string) => compactConversation(this.http, sessionId);
  updateConversationTitle = (sessionId: string, title: string) =>
    updateConversationTitle(this.http, sessionId, title);
  getConversationModels = (sessionId: string) => getConversationModels(this.http, sessionId);
  updateConversationSettings = (sessionId: string, settings: ConversationSettings) =>
    updateConversationSettings(this.http, sessionId, settings);
  stageSessionAttachments = (sessionId: string, body: StageAttachmentsRequest) =>
    stageSessionAttachments(this.http, sessionId, body);
  resolveConversationApproval = (
    sessionId: string,
    requestId: string,
    body: ResolveApprovalRequest,
  ) => resolveConversationApproval(this.http, sessionId, requestId, body);
  resolveConversationInput = (
    sessionId: string,
    requestId: string,
    body: ResolveInputRequest,
  ) => resolveConversationInput(this.http, sessionId, requestId, body);

  // Global Approvals (404-safe degradation)
  listGlobalApprovals = () => listGlobalApprovals(this.http);
  submitGlobalApprovalDecision = (
    approvalId: string,
    decision: 'allow-once' | 'allow-site' | 'deny',
  ) => submitGlobalApprovalDecision(this.http, approvalId, decision);

  // Notifications
  listNotifications = (query?: NotificationListQuery) => listNotifications(this.http, query);
  markNotificationRead = (notificationId: string, status?: 'read' | 'unread') =>
    markNotificationRead(this.http, notificationId, status);
  deleteNotification = (notificationId: string) =>
    deleteNotification(this.http, notificationId);
  markAllNotificationsRead = () => markAllNotificationsRead(this.http);
  clearNotifications = () => clearNotifications(this.http);
}
