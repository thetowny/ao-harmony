import type {
  AOStreamEvent,
  ConversationActivity,
  ConversationContentSummary,
  ConversationMessage,
  ConversationSnapshot,
  ConversationTurn,
  SessionView,
} from '../../api';
import type { PickedFile, PlatformBridge } from '../../bridge';

const LAST_SESSION_STORAGE_KEY = 'ao.harmony.last-chat-session.v1';

export interface ApprovalDecisionOption {
  id: string;
  label: string;
  description?: string;
  tone: 'approve' | 'deny' | 'secondary';
}

export interface ParsedApprovalInfo {
  requestId: string;
  toolName: string;
  command?: string;
  reason?: string;
  summary: string;
  argsPreview?: string;
  decisions: ApprovalDecisionOption[];
  isPending: boolean;
  resolvedDecision?: string;
}

export type InputScalarValue = string | number | boolean;

export interface InputChoiceOption {
  /** Stable UI key; string values keep their raw text for existing test ids. */
  value: string;
  /** Original JSON scalar, submitted verbatim (P1-17). */
  rawValue: InputScalarValue;
  label: string;
  description?: string;
}

export interface ParsedInputField {
  key: string;
  label: string;
  description?: string;
  required?: boolean;
  type: 'text' | 'select' | 'multiselect' | 'boolean';
  /** Schema-level value shape; drives submission (string vs number vs array). */
  valueType?: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  /** For enum-less array fields, item scalar type from schema.items.type. */
  itemValueType?: 'string' | 'number' | 'integer' | 'boolean';
  /** Non-empty when the schema field type cannot be safely edited on mobile. */
  unsupportedReason?: string;
  options?: InputChoiceOption[];
  /** Sibling schema property that carries the free-text "Other" answer. */
  customFieldKey?: string;
  customLabel?: string;
  defaultValue?: InputScalarValue;
}

export interface ParsedUserInputInfo {
  requestId: string;
  title: string;
  description?: string;
  fields: ParsedInputField[];
  isPending: boolean;
  isMultiSelect: boolean;
}

export type TimelineItem =
  | { kind: 'message'; sequence: number; key: string; message: ConversationMessage }
  | { kind: 'activity'; sequence: number; key: string; activity: ConversationActivity };

export type TimelineGroup =
  | { kind: 'message'; sequence: number; key: string; message: ConversationMessage }
  | { kind: 'activity'; sequence: number; key: string; activity: ConversationActivity }
  | {
      kind: 'activity_group';
      sequence: number;
      key: string;
      activities: ConversationActivity[];
    };

export interface SessionStatusBadgeMeta {
  key: 'running' | 'approval' | 'idle' | 'ended';
  label: string;
  bg: string;
  color: string;
  dot: string;
}

const CHAT_WAITING_KEYS = new Set([
  'waitinginput',
  'needsinput',
  'needsapproval',
  'approval',
  'pendingapproval',
  'blocked',
]);

const CHAT_WAITING_DISPLAY_KEYS = new Set([
  'needsinput',
  'blocked',
  'waitinginput',
  'approval',
  'pendingapproval',
]);

