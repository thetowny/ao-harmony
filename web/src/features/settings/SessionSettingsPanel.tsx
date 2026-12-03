import {
  AlertCircle,
  ArrowLeft,
  Bot,
  Check,
  Cpu,
  Gauge,
  KeyRound,
  Loader2,
  RefreshCw,
  Save,
  Shield,
  Sliders,
  Sparkles,
  UserCheck,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { AgentInfo, AgentModelInfo, ConversationSettings, SessionView } from '../../api';
import { getPlatformBridge } from '../../bridge';
import { useActiveApiClient, useHostsStore } from '../../stores';
import {
  DEFAULT_EFFORT_OPTIONS,
  PERMISSION_MODE_CATALOG,
  fetchAgentAccounts,
  fetchChatPermissionModes,
  fetchSessionAgentAccounts,
  formatResetTime,
  normalizeConversationModel,
  refreshAgentModels,
  switchSessionAgentAccount,
  switchSessionProvider,
  type AgentAccountView,
  type SessionAgentAccounts,
} from './settingsApi';

export interface SessionSettingsPanelProps {
  sessionId: string;
}

function resolveAccountProvider(agentId: string): 'claude' | 'codex' | null {
  const lower = agentId.toLowerCase();
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('codex') || lower.includes('openai')) return 'codex';
  return null;
}

