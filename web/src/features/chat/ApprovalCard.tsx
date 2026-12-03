import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  HelpCircle,
  Loader2,
  ShieldAlert,
  Terminal,
  X,
} from 'lucide-react';
import { useState } from 'react';
import type { AOApiClient, ConversationActivity } from '../../api';
import { getPlatformBridge } from '../../bridge';
import {
  formatShortTime,
  isApprovalActivity,
  parseApprovalActivity,
  parseUserInputActivity,
  type ParsedInputField,
} from './chatHelpers';

interface ApprovalCardProps {
  api: AOApiClient | null;
  sessionId: string;
  sessionLabel?: string;
  activity: ConversationActivity;
  onResolved?: () => void;
  onJumpToSession?: (sessionId: string) => void;
}

type InputValue = string | string[] | boolean;

const OTHER_VALUE = '__ask_user_other__';

export function ApprovalCard({
  api,
  sessionId,
  sessionLabel,
  activity,
  onResolved,
  onJumpToSession,
}: ApprovalCardProps) {
  if (isApprovalActivity(activity)) {
    return (
      <ToolApprovalCard
        api={api}
        sessionId={sessionId}
        sessionLabel={sessionLabel}
        activity={activity}
        onResolved={onResolved}
        onJumpToSession={onJumpToSession}
      />
    );
  }
  return (
    <StructuredInputCard
      api={api}
      sessionId={sessionId}
      sessionLabel={sessionLabel}
      activity={activity}
      onResolved={onResolved}
      onJumpToSession={onJumpToSession}
    />
  );
}