function normalizeStatusKey(value?: string | null): string {
  return (value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

export interface PendingDraftAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  dataBase64: string;
  isImage: boolean;
  previewUrl?: string;
}

export function normalizeConversationContent(
  content: ConversationMessage['content'],
): ConversationContentSummary[] {
  const parseList = (value: unknown): ConversationContentSummary[] => {
    if (!Array.isArray(value)) return [];
    const items: ConversationContentSummary[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const mimeType = typeof rec.mimeType === 'string' ? rec.mimeType : undefined;
      const type =
        typeof rec.type === 'string' && rec.type.trim()
          ? rec.type
          : mimeType?.toLowerCase().startsWith('image/')
            ? 'image'
            : 'resource';
      items.push({ ...(rec as object), type } as ConversationContentSummary);
    }
    return items;
  };

  if (Array.isArray(content)) return parseList(content);
  if (!content || typeof content !== 'object') return [];

  const wrapped = content as Record<string, unknown>;
  for (const key of ['items', 'content', 'attachments', 'images']) {
    const list = parseList(wrapped[key]);
    if (list.length > 0) return list;
  }
  if (typeof wrapped.type === 'string') return parseList([wrapped]);
  return [];
}

export function isImageContentItem(item: ConversationContentSummary): boolean {
  const type = (item.type || '').toLowerCase();
  if (type === 'image') return true;
  if ((item.mimeType || '').toLowerCase().startsWith('image/')) return true;
  if ((item.uri || '').toLowerCase().startsWith('data:image/')) return true;
  const nameOrUri = `${item.name || ''} ${item.uri || ''}`;
  return /\.(png|jpe?g|gif|webp|avif|bmp|svg)(?:[?#\s]|$)/i.test(nameOrUri);
}

export function saveLastOpenedSession(hostId: string | null, sessionId: string): void {
  if (!hostId || !sessionId || typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(LAST_SESSION_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    const next = typeof parsed === 'object' && parsed !== null ? { ...parsed } : {};
    next[hostId] = sessionId;
    window.localStorage.setItem(LAST_SESSION_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
}

export function loadLastOpenedSession(hostId: string | null): string | null {
  if (!hostId || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LAST_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const val = parsed?.[hostId];
    return typeof val === 'string' && val.trim() ? val : null;
  } catch {
    return null;
  }
}

export function isActivityPending(activity: ConversationActivity): boolean {
  const status = (activity.status || '').toLowerCase();
  if (
    status === 'resolved' ||
    status === 'completed' ||
    status === 'cancelled' ||
    status === 'failed' ||
    status === 'recovered'
  ) {
    return false;
  }
  return status === 'pending' || status === 'running' || status === '';
}

export function isApprovalActivity(activity: ConversationActivity): boolean {
  return activity.activityKind === 'approval';
}

export function isUserInputActivity(activity: ConversationActivity): boolean {
  return activity.activityKind === 'user_input';
}

/**
 * A message dispatched by a child/sibling session (typically `[from ao-...]`).
 * It must stay visible but must never render as the user's own blue bubble.
 */
export function isCrossSessionDispatchMessage(message: ConversationMessage): boolean {
  if (!message || !message.senderSessionId) return false;
  return /^\s*\[from ao-/i.test(message.text || '');
}

/**
 * P1-16: legacy daemon reports are only recognised when the message carries no
 * trustworthy metadata AND starts with the complete legacy report header. A
 * human quoting the marker, or an assistant explaining it in prose/code, must
 * never be hidden or reclassified.
 */
function hasLegacyAutomationHeader(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.startsWith('reports since your previous turn:') ||
    lower.startsWith('orchestrator pending messages in enqueue order.') ||
    text.startsWith('<system_message>')
  );
}

/**
 * Daemon/automation reports are injected as user-role messages by some
 * harnesses but are not the human's own words. Hide them by default and never
 * tint them as the blue user bubble.
 */
export function isAutomationReportMessage(message: ConversationMessage): boolean {
  if (!message) return false;

  // Explicit, authoritative metadata always wins over body keywords.
  if (message.authoredByUser === true) return false;
  if (message.role === 'system' || message.kind === 'system') return true;

  const origin = (message.origin || '').trim().toLowerCase();
  if (origin === 'automation' || origin === 'system') return true;
  if (message.role === 'assistant') return false;

  const text = (message.text || '').trim();
  if (!text) return false;

  // Cross-session dispatches are rendered by their own path, not hidden here.
  if (message.senderSessionId) return false;
  if (message.authoredByUser === false) {
    // Explicitly not authored by the user, but without an automation origin:
    // only a structurally complete legacy report qualifies.
    return hasLegacyAutomationHeader(text);
  }
  // Any explicit origin/kind means a modern producer is in control; do not
  // guess from the text.
  if (origin.length > 0 || message.kind) return false;
  if (message.role !== 'user') return false;

  // No metadata at all (legacy server): require the full report header at the
  // start, never a substring match anywhere in the body.
  return hasLegacyAutomationHeader(text);
}

export function hasPendingConversationAction(snapshot: ConversationSnapshot | null): boolean {
  if (!snapshot) return false;
  return snapshot.activities.some(
    (act) => (isApprovalActivity(act) || isUserInputActivity(act)) && isActivityPending(act),
  );
}

export function getActiveRunningTurn(snapshot: ConversationSnapshot | null): ConversationTurn | null {
  if (!snapshot) return null;
  for (let i = snapshot.turns.length - 1; i >= 0; i--) {
    const turn = snapshot.turns[i];
    const st = (turn.state || '').toLowerCase();
    if (st === 'running' || st === 'queued') {
      return turn;
    }
  }
  return null;
}

export function isConversationRunning(
  snapshot: ConversationSnapshot | null,
  session?: SessionView | null,
): boolean {
  if (snapshot) {
    const ctrl = (snapshot.controller || '').toLowerCase();
    if (ctrl === 'busy' || ctrl === 'connecting' || ctrl === 'recovering') return true;
    if (getActiveRunningTurn(snapshot)) return true;
    if (snapshot.messages.some((m) => m.streaming)) return true;
  }
  const sStatus = (session?.status || session?.displayStatus || '').toLowerCase();
  const actState = (session?.activity?.state || '').toLowerCase();
  return sStatus === 'working' || sStatus === 'running' || actState === 'active';
}

export function getSessionStatusMeta(
  session: SessionView | null | undefined,
  snapshot?: ConversationSnapshot | null,
): SessionStatusBadgeMeta {
  if (hasPendingConversationAction(snapshot ?? null)) {
    return {
      key: 'approval',
      label: '待审批',
      bg: 'var(--warning-soft)',
      color: 'var(--warning)',
      dot: 'var(--warning)',
    };
  }

  const actState = normalizeStatusKey(session?.activity?.state);
  const status = normalizeStatusKey(session?.status);
  const display = (session?.displayStatus || '').toLowerCase();
  const displayKey = normalizeStatusKey(session?.displayStatus);

  if (
    CHAT_WAITING_KEYS.has(actState) ||
    CHAT_WAITING_KEYS.has(status) ||
    CHAT_WAITING_DISPLAY_KEYS.has(displayKey) ||
    display.includes('审批') ||
    display.includes('需要输入')
  ) {
    return {
      key: 'approval',
      label: '待审批',
      bg: 'var(--warning-soft)',
      color: 'var(--warning)',
      dot: 'var(--warning)',
    };
  }

  if (session?.isTerminated || actState === 'exited' || status === 'exited' || status === 'killed') {
    return {
      key: 'ended',
      label: '已结束',
      bg: 'var(--surface-elevated)',
      color: 'var(--muted)',
      dot: 'var(--muted)',
    };
  }

  if (isConversationRunning(snapshot ?? null, session)) {
    return {
      key: 'running',
      label: '进行中',
      bg: 'var(--success-soft)',
      color: 'var(--success)',
      dot: 'var(--success)',
    };
  }

  return {
    key: 'idle',
    label: '空闲',
    bg: 'var(--accent-soft)',
    color: 'var(--accent)',
    dot: 'var(--accent)',
  };
}

export function mergeConversationSnapshots(
  existing: ConversationSnapshot | null,
  incoming: ConversationSnapshot,
  mode: 'replace' | 'prepend' | 'append' = 'replace',
): ConversationSnapshot {
  if (!existing || mode === 'replace') {
    return {
      ...incoming,
      messages: [...incoming.messages].sort((a, b) => a.sequence - b.sequence),
      activities: [...incoming.activities].sort((a, b) => a.sequence - b.sequence),
    };
  }

  const msgMap = new Map<string, ConversationMessage>();
  for (const msg of existing.messages) msgMap.set(msg.id, msg);
  for (const msg of incoming.messages) {
    const prev = msgMap.get(msg.id);
    if (!prev || (msg.revision ?? 0) >= (prev.revision ?? 0)) {
      msgMap.set(msg.id, msg);
    }
  }

  const actMap = new Map<string, ConversationActivity>();
  for (const act of existing.activities) actMap.set(act.id, act);
  for (const act of incoming.activities) {
    const prev = actMap.get(act.id);
    if (!prev || (act.revision ?? 0) >= (prev.revision ?? 0)) {
      actMap.set(act.id, act);
    }
  }

  const turnMap = new Map<string, ConversationTurn>();
  for (const turn of existing.turns) turnMap.set(turn.id, turn);
  for (const turn of incoming.turns) turnMap.set(turn.id, turn);

  const messages = Array.from(msgMap.values()).sort((a, b) => a.sequence - b.sequence);
  const activities = Array.from(actMap.values()).sort((a, b) => a.sequence - b.sequence);

  const seqs = [...messages.map((m) => m.sequence), ...activities.map((a) => a.sequence)];
  const oldestSequence =
    seqs.length > 0 ? Math.min(...seqs) : (incoming.oldestSequence ?? existing.oldestSequence);
  const latestSequence = Math.max(
    existing.latestSequence ?? 0,
    incoming.latestSequence ?? 0,
    seqs.length > 0 ? Math.max(...seqs) : 0,
  );

  return {
    ...existing,
    ...incoming,
    latestSequence,
    oldestSequence,
    hasMoreBefore:
      mode === 'prepend' ? incoming.hasMoreBefore : existing.hasMoreBefore,
    messages,
    activities,
    turns: Array.from(turnMap.values()),
  };
}

export function buildTimelineItems(snapshot: ConversationSnapshot | null): TimelineItem[] {
  if (!snapshot) return [];
  const items: TimelineItem[] = [];

  for (const message of snapshot.messages) {
    items.push({
      kind: 'message',
      sequence: message.sequence,
      key: `msg:${message.id}`,
      message,
    });
  }

  for (const activity of snapshot.activities) {
    items.push({
      kind: 'activity',
      sequence: activity.sequence,
      key: `act:${activity.id}`,
      activity,
    });
  }

  items.sort((a, b) => {
    if (a.sequence !== b.sequence) return a.sequence - b.sequence;
    if (a.kind === b.kind) return a.key.localeCompare(b.key);
    return a.kind === 'message' ? -1 : 1;
  });

  return items;
}

/**
 * Groups adjacent non-interactive activities into a single collapsible row.
 * Messages and approval/user_input activities (pending ApprovalCard or resolved
 * activity) always break the run, so a pending ApprovalCard can never fold.
 * A lone activity stays a plain TimelineItem so it keeps its compact detail row.
 */
export function buildTimelineGroups(items: TimelineItem[]): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  let pendingActivities: ConversationActivity[] = [];

  const flush = () => {
    if (pendingActivities.length === 0) return;
    if (pendingActivities.length === 1) {
      const activity = pendingActivities[0];
      groups.push({
        kind: 'activity',
        sequence: activity.sequence,
        key: `act:${activity.id}`,
        activity,
      });
    } else {
      const first = pendingActivities[0];
      groups.push({
        kind: 'activity_group',
        sequence: first.sequence,
        // P2-02: key strictly by the group's leading activity so streaming
        // trailing activities into the same run preserves React component
        // identity and keeps user-expanded groups open.
        key: `group:${first.id || first.sequence}`,
        activities: pendingActivities.slice(),
      });
    }
    pendingActivities = [];
  };

  for (const item of items) {
    if (item.kind === 'message') {
      flush();
      groups.push(item);
      continue;
    }

    const activity = item.activity;
    if (isApprovalActivity(activity) || isUserInputActivity(activity)) {
      // Pending cards and resolved interactive activities both break the run.
      flush();
      groups.push(item);
      continue;
    }

    pendingActivities.push(activity);
  }

  flush();
  return groups;
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function readFirstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function inferDecisionTone(id: string, label: string): 'approve' | 'deny' | 'secondary' {
  const hay = `${id} ${label}`.toLowerCase();
  if (
    hay.includes('deny') ||
    hay.includes('reject') ||
    hay.includes('decline') ||
    hay.includes('cancel') ||
    hay.includes('拒绝')
  ) {
    return 'deny';
  }
  if (
    hay.includes('approve') ||
    hay.includes('allow') ||
    hay.includes('accept') ||
    hay.includes('yes') ||
    hay.includes('批准') ||
    hay.includes('允许')
  ) {
    return hay.includes('session') || hay.includes('always') || hay.includes('site')
      ? 'secondary'
      : 'approve';
  }
  return 'secondary';
}

export function parseApprovalActivity(activity: ConversationActivity): ParsedApprovalInfo {
  const detail = asRecord(activity.detail);
  const requestId =
    activity.requestId ||
    readFirstString(detail, ['requestId', 'request_id', 'approvalId', 'id']) ||
    activity.id;

  const toolName =
    readFirstString(detail, ['toolName', 'tool', 'action', 'name', 'title', 'kind']) ||
    '工具执行权限';

  const command = readFirstString(detail, ['command', 'cmd', 'shellCommand', 'path', 'target']);
  const reason = readFirstString(detail, ['reason', 'description', 'message', 'explanation']);
  const summary = activity.summary?.trim() || reason || `请求执行 ${toolName}`;

  const rawArgs =
    detail.arguments ?? detail.args ?? detail.input ?? detail.params ?? detail.parameters;
  let argsPreview: string | undefined;
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    argsPreview = rawArgs.trim();
  } else if (rawArgs && typeof rawArgs === 'object') {
    try {
      argsPreview = JSON.stringify(rawArgs, null, 2);
    } catch {
      argsPreview = undefined;
    }
  }

  const rawDecisions = detail.decisions ?? detail.options ?? detail.choices;
  const decisions: ApprovalDecisionOption[] = [];

  if (Array.isArray(rawDecisions)) {
    for (const item of rawDecisions) {
      if (typeof item === 'string' && item.trim()) {
        decisions.push({
          id: item.trim(),
          label: item.trim(),
          tone: inferDecisionTone(item, item),
        });
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const id = readFirstString(rec, ['id', 'decisionId', 'value', 'key']);
        const label = readFirstString(rec, ['label', 'title', 'name', 'text']) || id;
        if (id && label) {
          decisions.push({
            id,
            label,
            description: readFirstString(rec, ['description', 'detail']),
            tone: inferDecisionTone(id, label),
          });
        }
      }
    }
  }

  if (decisions.length === 0) {
    decisions.push(
      { id: 'approve_once', label: '批准', tone: 'approve' },
      { id: 'deny', label: '拒绝', tone: 'deny' },
    );
  }

  const resolvedDecision = readFirstString(detail, [
    'resolvedDecision',
    'decisionId',
    'decision',
    'outcome',
  ]);

  return {
    requestId,
    toolName,
    command,
    reason,
    summary,
    argsPreview,
    decisions,
    isPending: isActivityPending(activity),
    resolvedDecision,
  };
}

const CUSTOM_ANSWER_META_KEY = '_askUserQuestionCustomAnswer';

function readScalarString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function readScalarValue(value: unknown): InputScalarValue | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  return undefined;
}

/**
 * UI keys keep raw strings intact; non-string scalars get a type prefix so a
 * numeric `1` never collides with the string `"1"`.
 */
function scalarToKey(value: InputScalarValue): string {
  if (typeof value === 'number') return `n:${value}`;
  if (typeof value === 'boolean') return `b:${value}`;
  return value;
}

function scalarIdentity(value: InputScalarValue): string {
  return `${typeof value}:${String(value)}`;
}

/** Parse oneOf/anyOf entries ({const,title,description}) and scalar arrays. */
function parseChoiceOptions(source: unknown): InputChoiceOption[] {
  if (!Array.isArray(source)) return [];
  const options: InputChoiceOption[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const scalar = readScalarValue(entry);
    if (scalar !== undefined) {
      const identity = scalarIdentity(scalar);
      if (seen.has(identity)) continue;
      seen.add(identity);
      options.push({ value: scalarToKey(scalar), rawValue: scalar, label: String(scalar) });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawValue =
      readScalarValue(rec.const) ??
      readScalarValue(rec.value) ??
      readScalarValue(rec.id);
    if (rawValue === undefined) continue;
    const identity = scalarIdentity(rawValue);
    if (seen.has(identity)) continue;
    seen.add(identity);
    options.push({
      value: scalarToKey(rawValue),
      rawValue,
      label: readFirstString(rec, ['title', 'label', 'name']) || String(rawValue),
      description: readFirstString(rec, ['description']),
    });
  }
  return options;
}

/** enum values with optional enumNames labels. */
function parseEnumOptions(source: Record<string, unknown>): InputChoiceOption[] {
  const rawEnum = Array.isArray(source.enum) ? source.enum : [];
  if (rawEnum.length === 0) return [];
  const names = Array.isArray(source.enumNames) ? source.enumNames : [];
  const options: InputChoiceOption[] = [];
  const seen = new Set<string>();
  rawEnum.forEach((entry, index) => {
    if (entry && typeof entry === 'object') {
      for (const option of parseChoiceOptions([entry])) {
        const identity = scalarIdentity(option.rawValue);
        if (!seen.has(identity)) {
          seen.add(identity);
          options.push(option);
        }
      }
      return;
    }
    const rawValue = readScalarValue(entry);
    if (rawValue === undefined) return;
    const identity = scalarIdentity(rawValue);
    if (seen.has(identity)) return;
    seen.add(identity);
    options.push({
      value: scalarToKey(rawValue),
      rawValue,
      label: readScalarString(names[index]) || String(rawValue),
    });
  });
  return options;
}

function parseOptionsFrom(source: Record<string, unknown>): InputChoiceOption[] {
  if (Array.isArray(source.oneOf)) return parseChoiceOptions(source.oneOf);
  if (Array.isArray(source.anyOf)) return parseChoiceOptions(source.anyOf);
  return parseEnumOptions(source);
}

export function parseUserInputActivity(activity: ConversationActivity): ParsedUserInputInfo {
  const detail = asRecord(activity.detail);
  const requestId =
    activity.requestId ||
    readFirstString(detail, ['requestId', 'request_id', 'inputId', 'id']) ||
    activity.id;

  const title =
    readFirstString(detail, ['title', 'question', 'prompt', 'header', 'message']) ||
    activity.summary?.trim() ||
    '需要你的输入确认';

  const description = readFirstString(detail, ['description', 'subtitle', 'hint', 'context']);
  const detailIsMulti = Boolean(detail.multiSelect || detail.is_multi_select || detail.multiple);

  const fields: ParsedInputField[] = [];

  // 1. Check structured questions[] array (common in agent elicitation)
  if (Array.isArray(detail.questions)) {
    detail.questions.forEach((rawQ, idx) => {
      const q = asRecord(rawQ);
      const key = readFirstString(q, ['id', 'key', 'name']) || `question_${idx + 1}`;
      const label = readFirstString(q, ['question', 'label', 'prompt', 'title']) || `问题 ${idx + 1}`;
      const qOpts = Array.isArray(q.options) ? q.options : Array.isArray(q.choices) ? q.choices : [];
      let options = parseChoiceOptions(qOpts);
      if (options.length === 0) options = parseOptionsFrom(q);
      if (options.length === 0 && q.type === 'array') {
        options = parseOptionsFrom(asRecord(q.items));
      }
      const qType = typeof q.type === 'string' ? q.type : '';
      const qArrayItems = asRecord(q.items);
      const qItemType = typeof qArrayItems.type === 'string' ? qArrayItems.type : '';
      const multi = qType === 'array' || q.multiSelect === true || q.multiple === true;
      const valueType: ParsedInputField['valueType'] =
        qType === 'integer'
          ? 'integer'
          : qType === 'number'
            ? 'number'
            : qType === 'boolean'
              ? 'boolean'
              : multi
                ? 'array'
                : 'string';
      const itemValueType: ParsedInputField['itemValueType'] =
        qItemType === 'integer'
          ? 'integer'
          : qItemType === 'number'
            ? 'number'
            : qItemType === 'boolean'
              ? 'boolean'
              : 'string';
      const unsupportedReason =
        qType === 'object' || qType === 'null'
          ? `暂不支持 ${qType} 类型字段，请在桌面端回答`
          : qType === 'array' && (qItemType === 'object' || qItemType === 'array' || qItemType === 'null')
            ? `暂不支持元素类型为 ${qItemType} 的数组字段，请在桌面端回答`
            : undefined;
      fields.push({
        key,
        label,
        description: readFirstString(q, ['description']),
        required: q.required !== false,
        type:
          options.length > 0
            ? multi
              ? 'multiselect'
              : 'select'
            : qType === 'boolean'
              ? 'boolean'
              : 'text',
        valueType,
        itemValueType: valueType === 'array' ? itemValueType : undefined,
        unsupportedReason,
        options: options.length > 0 ? options : undefined,
        defaultValue: readScalarValue(q.default),
      });
    });
  }

  // 2. Check top-level options / choices
  if (fields.length === 0) {
    const rawOptions = Array.isArray(detail.options)
      ? detail.options
      : Array.isArray(detail.choices)
        ? detail.choices
        : [];
    const options = parseChoiceOptions(rawOptions);
    if (options.length > 0) {
      fields.push({
        key: 'answer',
        label: title,
        required: true,
        type: detailIsMulti ? 'multiselect' : 'select',
        valueType: detailIsMulti ? 'array' : 'string',
        options,
      });
    }
  }

  // 3. Check MCP elicitation requestedSchema.properties
  if (fields.length === 0) {
    const schema = asRecord(detail.requestedSchema ?? detail.schema);
    const props = asRecord(schema.properties);
    const requiredList = Array.isArray(schema.required)
      ? schema.required.filter((r): r is string => typeof r === 'string')
      : [];

    // Map marked "Other" siblings to their parent question. They are not
    // standalone fields: requesting an answer is the parent's last option.
    const customByParent = new Map<string, string>();
    const customLabels = new Map<string, string>();
    const boundCustomKeys = new Set<string>();
    for (const [key, rawProp] of Object.entries(props)) {
      const prop = asRecord(rawProp);
      const marker = asRecord(asRecord(prop._meta)[CUSTOM_ANSWER_META_KEY]);
      if (marker.isCustomAnswer !== true) continue;
      const parent = typeof marker.questionId === 'string' ? marker.questionId : '';
      if (!parent || parent === key || !props[parent] || customByParent.has(parent)) continue;
      const parentProp = asRecord(props[parent]);
      const parentType = typeof parentProp.type === 'string' ? parentProp.type : '';
      const parentOptions =
        parentType === 'array'
          ? parseOptionsFrom(asRecord(parentProp.items))
          : parseOptionsFrom(parentProp);
      // Only hide the custom sibling when the parent actually renders choice
      // options where the bound "Other" entry can be chosen.
      if (parentOptions.length === 0) continue;
      customByParent.set(parent, key);
      customLabels.set(parent, readFirstString(prop, ['title', 'label']) || '其他');
      boundCustomKeys.add(key);
    }

    for (const [key, rawProp] of Object.entries(props)) {
      const prop = asRecord(rawProp);
      const marker = asRecord(asRecord(prop._meta)[CUSTOM_ANSWER_META_KEY]);
      // P1-26: hide only siblings that were successfully bound to a parent.
      // An invalid/duplicate marker stays visible as its own field so a
      // schema-required value can still be provided instead of silently
      // submitting an incomplete accept.
      if (marker.isCustomAnswer === true && boundCustomKeys.has(key)) continue;

      const propType = typeof prop.type === 'string' ? prop.type : '';
      const arrayItems = asRecord(prop.items);
      const itemType = typeof arrayItems.type === 'string' ? arrayItems.type : '';
      const options = propType === 'array' ? parseOptionsFrom(arrayItems) : parseOptionsFrom(prop);
      const type: ParsedInputField['type'] =
        propType === 'boolean'
          ? 'boolean'
          : propType === 'array'
            ? options.length > 0
              ? 'multiselect'
              : 'text'
            : options.length > 0
              ? 'select'
              : 'text';
      const valueType: ParsedInputField['valueType'] =
        propType === 'array'
          ? 'array'
          : propType === 'integer'
            ? 'integer'
            : propType === 'number'
              ? 'number'
              : propType === 'boolean'
                ? 'boolean'
                : 'string';
      const itemValueType: ParsedInputField['itemValueType'] =
        itemType === 'integer'
          ? 'integer'
          : itemType === 'number'
            ? 'number'
            : itemType === 'boolean'
              ? 'boolean'
              : 'string';
      const unsupportedReason =
        propType === 'object' || propType === 'null'
          ? `暂不支持 ${propType} 类型字段，请在桌面端回答`
          : propType === 'array' && (itemType === 'object' || itemType === 'array' || itemType === 'null')
            ? `暂不支持元素类型为 ${itemType} 的数组字段，请在桌面端回答`
            : undefined;

      fields.push({
        key,
        label: readFirstString(prop, ['title', 'label']) || key,
        description: readFirstString(prop, ['description']),
        required: requiredList.includes(key),
        type,
        valueType,
        itemValueType: valueType === 'array' ? itemValueType : undefined,
        unsupportedReason,
        options: options.length > 0 ? options : undefined,
        customFieldKey: customByParent.get(key),
        customLabel: customLabels.get(key),
        defaultValue: readScalarValue(prop.default),
      });
    }
  }

  // 4. Default free-text field
  if (fields.length === 0) {
    fields.push({
      key: 'answer',
      label: '你的回复',
      required: true,
      type: 'text',
    });
  }

  const isMultiSelect =
    detailIsMulti || fields.some((field) => field.type === 'multiselect');

  return {
    requestId,
    title,
    description,
    fields,
    isPending: isActivityPending(activity),
    isMultiSelect,
  };
}

export function formatShortTime(iso?: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toTimeString().slice(0, 5);
  }
}

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return iso.slice(0, 16);
  }
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function createClientMessageId(): string {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function isEventRelevantToSession(event: AOStreamEvent, sessionId: string): boolean {
  if (!sessionId) return false;
  if (event.event === 'cursor') return false;
  if (event.rawData && event.rawData.includes(sessionId)) return true;

  const data = asRecord(event.data);
  if (data.sessionId === sessionId || data.id === sessionId) return true;
  const nested = asRecord(data.session ?? data.payload ?? data.conversation);
  if (nested.sessionId === sessionId || nested.id === sessionId) return true;

  const name = event.event.toLowerCase();
  if (
    name.includes('conversation') ||
    name.includes('message') ||
    name.includes('activity') ||
    name.includes('approval') ||
    name.includes('turn') ||
    name.includes('input')
  ) {
    // If the event carries no explicit sessionId at all, refresh to be safe
    const hasSomeSessionId =
      typeof data.sessionId === 'string' || typeof nested.sessionId === 'string';
    return !hasSomeSessionId;
  }
  return false;
}

type BridgeWithOptionalMedia = PlatformBridge & {
  media?: {
    pickImages?: (options?: { maxCount?: number; maxDimension?: number }) => Promise<PickedFile[]>;
    pickFiles?: (options?: { maxCount?: number; accept?: string[] }) => Promise<PickedFile[]>;
  };
};

export async function pickImagesViaBridge(
  bridge: PlatformBridge,
  maxCount = 4,
): Promise<
  | { ok: true; files: PickedFile[]; warning?: string }
  | { ok: false; reason: string }
> {
  const extBridge = bridge as BridgeWithOptionalMedia;
  const fn = extBridge.media?.pickImages ?? bridge.picker?.pickImages;
  if (typeof fn !== 'function') {
    return { ok: false, reason: '当前运行环境的图片选择桥接不可用。' };
  }
  try {
    const files = await fn({ maxCount, maxDimension: 1920 });
    const list = Array.isArray(files) ? files : [];
    return {
      ok: true,
      files: list,
      warning: list.find((file) => file.warning)?.warning,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : '选择图片失败，请检查相册权限。',
    };
  }
}

export async function pickFilesViaBridge(
  bridge: PlatformBridge,
  maxCount = 4,
): Promise<
  | { ok: true; files: PickedFile[]; warning?: string }
  | { ok: false; reason: string }
> {
  const extBridge = bridge as BridgeWithOptionalMedia;
  const fn = extBridge.media?.pickFiles ?? bridge.picker?.pickDocuments;
  if (typeof fn !== 'function') {
    return { ok: false, reason: '当前运行环境的文件选择桥接不可用。' };
  }
  try {
    const files = await fn({ maxCount });
    const list = Array.isArray(files) ? files : [];
    return {
      ok: true,
      files: list,
      warning: list.find((file) => file.warning)?.warning,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : '选择文件失败，请检查文件读取权限。',
    };
  }
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取粘贴文件失败'));
    reader.readAsDataURL(file);
  });
}

export function toDraftAttachment(file: PickedFile): PendingDraftAttachment {
  const isImage = file.mimeType.startsWith('image/');
  return {
    id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name: file.name || (isImage ? 'image.png' : 'file.bin'),
    mimeType: file.mimeType || 'application/octet-stream',
    size: file.size || 0,
    dataBase64: file.dataBase64,
    isImage,
    previewUrl: isImage && file.dataBase64 ? `data:${file.mimeType};base64,${file.dataBase64}` : undefined,
  };
}
