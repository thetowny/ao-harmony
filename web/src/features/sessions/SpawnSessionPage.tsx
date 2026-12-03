import {
  AlertCircle,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Cpu,
  Crown,
  Loader2,
  MessageSquare,
  Rocket,
  Terminal,
} from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { SpawnSessionRequest } from '../../api';
import { useActiveApiClient, useHostsStore } from '../../stores';
import { HostConnectionBanner, NoHostEmptyState } from './NoHostEmptyState';
import { useSessionToast } from './SessionToast';
import { formatProjectKind, getErrorMessage } from './sessionUtils';
import {
  useAgentModelsQuery,
  useAgentsQuery,
  useProjectsQuery,
  useSessionLifecycleMutations,
} from './useSessionsData';

const STANDALONE_PROJECT_ID = 'scratch';

export function SpawnSessionPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const activeHost = useHostsStore((s) => s.getActiveHost());
  const apiClient = useActiveApiClient();
  const { pushToast } = useSessionToast();

  const projectsQuery = useProjectsQuery();
  const agentsQuery = useAgentsQuery(Boolean(activeHost && apiClient));
  const { spawnMutation } = useSessionLifecycleMutations();

  const projects = projectsQuery.data ?? [];
  const initialProjectParam = searchParams.get('projectId') || '';

  const [projectId, setProjectId] = useState(initialProjectParam);
  const [displayName, setDisplayName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<'chat' | 'tui'>('chat');
  const [kind, setKind] = useState<'worker' | 'orchestrator'>('worker');
  const [branch, setBranch] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [harness, setHarness] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const agentModelsQuery = useAgentModelsQuery(harness);

  // Deduplicated available agents list
  const availableAgents = useMemo(() => {
    const data = agentsQuery.data;
    if (!data) return [];
    const seen = new Set<string>();
    const list: { id: string; label: string }[] = [];
    for (const item of [...data.authorized, ...data.installed, ...data.supported]) {
      if (!item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      list.push({ id: item.id, label: item.label || item.id });
    }
    return list;
  }, [agentsQuery.data]);

  const availableModels = agentModelsQuery.data?.models ?? [];

  const hasScratchProject = useMemo(
    () => projects.some((p) => p.kind === 'scratch' || p.id === STANDALONE_PROJECT_ID),
    [projects],
  );

  // Auto-select initial project once projects finish loading
  useEffect(() => {
    if (projectId) return;
    if (initialProjectParam) {
      setProjectId(initialProjectParam);
      return;
    }
    if (projects.length > 0) {
      setProjectId(projects[0].id);
    } else if (!projectsQuery.isLoading) {
      setProjectId(STANDALONE_PROJECT_ID);
    }
  }, [projectId, initialProjectParam, projects, projectsQuery.isLoading]);

  if (!activeHost || !apiClient) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => navigate('/sessions')}
          className="inline-flex items-center gap-1.5 text-xs font-medium"
          style={{ color: 'var(--fg-secondary)' }}
        >
          <ArrowLeft className="h-4 w-4" />
          <span>返回看板</span>
        </button>
        <NoHostEmptyState
          title="请先连接主机后再新建会话"
          description="需要先配对并选择一台活跃 AO 主机，才能在主机上启动新的 Agent 会话。"
        />
      </div>
    );
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitError(null);

    const resolvedProjectId = projectId.trim() || STANDALONE_PROJECT_ID;
    const payload: SpawnSessionRequest = {
      projectId: resolvedProjectId,
      mode,
      kind,
    };

    const trimmedName = displayName.trim();
    if (trimmedName) {
      payload.displayName = trimmedName;
      payload.displayNameExplicit = true;
    }

    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt) {
      payload.prompt = trimmedPrompt;
    }

    if (branch.trim()) payload.branch = branch.trim();
    if (baseBranch.trim()) payload.baseBranch = baseBranch.trim();
    if (harness.trim()) payload.harness = harness.trim();
    if (model.trim()) payload.model = model.trim();
    if (effort.trim()) payload.effort = effort.trim();

    try {
      const res = await spawnMutation.mutateAsync(payload);
      const createdId = res?.session?.id;
      pushToast('success', `会话「${res?.session?.displayName || createdId || '新会话'}」已启动`);
      if (createdId) {
        navigate(`/sessions/${encodeURIComponent(createdId)}`, { replace: true });
      } else {
        navigate('/sessions', { replace: true });
      }
    } catch (err) {
      const msg = getErrorMessage(err, '创建会话失败，请检查参数与主机状态');
      setSubmitError(msg);
      pushToast('error', msg);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() =>
            navigate(
              initialProjectParam
                ? `/projects/${encodeURIComponent(initialProjectParam)}`
                : '/sessions',
            )
          }
          className="inline-flex items-center gap-1.5 text-xs font-medium"
          style={{ color: 'var(--fg-secondary)' }}
        >
          <ArrowLeft className="h-4 w-4" />
          <span>返回</span>
        </button>
        <h1 className="text-base font-bold">新建会话</h1>
        <div className="w-10" />
      </div>

      <HostConnectionBanner />

      <form onSubmit={handleSubmit} className="space-y-4">
        {/* Project & Mode Card */}
        <section className="ao-card space-y-4 p-4">
          <div className="space-y-1.5">
            <label
              htmlFor="spawn-project"
              className="block text-xs font-semibold"
              style={{ color: 'var(--fg-secondary)' }}
            >
              所属项目
            </label>
            <select
              id="spawn-project"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              disabled={spawnMutation.isPending}
              className="ao-input text-xs"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}（{formatProjectKind(p.kind)}）
                </option>
              ))}
              {!hasScratchProject && (
                <option value={STANDALONE_PROJECT_ID}>独立会话（scratch）</option>
              )}
            </select>
          </div>

          {/* Session Mode (Chat preferred by default) */}
          <div className="space-y-1.5">
            <span
              className="block text-xs font-semibold"
              style={{ color: 'var(--fg-secondary)' }}
            >
              交互模式
            </span>
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="交互模式">
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'chat'}
                onClick={() => setMode('chat')}
                disabled={spawnMutation.isPending}
                className="flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors"
                style={
                  mode === 'chat'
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
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <MessageSquare className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                  <span>Chat 对话</span>
                </div>
                <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
                  移动端推荐，结构化消息与审批
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={mode === 'tui'}
                onClick={() => setMode('tui')}
                disabled={spawnMutation.isPending}
                className="flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors"
                style={
                  mode === 'tui'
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
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Terminal className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                  <span>Terminal UI</span>
                </div>
                <span className="text-[10px]" style={{ color: 'var(--muted)' }}>
                  终端交互式会话
                </span>
              </button>
            </div>
          </div>

          {/* Role Kind */}
          <div className="space-y-1.5">
            <span
              className="block text-xs font-semibold"
              style={{ color: 'var(--fg-secondary)' }}
            >
              会话角色
            </span>
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="会话角色">
              <button
                type="button"
                role="radio"
                aria-checked={kind === 'worker'}
                onClick={() => setKind('worker')}
                disabled={spawnMutation.isPending}
                className="flex items-center justify-center gap-1.5 rounded-xl border py-2 text-xs font-medium"
                style={
                  kind === 'worker'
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
                <Cpu className="h-3.5 w-3.5" />
                <span>执行者（Worker）</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={kind === 'orchestrator'}
                onClick={() => setKind('orchestrator')}
                disabled={spawnMutation.isPending}
                className="flex items-center justify-center gap-1.5 rounded-xl border py-2 text-xs font-medium"
                style={
                  kind === 'orchestrator'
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
                <Crown className="h-3.5 w-3.5" />
                <span>协调者（Orchestrator）</span>
              </button>
            </div>
          </div>

          {/* Display Name */}
          <div className="space-y-1.5">
            <label
              htmlFor="spawn-name"
              className="block text-xs font-semibold"
              style={{ color: 'var(--fg-secondary)' }}
            >
              会话名称（可选）
            </label>
            <input
              id="spawn-name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="例如：修复首页深色模式对比度"
              disabled={spawnMutation.isPending}
              className="ao-input text-xs"
            />
          </div>

          {/* Initial Prompt */}
          <div className="space-y-1.5">
            <label
              htmlFor="spawn-prompt"
              className="block text-xs font-semibold"
              style={{ color: 'var(--fg-secondary)' }}
            >
              初始提示词（可选）
            </label>
            <textarea
              id="spawn-prompt"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="输入本次会话的任务目标、修改范围或验收标准..."
              disabled={spawnMutation.isPending}
              className="ao-input resize-y text-xs leading-relaxed"
            />
          </div>
        </section>

        {/* Optional Branch & Model Parameters */}
        <section className="ao-card overflow-hidden">
          <button
            type="button"
            onClick={() => setShowAdvanced((prev) => !prev)}
            className="flex w-full items-center justify-between px-4 py-3 text-xs font-semibold"
            style={{ color: 'var(--fg-secondary)' }}
          >
            <span>可选参数（分支 / 代理 / 模型 / 推理强度）</span>
            {showAdvanced ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </button>

          {showAdvanced && (
            <div
              className="space-y-3 border-t p-4"
              style={{ borderColor: 'var(--border)' }}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="spawn-branch"
                    className="block text-xs font-medium"
                    style={{ color: 'var(--fg-secondary)' }}
                  >
                    目标分支（branch）
                  </label>
                  <input
                    id="spawn-branch"
                    type="text"
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    placeholder="例如：feat/sessions-ui"
                    disabled={spawnMutation.isPending}
                    className="ao-input font-mono text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="spawn-base-branch"
                    className="block text-xs font-medium"
                    style={{ color: 'var(--fg-secondary)' }}
                  >
                    基础分支（baseBranch）
                  </label>
                  <input
                    id="spawn-base-branch"
                    type="text"
                    value={baseBranch}
                    onChange={(e) => setBaseBranch(e.target.value)}
                    placeholder="例如：main"
                    disabled={spawnMutation.isPending}
                    className="ao-input font-mono text-xs"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="spawn-harness"
                    className="block text-xs font-medium"
                    style={{ color: 'var(--fg-secondary)' }}
                  >
                    代理引擎（harness）
                  </label>
                  {availableAgents.length > 0 ? (
                    <select
                      id="spawn-harness"
                      value={harness}
                      onChange={(e) => {
                        setHarness(e.target.value);
                        setModel('');
                      }}
                      disabled={spawnMutation.isPending}
                      className="ao-input text-xs"
                    >
                      <option value="">跟随主机默认</option>
                      {availableAgents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="spawn-harness"
                      type="text"
                      value={harness}
                      onChange={(e) => setHarness(e.target.value)}
                      placeholder="例如：claude-code / codex"
                      disabled={spawnMutation.isPending}
                      className="ao-input font-mono text-xs"
                    />
                  )}
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="spawn-model"
                    className="block text-xs font-medium"
                    style={{ color: 'var(--fg-secondary)' }}
                  >
                    模型（model）
                  </label>
                  {availableModels.length > 0 ? (
                    <select
                      id="spawn-model"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      disabled={spawnMutation.isPending}
                      className="ao-input text-xs"
                    >
                      <option value="">跟随默认模型</option>
                      {availableModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label || m.id}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="spawn-model"
                      type="text"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="留空则使用默认模型"
                      disabled={spawnMutation.isPending}
                      className="ao-input font-mono text-xs"
                    />
                  )}
                </div>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="spawn-effort"
                  className="block text-xs font-medium"
                  style={{ color: 'var(--fg-secondary)' }}
                >
                  推理强度（effort）
                </label>
                <select
                  id="spawn-effort"
                  value={effort}
                  onChange={(e) => setEffort(e.target.value)}
                  disabled={spawnMutation.isPending}
                  className="ao-input text-xs"
                >
                  <option value="">默认</option>
                  <option value="low">低（low）</option>
                  <option value="medium">中（medium）</option>
                  <option value="high">高（high）</option>
                </select>
              </div>
            </div>
          )}
        </section>

        {/* Inline Error */}
        {submitError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-2xl border px-3.5 py-2.5 text-xs"
            style={{
              backgroundColor: 'var(--danger-soft)',
              borderColor: 'var(--danger)',
              color: 'var(--danger)',
            }}
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{submitError}</span>
          </div>
        )}

        {/* Submit */}
        <button
          type="submit"
          disabled={spawnMutation.isPending}
          className="ao-btn-primary w-full py-3 text-sm"
        >
          {spawnMutation.isPending ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在创建会话...</span>
            </>
          ) : (
            <>
              <Rocket className="h-4 w-4" />
              <span>创建并进入会话</span>
            </>
          )}
        </button>
      </form>
    </div>
  );
}