export function SessionSettingsPanel({ sessionId }: SessionSettingsPanelProps) {
  const navigate = useNavigate();
  const api = useActiveApiClient();
  const activeHost = useHostsStore((s) => s.getActiveHost());

  const [loading, setLoading] = useState(true);
  const [modelsLoading, setModelsLoading] = useState(false);
  const modelRequest = useRef(0);
  const [saving, setSaving] = useState(false);
  const [switchingAccountId, setSwitchingAccountId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [session, setSession] = useState<SessionView | null>(null);
  const [originalAgent, setOriginalAgent] = useState<string>('');
  const [originalPlanMode, setOriginalPlanMode] = useState<boolean>(false);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [models, setModels] = useState<AgentModelInfo[]>([]);
  const [permissionModesByAgent, setPermissionModesByAgent] = useState<Record<string, string[]>>({});
  const [accounts, setAccounts] = useState<AgentAccountView[]>([]);
  const [accountsWarning, setAccountsWarning] = useState<string | null>(null);
  const [sessionAccounts, setSessionAccounts] = useState<SessionAgentAccounts>({});

  // Editable form state
  const [selectedAgent, setSelectedAgent] = useState<string>('');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [selectedEffort, setSelectedEffort] = useState<string>('medium');
  const [selectedPermissionMode, setSelectedPermissionMode] = useState<string>('default');
  const [fastMode, setFastMode] = useState<boolean>(false);
  const [planMode, setPlanMode] = useState<boolean>(false);

  const loadModelsForAgent = useCallback(
    async (agentId: string, preferredModel?: string) => {
      if (!api || !agentId) return;
      const request = ++modelRequest.current;
      setModelsLoading(true);
      try {
        const res = await api.listAgentModels(agentId);
        if (request !== modelRequest.current) return;
        const list = (res.models || []).map((m) =>
          normalizeConversationModel(m as unknown as Record<string, unknown>),
        );
        setModels(list);
        if (preferredModel && list.some((m) => m.id === preferredModel)) {
          setSelectedModel(preferredModel);
        } else if (list.length > 0) {
          const def = list.find((m) => m.isDefault) ?? list[0];
          setSelectedModel(def.id);
          if (def.defaultEffort) {
            setSelectedEffort(def.defaultEffort);
          }
        }
      } catch {
        if (request === modelRequest.current) setModels([]);
      } finally {
        if (request === modelRequest.current) setModelsLoading(false);
      }
    },
    [api],
  );

  const loadAll = useCallback(async () => {
    if (!api) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const [sessRes, convRes, agentsRes, permModesRes, accountsRes, sessAccountsRes] =
        await Promise.allSettled([
          api.getSession(sessionId),
          api.getConversation(sessionId, { limit: 1 }),
          api.listAgents(),
          fetchChatPermissionModes(api.http),
          fetchAgentAccounts(api.http),
          fetchSessionAgentAccounts(api.http, sessionId),
        ]);

      const sess = sessRes.status === 'fulfilled' ? sessRes.value : null;
      const conv = convRes.status === 'fulfilled' ? convRes.value : null;
      setSession(sess);

      const agentsCatalog = agentsRes.status === 'fulfilled' ? agentsRes.value : null;
      const agentPool: AgentInfo[] = [];
      const seen = new Set<string>();
      for (const a of [
        ...(agentsCatalog?.authorized ?? []),
        ...(agentsCatalog?.installed ?? []),
        ...(agentsCatalog?.supported ?? []),
      ]) {
        if (a?.id && !seen.has(a.id)) {
          seen.add(a.id);
          agentPool.push(a);
        }
      }
      setAgents(agentPool);

      const currentHarness =
        conv?.harness || sess?.harness || sess?.roleAgent || agentPool[0]?.id || '';
      const currentSettings: ConversationSettings = conv?.settings ?? {};
      const currentModel = currentSettings.model || sess?.model || '';
      const currentEffort = currentSettings.reasoningEffort || sess?.effort || 'medium';
      const currentPerm = currentSettings.approvalMode || 'default';

      const currentPlanMode = Boolean(currentSettings.planMode);
      setOriginalAgent(currentHarness);
      setOriginalPlanMode(currentPlanMode);
      setSelectedAgent(currentHarness);
      setSelectedModel(currentModel);
      setSelectedEffort(currentEffort);
      setSelectedPermissionMode(currentPerm);
      setFastMode(Boolean(currentSettings.fastMode));
      setPlanMode(currentPlanMode);

      if (permModesRes.status === 'fulfilled') {
        setPermissionModesByAgent(permModesRes.value);
      }
      if (accountsRes.status === 'fulfilled') {
        setAccounts(accountsRes.value.accounts);
        setAccountsWarning(accountsRes.value.warning ?? null);
      }
      if (sessAccountsRes.status === 'fulfilled') {
        setSessionAccounts(sessAccountsRes.value);
      }

      if (currentHarness) {
        await loadModelsForAgent(currentHarness, currentModel);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载会话配置失败');
    } finally {
      setLoading(false);
    }
  }, [api, loadModelsForAgent, sessionId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const activeModelObj = useMemo(
    () => models.find((m) => m.id === selectedModel) ?? null,
    [models, selectedModel],
  );

  const availableEfforts = useMemo(() => {
    if (activeModelObj?.efforts && activeModelObj.efforts.length > 0) {
      return activeModelObj.efforts;
    }
    return [...DEFAULT_EFFORT_OPTIONS];
  }, [activeModelObj]);

  const availablePermissionModes = useMemo(() => {
    const allowed = permissionModesByAgent[selectedAgent];
    if (!allowed || allowed.length === 0) return PERMISSION_MODE_CATALOG;
    const allowedSet = new Set(allowed);
    const filtered = PERMISSION_MODE_CATALOG.filter((opt) => allowedSet.has(opt.value));
    return filtered.length > 0 ? filtered : PERMISSION_MODE_CATALOG;
  }, [permissionModesByAgent, selectedAgent]);

  const matchingAccounts = useMemo(() => {
    const provider = resolveAccountProvider(selectedAgent);
    return accounts.filter((a) => a.provider === provider);
  }, [accounts, selectedAgent]);

  const activeProviderAccountId = useMemo(() => {
    const provider = resolveAccountProvider(selectedAgent);
    if (!provider) return undefined;
    return sessionAccounts[provider];
  }, [selectedAgent, sessionAccounts]);

  const handleAgentSelect = async (agentId: string) => {
    if (agentId === selectedAgent) return;
    setSelectedAgent(agentId);
    setSelectedModel('');
    const allowed = permissionModesByAgent[agentId];
    if (allowed?.length && !allowed.includes(selectedPermissionMode)) {
      setSelectedPermissionMode(allowed.includes('default') ? 'default' : allowed[0]);
    }
    setSuccessMsg(null);
    await loadModelsForAgent(agentId);
  };

  const handleRefreshModels = async () => {
    if (!api || !selectedAgent || modelsLoading) return;
    setModelsLoading(true);
    setErrorMsg(null);
    try {
      const refreshed = await refreshAgentModels(api.http, selectedAgent);
      if (refreshed.length > 0) {
        setModels(refreshed);
      }
      setSuccessMsg(`已刷新 ${selectedAgent} 模型目录`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '刷新模型目录失败');
    } finally {
      setModelsLoading(false);
    }
  };

  const handleSaveSettings = async () => {
    if (!api || saving) return;
    const bridge = getPlatformBridge();
    setSaving(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const isAgentChanged = Boolean(originalAgent && selectedAgent && selectedAgent !== originalAgent);
      if (isAgentChanged) {
        await switchSessionProvider(api.http, sessionId, {
          targetHarness: selectedAgent,
          model: selectedModel || undefined,
          effort: selectedEffort || undefined,
          permissionMode: selectedPermissionMode || undefined,
          fastMode,
        });
        setOriginalAgent(selectedAgent);

        // P1-20: provider-switch endpoint does not accept `planMode`. Persist
        // the Plan toggle via conversation settings when it changed or is ON,
        // and surface partial failure honestly if that follow-up fails.
        if (planMode !== originalPlanMode || planMode) {
          try {
            await api.updateConversationSettings(sessionId, { planMode });
            setOriginalPlanMode(planMode);
            setSuccessMsg(`已切换 Agent 为 ${selectedAgent} 并同步模型、权限与 Plan 模式`);
          } catch (planErr) {
            bridge.haptics.notification('error');
            const reason = planErr instanceof Error ? planErr.message : String(planErr);
            setErrorMsg(
              `已切换 Agent 为 ${selectedAgent}，但 Plan 模式同步失败（${reason}），请再次保存以应用 Plan 开关。`,
            );
            return;
          }
        } else {
          setSuccessMsg(`已切换 Agent 为 ${selectedAgent} 并同步模型与权限设置`);
        }
      } else {
        await api.updateConversationSettings(sessionId, {
          model: selectedModel || undefined,
          reasoningEffort: selectedEffort || undefined,
          approvalMode: selectedPermissionMode || undefined,
          fastMode,
          planMode,
        });
        setOriginalPlanMode(planMode);
        setSuccessMsg('会话模型、推理强度与权限模式已保存');
      }
      bridge.haptics.notification('success');
    } catch (err) {
      bridge.haptics.notification('error');
      setErrorMsg(err instanceof Error ? err.message : '保存会话设置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleSwitchAccount = async (account: AgentAccountView) => {
    if (!api || switchingAccountId) return;
    const bridge = getPlatformBridge();
    setSwitchingAccountId(account.id);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await switchSessionAgentAccount(api.http, sessionId, account.id);
      setSessionAccounts((prev) => ({
        ...prev,
        [account.provider]: account.id,
      }));
      bridge.haptics.notification('success');
      setSuccessMsg(`已将当前会话切换至账号：${account.name || account.email || account.id}`);
    } catch (err) {
      bridge.haptics.notification('error');
      setErrorMsg(err instanceof Error ? err.message : '切换会话账号失败');
    } finally {
      setSwitchingAccountId(null);
    }
  };

  if (!activeHost || !api) {
    return (
      <div className="ao-card flex flex-col items-center gap-3 p-6 text-center">
        <Sliders className="h-7 w-7" style={{ color: 'var(--accent)' }} />
        <div className="text-sm font-semibold">请先连接 AO 主机</div>
        <button
          type="button"
          onClick={() => navigate('/connect')}
          className="ao-btn-primary text-xs"
        >
          前往配对主机
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => navigate(`/sessions/${encodeURIComponent(sessionId)}`)}
            aria-label="返回会话"
            className="ao-btn-secondary shrink-0 p-2"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div className="min-w-0">
            <h1 className="truncate text-lg font-bold">会话模型与权限配置</h1>
            <p className="truncate text-xs" style={{ color: 'var(--muted)' }}>
              {session?.displayName || sessionId} · {activeHost.name}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => navigate('/settings')}
          className="ao-btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
        >
          应用设置
        </button>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {successMsg && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium"
          style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
        >
          <Check className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {loading ? (
        <div
          className="ao-card flex items-center justify-center gap-2 p-10 text-xs"
          style={{ color: 'var(--muted)' }}
        >
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在加载 Agent、模型与账号目录...</span>
        </div>
      ) : (
        <div className="space-y-4">
          {/* 1. Agent / Harness Selector */}
          <section className="ao-card space-y-3 p-4" aria-label="选择 Agent">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Bot className="h-4 w-4" style={{ color: 'var(--accent)' }} />
                <span>Agent Harness</span>
              </div>
              {originalAgent && selectedAgent !== originalAgent && (
                <span
                  className="rounded-full px-2 py-0.5 text-[10px] font-semibold"
                  style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
                >
                  保存时将触发 Provider 切换
                </span>
              )}
            </div>

            {agents.length === 0 ? (
              <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
                未从主机读取到可用 Agent，请确认主机 CLI 已安装。
              </p>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {agents.map((agent) => {
                  const active = selectedAgent === agent.id;
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => void handleAgentSelect(agent.id)}
                      aria-pressed={active}
                      className="flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left text-xs font-medium transition-colors"
                      style={
                        active
                          ? {
                              backgroundColor: 'var(--accent-soft)',
                              borderColor: 'var(--accent)',
                              color: 'var(--accent)',
                            }
                          : {
                              backgroundColor: 'var(--surface-elevated)',
                              borderColor: 'var(--border)',
                              color: 'var(--fg)',
                            }
                      }
                    >
                      <span className="truncate font-semibold">{agent.label || agent.id}</span>
                      {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* 2. Model Selector */}
          <section className="ao-card space-y-3 p-4" aria-label="选择模型">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Cpu className="h-4 w-4" style={{ color: 'var(--accent)' }} />
                <span>模型选择</span>
              </div>
              <button
                type="button"
                onClick={() => void handleRefreshModels()}
                disabled={modelsLoading || !selectedAgent}
                className="ao-btn-secondary px-2.5 py-1 text-xs"
              >
                <RefreshCw className={`h-3 w-3 ${modelsLoading ? 'animate-spin' : ''}`} />
                <span>刷新目录</span>
              </button>
            </div>

            {modelsLoading ? (
              <div className="flex items-center gap-2 py-3 text-xs" style={{ color: 'var(--muted)' }}>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>正在拉取 {selectedAgent} 可用模型...</span>
              </div>
            ) : models.length === 0 ? (
              <input
                type="text"
                value={selectedModel}
                onChange={(e) => setSelectedModel(e.target.value)}
                placeholder="手动输入模型 ID（如 claude-sonnet-4-5）"
                aria-label="模型 ID"
                className="ao-input text-xs"
              />
            ) : (
              <div className="space-y-1.5">
                {models.map((m) => {
                  const active = selectedModel === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        setSelectedModel(m.id);
                        if (m.defaultEffort) setSelectedEffort(m.defaultEffort);
                      }}
                      aria-pressed={active}
                      className="flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-colors"
                      style={
                        active
                          ? {
                              backgroundColor: 'var(--accent-soft)',
                              borderColor: 'var(--accent)',
                            }
                          : {
                              backgroundColor: 'var(--surface-elevated)',
                              borderColor: 'var(--border)',
                            }
                      }
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-xs font-semibold">
                          <span className="truncate">{m.label || m.id}</span>
                          {m.isDefault && (
                            <span
                              className="rounded-md px-1.5 py-0.5 text-[10px]"
                              style={{
                                backgroundColor: 'var(--surface)',
                                color: 'var(--muted)',
                              }}
                            >
                              默认
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                          {m.id}
                          {m.contextWindow
                            ? ` · ${Math.round(m.contextWindow / 1000)}k 上下文`
                            : ''}
                        </div>
                      </div>
                      {active && <Check className="h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />}
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* 3. Reasoning Effort & Fast/Plan Flags */}
          <section className="ao-card space-y-3 p-4" aria-label="推理强度">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Gauge className="h-4 w-4" style={{ color: 'var(--accent)' }} />
              <span>推理强度（Effort）</span>
            </div>

            <div className="grid grid-cols-4 gap-2">
              {availableEfforts.map((eff) => {
                const active = selectedEffort === eff;
                return (
                  <button
                    key={eff}
                    type="button"
                    onClick={() => setSelectedEffort(eff)}
                    aria-pressed={active}
                    className="rounded-xl border py-2 text-xs font-semibold capitalize transition-colors"
                    style={
                      active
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
                    {eff}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap gap-3 pt-1 text-xs">
              <label className="inline-flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={fastMode}
                  onChange={(e) => setFastMode(e.target.checked)}
                />
                <Sparkles className="h-3.5 w-3.5" style={{ color: 'var(--warning)' }} />
                <span>Fast 快速模式</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={planMode}
                  onChange={(e) => setPlanMode(e.target.checked)}
                />
                <span>Plan 先规划后执行</span>
              </label>
            </div>
          </section>

          {/* 4. Permission Mode */}
          <section className="ao-card space-y-3 p-4" aria-label="权限模式">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Shield className="h-4 w-4" style={{ color: 'var(--accent)' }} />
              <span>权限模式（Permission Mode）</span>
            </div>

            <div className="space-y-2">
              {availablePermissionModes.map((mode) => {
                const active = selectedPermissionMode === mode.value;
                return (
                  <button
                    key={mode.value}
                    type="button"
                    onClick={() => setSelectedPermissionMode(mode.value)}
                    aria-pressed={active}
                    className="flex w-full items-start justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-colors"
                    style={
                      active
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            borderColor: 'var(--accent)',
                          }
                        : {
                            backgroundColor: 'var(--surface-elevated)',
                            borderColor: 'var(--border)',
                          }
                    }
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold">{mode.label}</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: 'var(--muted)' }}>
                        {mode.description}
                      </div>
                    </div>
                    {active && (
                      <Check className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />
                    )}
                  </button>
                );
              })}
            </div>
          </section>

          {/* Save Primary Action */}
          <button
            type="button"
            onClick={() => void handleSaveSettings()}
              disabled={saving || modelsLoading || !selectedAgent}
            className="ao-btn-primary w-full py-3 text-sm"
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            <span>
              {originalAgent && selectedAgent !== originalAgent
                ? '应用并切换 Agent / 模型配置'
                : '保存会话模型与权限配置'}
            </span>
          </button>

          {/* 5. Subscription Accounts Switcher */}
          <section className="ao-card space-y-3 p-4" aria-label="订阅账号切换">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <KeyRound className="h-4 w-4" style={{ color: 'var(--accent)' }} />
              <span>订阅账号与配额切换</span>
            </div>

            {accountsWarning ? (
              <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
                {accountsWarning}
              </p>
            ) : matchingAccounts.length === 0 ? (
              <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
                当前主机未配置可切换的多订阅账号。
              </p>
            ) : (
              <div className="space-y-2">
                {matchingAccounts.map((acc) => {
                  const isCurrent = activeProviderAccountId
                    ? activeProviderAccountId === acc.id
                    : acc.default;
                  return (
                    <div
                      key={acc.id}
                      className="ao-card-elevated space-y-2 p-3"
                      style={isCurrent ? { borderColor: 'var(--accent)' } : undefined}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-xs font-semibold">
                            <span className="truncate">
                              {acc.name || acc.email || acc.id}
                            </span>
                            <span
                              className="rounded-md px-1.5 py-0.5 text-[10px] uppercase"
                              style={{
                                backgroundColor: 'var(--surface)',
                                color: 'var(--muted)',
                              }}
                            >
                              {acc.provider}
                            </span>
                            {acc.plan && (
                              <span
                                className="rounded-md px-1.5 py-0.5 text-[10px]"
                                style={{
                                  backgroundColor: 'var(--accent-soft)',
                                  color: 'var(--accent)',
                                }}
                              >
                                {acc.plan}
                              </span>
                            )}
                          </div>
                          {acc.email && acc.name && (
                            <div className="truncate text-[11px]" style={{ color: 'var(--muted)' }}>
                              {acc.email}
                            </div>
                          )}
                        </div>

                        {isCurrent ? (
                          <span
                            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                            style={{
                              backgroundColor: 'var(--success-soft)',
                              color: 'var(--success)',
                            }}
                          >
                            <UserCheck className="h-3 w-3" />
                            当前使用
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={switchingAccountId !== null}
                            onClick={() => void handleSwitchAccount(acc)}
                            className="ao-btn-secondary shrink-0 px-2.5 py-1 text-xs"
                          >
                            {switchingAccountId === acc.id ? '切换中...' : '切至此账号'}
                          </button>
                        )}
                      </div>

                      {acc.limits?.windows && acc.limits.windows.length > 0 && (
                        <div className="space-y-1.5 pt-1">
                          {acc.limits.windows.map((w) => {
                            const pct = Math.min(100, Math.max(0, Math.round(w.usedPercent)));
                            const tone =
                              pct >= 90
                                ? 'var(--danger)'
                                : pct >= 70
                                  ? 'var(--warning)'
                                  : 'var(--success)';
                            return (
                              <div key={w.id} className="space-y-0.5 text-[11px]">
                                <div className="flex items-center justify-between gap-2">
                                  <span style={{ color: 'var(--fg-secondary)' }}>{w.label}</span>
                                  <span className="font-mono" style={{ color: 'var(--muted)' }}>
                                    {pct}% · {formatResetTime(w.resetsAt)}
                                  </span>
                                </div>
                                <div
                                  className="h-1.5 w-full overflow-hidden rounded-full"
                                  style={{ backgroundColor: 'var(--surface)' }}
                                >
                                  <div
                                    className="h-full rounded-full"
                                    style={{ width: `${pct}%`, backgroundColor: tone }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