function ToolApprovalCard({
  api,
  sessionId,
  sessionLabel,
  activity,
  onResolved,
  onJumpToSession,
}: ApprovalCardProps) {
  const parsed = parseApprovalActivity(activity);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [resolvedLocally, setResolvedLocally] = useState<string | null>(null);
  const [showArgs, setShowArgs] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isPending = parsed.isPending && !resolvedLocally;

  const handleDecision = async (decisionId: string, label: string) => {
    if (!api || submittingId) return;
    const bridge = getPlatformBridge();
    bridge.haptics.impact('medium');
    setSubmittingId(decisionId);
    setErrorMsg(null);
    try {
      await api.resolveConversationApproval(sessionId, parsed.requestId, { decisionId });
      bridge.haptics.notification('success');
      setResolvedLocally(label);
      onResolved?.();
    } catch (err) {
      bridge.haptics.notification('error');
      setErrorMsg(err instanceof Error ? err.message : '提交审批决定失败，请重试。');
    } finally {
      setSubmittingId(null);
    }
  };

  return (
    <div
      data-testid={`approval-card-${parsed.requestId}`}
      className="rounded-2xl border p-3.5 space-y-2.5"
      style={{
        backgroundColor: isPending ? 'var(--surface)' : 'var(--surface-elevated)',
        borderColor: isPending ? 'var(--warning)' : 'var(--border)',
        boxShadow: isPending ? '0 0 0 1px var(--warning-soft)' : undefined,
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <div
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl"
            style={{
              backgroundColor: isPending ? 'var(--warning-soft)' : 'var(--success-soft)',
              color: isPending ? 'var(--warning)' : 'var(--success)',
            }}
          >
            {isPending ? <ShieldAlert className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-xs font-bold">{parsed.toolName}</span>
              <span
                className="rounded-full px-2 py-0.5 text-[10px] font-semibold"
                style={{
                  backgroundColor: isPending ? 'var(--warning-soft)' : 'var(--success-soft)',
                  color: isPending ? 'var(--warning)' : 'var(--success)',
                }}
              >
                {isPending ? '待审批' : resolvedLocally || parsed.resolvedDecision || '已处理'}
              </span>
            </div>
            {sessionLabel && (
              <div className="truncate text-[11px]" style={{ color: 'var(--muted)' }}>
                会话：{sessionLabel}
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {activity.createdAt && (
            <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
              {formatShortTime(activity.createdAt)}
            </span>
          )}
          {onJumpToSession && (
            <button
              type="button"
              onClick={() => onJumpToSession(sessionId)}
              className="inline-flex items-center gap-0.5 rounded-lg border px-2 py-1 text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--surface-elevated)',
                borderColor: 'var(--border-strong)',
                color: 'var(--accent)',
              }}
            >
              <span>会话</span>
              <ArrowUpRight className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      <p className="m-0 text-xs leading-relaxed" style={{ color: 'var(--fg-secondary)' }}>
        {parsed.summary}
      </p>

      {parsed.command && (
        <div
          className="flex items-start gap-2 rounded-xl border px-2.5 py-2 font-mono text-[11px]"
          style={{
            backgroundColor: 'var(--bg)',
            borderColor: 'var(--border)',
            color: 'var(--fg)',
          }}
        >
          <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: 'var(--muted)' }} />
          <span className="break-all">{parsed.command}</span>
        </div>
      )}

      {parsed.argsPreview && (
        <div>
          <button
            type="button"
            onClick={() => setShowArgs((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] font-medium"
            style={{ color: 'var(--muted)' }}
          >
            {showArgs ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            <span>{showArgs ? '收起参数详情' : '展开参数详情'}</span>
          </button>
          {showArgs && (
            <pre
              className="mt-1.5 max-h-40 overflow-auto rounded-xl border p-2.5 font-mono text-[11px]"
              style={{
                backgroundColor: 'var(--bg)',
                borderColor: 'var(--border)',
                color: 'var(--fg-secondary)',
              }}
            >
              {parsed.argsPreview}
            </pre>
          )}
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          {errorMsg}
        </div>
      )}

      {isPending && (
        <div className="flex flex-wrap gap-2 pt-0.5">
          {parsed.decisions.map((decision) => {
            const isBusy = submittingId === decision.id;
            const btnClass =
              decision.tone === 'approve'
                ? 'ao-btn-primary'
                : decision.tone === 'deny'
                  ? 'ao-btn-danger'
                  : 'ao-btn-secondary';
            return (
              <button
                key={decision.id}
                type="button"
                disabled={!api || submittingId !== null}
                onClick={() => void handleDecision(decision.id, decision.label)}
                className={`${btnClass} flex-1 px-3 py-2 text-xs`}
              >
                {isBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : decision.tone === 'approve' ? (
                  <Check className="h-3.5 w-3.5" />
                ) : decision.tone === 'deny' ? (
                  <X className="h-3.5 w-3.5" />
                ) : null}
                <span>{decision.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function StructuredInputCard({
  api,
  sessionId,
  sessionLabel,
  activity,
  onResolved,
  onJumpToSession,
}: ApprovalCardProps) {
  const parsed = parseUserInputActivity(activity);
  const [values, setValues] = useState<Record<string, InputValue>>(() => {
    const initial: Record<string, InputValue> = {};
    for (const f of parsed.fields) {
      if (f.type === 'multiselect') initial[f.key] = [];
      else if (f.type === 'boolean') initial[f.key] = f.defaultValue === true || f.defaultValue === 'true';
      else if (f.type === 'select' && f.defaultValue !== undefined) {
        // P1-17 / REG-P2-02: map scalar defaults (number/boolean) onto their
        // type-prefixed option key (`n:` / `b:`) so initial highlight and
        // unchanged submission preserve the exact JSON scalar type.
        const matched = f.options?.find((option) => option.rawValue === f.defaultValue);
        initial[f.key] = matched ? matched.value : String(f.defaultValue);
      } else if (f.defaultValue !== undefined) initial[f.key] = String(f.defaultValue);
      else initial[f.key] = '';
    }
    return initial;
  });
  const [customValues, setCustomValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const f of parsed.fields) {
      if (f.customFieldKey) initial[f.key] = '';
    }
    return initial;
  });
  const [submittingAction, setSubmittingAction] = useState<'accept' | 'decline' | 'cancel' | null>(
    null,
  );
  const [resolvedLabel, setResolvedLabel] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isPending = parsed.isPending && !resolvedLabel;

  const isOtherSelected = (field: ParsedInputField): boolean => {
    const value = values[field.key];
    return field.type === 'multiselect'
      ? Array.isArray(value) && value.includes(OTHER_VALUE)
      : value === OTHER_VALUE;
  };

  const isAnswered = (field: ParsedInputField): boolean => {
    const value = values[field.key];
    const custom = (customValues[field.key] || '').trim();
    if (field.type === 'multiselect') {
      return (
        (Array.isArray(value) && value.some((item) => item !== OTHER_VALUE)) ||
        Boolean(custom)
      );
    }
    if (field.type === 'select') {
      if (value === OTHER_VALUE) return Boolean(custom);
      return typeof value === 'string' && value.trim().length > 0;
    }
    if (field.type === 'boolean') return typeof value === 'boolean';
    if (typeof value !== 'string' || !value.trim()) return false;
    if (field.valueType === 'number') return Number.isFinite(Number(value.trim()));
    if (field.valueType === 'integer') {
      const n = Number(value.trim());
      return Number.isFinite(n) && Number.isInteger(n);
    }
    if (field.valueType === 'array') {
      return value
        .split(/[\n,]/)
        .map((item) => item.trim())
        .some((item) => item.length > 0);
    }
    return true;
  };

  const handleChoice = (field: ParsedInputField, choice: string) => {
    const multi = field.type === 'multiselect';
    setValues((prev) => {
      if (!multi) return { ...prev, [field.key]: choice };
      const current = Array.isArray(prev[field.key]) ? (prev[field.key] as string[]) : [];
      return {
        ...prev,
        [field.key]: current.includes(choice)
          ? current.filter((item) => item !== choice)
          : [...current, choice],
      };
    });
    if (!multi && field.customFieldKey) {
      setCustomValues((prev) => ({ ...prev, [field.key]: '' }));
    }
  };

  const handleOtherToggle = (field: ParsedInputField) => {
    const selected = isOtherSelected(field);
    if (field.type === 'multiselect') {
      setValues((prev) => {
        const current = Array.isArray(prev[field.key]) ? (prev[field.key] as string[]) : [];
        return {
          ...prev,
          [field.key]: selected
            ? current.filter((item) => item !== OTHER_VALUE)
            : [...current, OTHER_VALUE],
        };
      });
    } else {
      setValues((prev) => ({ ...prev, [field.key]: selected ? '' : OTHER_VALUE }));
    }
    if (selected) {
      setCustomValues((prev) => ({ ...prev, [field.key]: '' }));
    }
  };

  const handleCustomChange = (field: ParsedInputField, text: string) => {
    setCustomValues((prev) => ({ ...prev, [field.key]: text }));
    if (field.type !== 'multiselect' && text.trim() && !isOtherSelected(field)) {
      setValues((prev) => ({ ...prev, [field.key]: OTHER_VALUE }));
    }
  };

  const handleSubmit = async (action: 'accept' | 'decline' | 'cancel') => {
    if (!api || submittingAction) return;
    const bridge = getPlatformBridge();
    bridge.haptics.impact('medium');

    let content: Record<string, unknown> | undefined;
    if (action === 'accept') {
      content = {};
      for (const field of parsed.fields) {
        if (field.unsupportedReason) {
          setErrorMsg(`「${field.label}」${field.unsupportedReason}`);
          return;
        }
        if (field.required && !isAnswered(field)) {
          setErrorMsg(`请先填写或选择「${field.label}」`);
          return;
        }
        const value = values[field.key];
        const custom = (customValues[field.key] || '').trim();

        const optionRawValue = (key: string): unknown => {
          const option = field.options?.find((entry) => entry.value === key);
          // Fallback for older payloads: the UI key was the raw string.
          return option ? option.rawValue : key;
        };

        if (field.type === 'multiselect') {
          const selectedKeys = Array.isArray(value)
            ? value.filter((item) => item !== OTHER_VALUE)
            : [];
          // P1-17: submit the original scalar types, not their display keys.
          content[field.key] = selectedKeys.map(optionRawValue);
          if (custom && field.customFieldKey) {
            content[field.customFieldKey] = custom;
          }
          continue;
        }

        if (field.type === 'select') {
          if (value === OTHER_VALUE) {
            if (custom && field.customFieldKey) {
              content[field.customFieldKey] = custom;
            }
          } else if (typeof value === 'string' && value.trim()) {
            content[field.key] = optionRawValue(value);
          }
          continue;
        }

        if (field.type === 'boolean') {
          content[field.key] = value === true;
          continue;
        }

        const text = typeof value === 'string' ? value.trim() : '';
        if (field.valueType === 'number' || field.valueType === 'integer') {
          if (!text && !field.required) {
            continue;
          }
          const numeric = Number(text);
          if (!text || !Number.isFinite(numeric)) {
            setErrorMsg(`「${field.label}」需要一个有效数字`);
            return;
          }
          if (field.valueType === 'integer' && !Number.isInteger(numeric)) {
            setErrorMsg(`「${field.label}」需要一个整数`);
            return;
          }
          content[field.key] = numeric;
        } else if (field.valueType === 'array') {
          const rawItems = text
            .split(/[\n,]/)
            .map((item) => item.trim())
            .filter((item) => item.length > 0);
          if (field.itemValueType === 'number' || field.itemValueType === 'integer') {
            const parsedNums: number[] = [];
            for (const item of rawItems) {
              const n = Number(item);
              if (!Number.isFinite(n) || (field.itemValueType === 'integer' && !Number.isInteger(n))) {
                setErrorMsg(
                  `「${field.label}」中的「${item}」不是有效的${field.itemValueType === 'integer' ? '整数' : '数字'}`,
                );
                return;
              }
              parsedNums.push(n);
            }
            content[field.key] = parsedNums;
          } else if (field.itemValueType === 'boolean') {
            const parsedBools: boolean[] = [];
            for (const item of rawItems) {
              const lower = item.toLowerCase();
              if (lower !== 'true' && lower !== 'false') {
                setErrorMsg(`「${field.label}」中的「${item}」需要 true 或 false`);
                return;
              }
              parsedBools.push(lower === 'true');
            }
            content[field.key] = parsedBools;
          } else {
            content[field.key] = rawItems;
          }
        } else {
          content[field.key] = text;
        }
      }
    }

    setSubmittingAction(action);
    setErrorMsg(null);
    try {
      await api.resolveConversationInput(sessionId, parsed.requestId, {
        action,
        content,
      });
      bridge.haptics.notification('success');
      setResolvedLabel(action === 'accept' ? '已提交回复' : action === 'decline' ? '已拒绝' : '已取消');
      onResolved?.();
    } catch (err) {
      bridge.haptics.notification('error');
      setErrorMsg(err instanceof Error ? err.message : '提交回复失败，请重试。');
    } finally {
      setSubmittingAction(null);
    }
  };

  return (
    <div
      data-testid={`input-card-${parsed.requestId}`}
      className="rounded-2xl border p-3.5 space-y-3"
      style={{
        backgroundColor: isPending ? 'var(--surface)' : 'var(--surface-elevated)',
        borderColor: isPending ? 'var(--accent)' : 'var(--border)',
        boxShadow: isPending ? '0 0 0 1px var(--accent-soft)' : undefined,
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <div
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl"
            style={{
              backgroundColor: isPending ? 'var(--accent-soft)' : 'var(--success-soft)',
              color: isPending ? 'var(--accent)' : 'var(--success)',
            }}
          >
            {isPending ? <HelpCircle className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-bold">结构化提问</span>
              <span
                className="rounded-full px-2 py-0.5 text-[10px] font-semibold"
                style={{
                  backgroundColor: isPending ? 'var(--accent-soft)' : 'var(--success-soft)',
                  color: isPending ? 'var(--accent)' : 'var(--success)',
                }}
              >
                {isPending ? '待回复' : resolvedLabel || '已回复'}
              </span>
            </div>
            {sessionLabel && (
              <div className="truncate text-[11px]" style={{ color: 'var(--muted)' }}>
                会话：{sessionLabel}
              </div>
            )}
          </div>
        </div>

        {onJumpToSession && (
          <button
            type="button"
            onClick={() => onJumpToSession(sessionId)}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border px-2 py-1 text-[11px] font-medium"
            style={{
              backgroundColor: 'var(--surface-elevated)',
              borderColor: 'var(--border-strong)',
              color: 'var(--accent)',
            }}
          >
            <span>会话</span>
            <ArrowUpRight className="h-3 w-3" />
          </button>
        )}
      </div>

      <div className="space-y-1">
        <div className="text-xs font-semibold leading-relaxed">{parsed.title}</div>
        {parsed.description && (
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            {parsed.description}
          </p>
        )}
      </div>

      {isPending && (
        <div className="space-y-2.5">
          {parsed.fields.map((field) => {
            const multi = field.type === 'multiselect';
            const hasOptions =
              (field.type === 'select' || multi) && Boolean(field.options?.length);
            const current = values[field.key];
            const customText = customValues[field.key] || '';
            const otherSelected = isOtherSelected(field);
            const showCustom =
              Boolean(field.customFieldKey) &&
              (otherSelected || customText.trim().length > 0);

            return (
              <div
                key={field.key}
                data-testid={`input-field-${field.key}`}
                className="space-y-1.5"
              >
                {parsed.fields.length > 1 || field.type !== 'select' ? (
                  <label
                    htmlFor={`input-${parsed.requestId}-${field.key}`}
                    className="block text-[11px] font-medium"
                    style={{ color: 'var(--fg-secondary)' }}
                  >
                    {field.label}
                    {field.required ? ' *' : ''}
                  </label>
                ) : null}

                {field.unsupportedReason ? (
                  <div
                    role="note"
                    className="rounded-xl border px-3 py-2 text-xs"
                    style={{
                      backgroundColor: 'var(--warning-soft)',
                      borderColor: 'rgba(245, 158, 11, 0.35)',
                      color: 'var(--warning)',
                    }}
                  >
                    {field.unsupportedReason}
                  </div>
                ) : hasOptions && field.options ? (
                  <div className="space-y-1.5">
                    {field.options.map((opt) => {
                      const selected = multi
                        ? Array.isArray(current) && current.includes(opt.value)
                        : current === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          data-testid={`input-option-${field.key}-${opt.value}`}
                          aria-pressed={selected}
                          onClick={() => handleChoice(field, opt.value)}
                          className="flex w-full items-start gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors"
                          style={
                            selected
                              ? {
                                  backgroundColor: 'var(--accent-soft)',
                                  borderColor: 'var(--accent)',
                                  color: 'var(--fg)',
                                }
                              : {
                                  backgroundColor: 'var(--surface-elevated)',
                                  borderColor: 'var(--border)',
                                  color: 'var(--fg-secondary)',
                                }
                          }
                        >
                          <span
                            className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border ${
                              multi ? 'rounded-md' : 'rounded-full'
                            }`}
                            style={{
                              borderColor: selected ? 'var(--accent)' : 'var(--border-strong)',
                              backgroundColor: selected ? 'var(--accent)' : 'transparent',
                              color: 'var(--accent-fg)',
                            }}
                          >
                            {selected && <Check className="h-2.5 w-2.5" />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium">{opt.label}</span>
                            {opt.description && (
                              <span
                                className="block text-[11px]"
                                style={{ color: 'var(--muted)' }}
                              >
                                {opt.description}
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}

                    {field.customFieldKey && (
                      <>
                        <button
                          type="button"
                          data-testid={`input-option-other-${field.key}`}
                          aria-pressed={otherSelected}
                          onClick={() => handleOtherToggle(field)}
                          className="flex w-full items-start gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors"
                          style={
                            otherSelected
                              ? {
                                  backgroundColor: 'var(--accent-soft)',
                                  borderColor: 'var(--accent)',
                                  color: 'var(--fg)',
                                }
                              : {
                                  backgroundColor: 'var(--surface-elevated)',
                                  borderColor: 'var(--border)',
                                  color: 'var(--fg-secondary)',
                                }
                          }
                        >
                          <span
                            className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border ${
                              multi ? 'rounded-md' : 'rounded-full'
                            }`}
                            style={{
                              borderColor: otherSelected
                                ? 'var(--accent)'
                                : 'var(--border-strong)',
                              backgroundColor: otherSelected ? 'var(--accent)' : 'transparent',
                              color: 'var(--accent-fg)',
                            }}
                          >
                            {otherSelected && <Check className="h-2.5 w-2.5" />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium">其他（自定义回复）</span>
                            <span className="block text-[11px]" style={{ color: 'var(--muted)' }}>
                              {field.customLabel && field.customLabel !== '其他'
                                ? `${field.customLabel} · 使用自定义回复`
                                : '使用自定义回复'}
                            </span>
                          </span>
                        </button>
                        {showCustom && (
                          <input
                            data-testid={`custom-input-${field.key}`}
                            type="text"
                            autoFocus
                            value={customText}
                            onChange={(ev) => handleCustomChange(field, ev.target.value)}
                            placeholder={`请输入${field.label}...`}
                            aria-label={`${field.label} 其他自定义回复`}
                            className="ao-input text-xs"
                          />
                        )}
                      </>
                    )}
                  </div>
                ) : field.type === 'boolean' ? (
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { value: true, label: '是' },
                      { value: false, label: '否' },
                    ].map((opt) => {
                      const selected = current === opt.value;
                      return (
                        <button
                          key={String(opt.value)}
                          type="button"
                          data-testid={`input-option-${field.key}-${String(opt.value)}`}
                          aria-pressed={selected}
                          onClick={() =>
                            setValues((prev) => ({ ...prev, [field.key]: opt.value }))
                          }
                          className="rounded-xl border py-2 text-xs font-medium"
                          style={
                            selected
                              ? {
                                  backgroundColor: 'var(--accent-soft)',
                                  borderColor: 'var(--accent)',
                                  color: 'var(--accent)',
                                }
                              : {
                                  backgroundColor: 'var(--surface-elevated)',
                                  borderColor: 'var(--border)',
                                  color: 'var(--fg-secondary)',
                                }
                          }
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <input
                    id={`input-${parsed.requestId}-${field.key}`}
                    type="text"
                    value={typeof current === 'string' ? current : ''}
                    onChange={(ev) =>
                      setValues((prev) => ({ ...prev, [field.key]: ev.target.value }))
                    }
                    placeholder={`输入${field.label}...`}
                    className="ao-input text-xs"
                  />
                )}
              </div>
            );
          })}

          {errorMsg && (
            <div
              role="alert"
              className="rounded-xl px-3 py-2 text-xs"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
            >
              {errorMsg}
            </div>
          )}

          <div className="flex items-center gap-2 pt-0.5">
            <button
              type="button"
              disabled={!api || submittingAction !== null}
              onClick={() => void handleSubmit('accept')}
              className="ao-btn-primary flex-1 px-3 py-2 text-xs"
            >
              {submittingAction === 'accept' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              <span>提交回复</span>
            </button>
            <button
              type="button"
              disabled={!api || submittingAction !== null}
              onClick={() => void handleSubmit('decline')}
              className="ao-btn-secondary px-3 py-2 text-xs"
            >
              跳过/拒绝
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
