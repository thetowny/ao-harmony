import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  Link2,
  Loader2,
  QrCode,
  Radio,
  Server,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  endpointToBaseUrl,
  fetchIdentity,
  inspectConnectionSecurity,
  isLegacyPairingCode,
  parsePairingCode,
  type HostIdentity,
  type PairingOffer,
} from '../../api';
import { getPlatformBridge } from '../../bridge';
import { SecurityBadge } from '../../components/SecurityBadge';
import { useHostsStore } from '../../stores';
import { subscribePendingPairingDeepLink } from './pendingDeepLink';

interface PairHostPageProps {
  initialMode?: 'manual' | 'code';
}

export function PairHostPage({ initialMode = 'manual' }: PairHostPageProps) {
  const navigate = useNavigate();
  const pairManualHost = useHostsStore((s) => s.pairManualHost);
  const pairWithPairingCode = useHostsStore((s) => s.pairWithPairingCode);

  const [mode, setMode] = useState<'manual' | 'code'>(initialMode);

  // Manual form state
  const [rawUrl, setRawUrl] = useState('http://192.168.1.10:3011');
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [hostName, setHostName] = useState('');
  const [deviceName, setDeviceName] = useState('AO Harmony Web');

  // Identity pre-probe state
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<{
    identity: HostIdentity;
    latencyMs: number;
  } | null>(null);

  // Code form state
  const [pairingInput, setPairingInput] = useState('');
  const [codePreflight, setCodePreflight] = useState<
    | { status: 'probing' }
    | { status: 'ok'; identity: HostIdentity; latencyMs: number; endpointUrl: string }
    | { status: 'mismatch'; expectedHostId: string; actualHostId: string }
    | { status: 'error'; message: string }
    | null
  >(null);
  const preflightSeqRef = useRef(0);

  // Shared submit state
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Native scan feedback (separate from form submit errors so every scan
  // outcome — success, cancel, permission denied, native error — is visible).
  const [scanning, setScanning] = useState(false);
  const [scanFeedback, setScanFeedback] = useState<{
    kind: 'info' | 'error';
    text: string;
  } | null>(null);

  const securityCheck = useMemo(() => inspectConnectionSecurity(rawUrl), [rawUrl]);

  const parsedOffer = useMemo(() => {
    if (!pairingInput.trim()) return null;
    return parsePairingCode(pairingInput);
  }, [pairingInput]);

  const legacyCodeDetected = useMemo(
    () => Boolean(pairingInput.trim() && !parsedOffer && isLegacyPairingCode(pairingInput)),
    [pairingInput, parsedOffer],
  );

  const runOfferPreflight = useCallback(async (offer: PairingOffer) => {
    const seq = ++preflightSeqRef.current;
    setCodePreflight({ status: 'probing' });
    const bridge = getPlatformBridge();
    let lastError = '无法连通配对链接中的候选端点';
    for (const ep of offer.endpoints) {
      const candidateUrl = endpointToBaseUrl(ep);
      const sec = inspectConnectionSecurity(candidateUrl);
      if (!sec.valid) {
        lastError = sec.reason || '端点未通过安全校验';
        continue;
      }
      const start = Date.now();
      try {
        const identity = await fetchIdentity(candidateUrl, { bridge });
        if (seq !== preflightSeqRef.current) return;
        if (offer.hostId && identity.hostId && identity.hostId !== offer.hostId) {
          setCodePreflight({
            status: 'mismatch',
            expectedHostId: offer.hostId,
            actualHostId: identity.hostId,
          });
          return;
        }
        setCodePreflight({
          status: 'ok',
          identity,
          latencyMs: Date.now() - start,
          endpointUrl: candidateUrl,
        });
        return;
      } catch (err) {
        if (seq !== preflightSeqRef.current) return;
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    if (seq === preflightSeqRef.current) {
      setCodePreflight({ status: 'error', message: lastError });
    }
  }, []);

  // P1-23: consume incoming pairing deep links once (both cold-start buffered
  // and warm-start live), auto-fill the form, and trigger a non-destructive
  // /identity preflight while still requiring explicit user confirmation.
  useEffect(() => {
    return subscribePendingPairingDeepLink((raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      setError(null);
      setProbeResult(null);

      const offer = parsePairingCode(trimmed);
      if (offer) {
        setMode('code');
        setPairingInput(trimmed);
        setScanFeedback({
          kind: 'info',
          text: `已从配对深链自动填充主机「${offer.name}」，请核对端点并确认配对。`,
        });
        void runOfferPreflight(offer);
        return;
      }

      if (isLegacyPairingCode(trimmed)) {
        setMode('code');
        setPairingInput(trimmed);
        setCodePreflight(null);
        setScanFeedback({
          kind: 'error',
          text: '收到的配对深链为旧版 v1 配对码，请升级电脑端 AO 后重新生成 v2 配对码。',
        });
        return;
      }

      if (/^https?:\/\//i.test(trimmed)) {
        setMode('manual');
        setRawUrl(trimmed);
        setCodePreflight(null);
        setScanFeedback({
          kind: 'info',
          text: '已从深链填充主机地址，正在预检 /identity，请补充配对码后确认连接。',
        });
        const sec = inspectConnectionSecurity(trimmed);
        if (sec.valid) {
          const seq = ++preflightSeqRef.current;
          setProbing(true);
          const start = Date.now();
          void fetchIdentity(trimmed, { bridge: getPlatformBridge() })
            .then((identity) => {
              if (seq === preflightSeqRef.current) {
                setProbeResult({ identity, latencyMs: Date.now() - start });
              }
            })
            .catch((err) => {
              if (seq === preflightSeqRef.current) {
                setError(err instanceof Error ? err.message : String(err));
              }
            })
            .finally(() => {
              if (seq === preflightSeqRef.current) {
                setProbing(false);
              }
            });
        }
        return;
      }

      setMode('code');
      setPairingInput(trimmed);
      setCodePreflight(null);
      setScanFeedback({
        kind: 'error',
        text: '收到的深链内容无法识别为有效 v2 配对码，请核对后重新粘贴或扫码。',
      });
    });
  }, [runOfferPreflight]);

  const handleProbeIdentity = async () => {
    setError(null);
    setProbeResult(null);
    if (!securityCheck.valid) {
      setError(securityCheck.reason || '地址格式无效');
      return;
    }
    setProbing(true);
    const start = Date.now();
    try {
      const identity = await fetchIdentity(rawUrl, { bridge: getPlatformBridge() });
      setProbeResult({ identity, latencyMs: Date.now() - start });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  };

  const handleManualSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!securityCheck.valid) {
      setError(securityCheck.reason || '请填写合法的主机地址');
      return;
    }
    if (!secret.trim()) {
      setError('请输入一次性配对码或连接密码');
      return;
    }
    setSubmitting(true);
    try {
      await pairManualHost({
        rawUrl,
        secret: secret.trim(),
        hostName: hostName.trim() || undefined,
        deviceName: deviceName.trim() || undefined,
      });
      getPlatformBridge().haptics.notification('success');
      navigate('/hosts');
    } catch (err) {
      getPlatformBridge().haptics.notification('error');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCodeSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (legacyCodeDetected) {
      setError('检测到旧版 v1 配对码，请升级电脑端 Agent Orchestrator 后重新生成配对码。');
      return;
    }
    if (!parsedOffer) {
      setError('无法识别为有效的 v2 配对码或链接，请检查粘贴内容。');
      return;
    }
    setSubmitting(true);
    try {
      await pairWithPairingCode(pairingInput, deviceName.trim() || undefined);
      getPlatformBridge().haptics.notification('success');
      navigate('/hosts');
    } catch (err) {
      getPlatformBridge().haptics.notification('error');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleScanQR = async () => {
    if (scanning) return;
    setError(null);
    setScanFeedback(null);
    setScanning(true);
    console.info('[AO] scanQR requested');
    try {
      const res = await getPlatformBridge().scanner.scanQR();
      if (res.ok) {
        const raw = res.raw.trim();
        console.info(`[AO] scanQR success rawLength=${raw.length}`);
        if (!raw) {
          setScanFeedback({ kind: 'error', text: '扫码结果为空，请重试。' });
          return;
        }

        const parsed = parsePairingCode(raw);
        if (parsed) {
          setMode('code');
          setPairingInput(raw);
          setScanFeedback({
            kind: 'info',
            text: `已识别配对码（${parsed.name}），请确认后点击“解析并配对主机”。`,
          });
          return;
        }

        if (/^https?:\/\//i.test(raw)) {
          setMode('manual');
          setRawUrl(raw);
          setScanFeedback({
            kind: 'info',
            text: '已识别主机地址，请补充一次性配对码后点击“配对并保存主机”。',
          });
          return;
        }

        setMode('code');
        setPairingInput(raw);
        setScanFeedback({
          kind: 'info',
          text: '已填入扫码内容，但未识别为 v2 配对码，请检查或手动修改。',
        });
        return;
      }

      console.info(`[AO] scanQR failed reason=${res.reason}`);
      if (res.reason === 'cancelled') {
        setScanFeedback({ kind: 'info', text: '扫码已取消，可重试或直接粘贴配对码。' });
      } else if (res.reason === 'permission_denied') {
        setScanFeedback({
          kind: 'error',
          text: '未获得相机权限，请在系统设置中允许相机后重试。',
        });
      } else if (res.reason === 'unsupported') {
        setScanFeedback({
          kind: 'error',
          text: res.message || '当前设备不支持原生扫码，请直接粘贴 v2 配对码或链接。',
        });
      } else {
        setScanFeedback({
          kind: 'error',
          text: `扫码失败：${res.message || '未知错误'}，请重试。`,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[AO] scanQR error: ${message}`);
      setScanFeedback({
        kind: 'error',
        text: `扫码未完成：${message}。请重试或直接粘贴配对码。`,
      });
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="inline-flex items-center gap-1.5 text-sm font-medium"
          style={{ color: 'var(--fg-secondary)' }}
        >
          <ArrowLeft className="h-4 w-4" />
          <span>返回</span>
        </button>
        <h1 className="text-base font-semibold">添加与配对主机</h1>
        <button
          type="button"
          onClick={handleScanQR}
          disabled={scanning}
          aria-label={scanning ? '正在打开相机' : '扫码'}
          className="inline-flex items-center gap-1.5 rounded-xl px-3 text-sm font-semibold transition-opacity disabled:opacity-60"
          style={{
            minHeight: 44,
            backgroundColor: 'var(--accent-soft)',
            color: 'var(--accent)',
          }}
        >
          {scanning ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <QrCode className="h-4 w-4" />
          )}
          <span>{scanning ? '打开相机…' : '扫码'}</span>
        </button>
      </div>

      {/* Mode Switcher */}
      <div
        className="grid grid-cols-2 gap-1 rounded-2xl p-1"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--border)' }}
      >
        <button
          type="button"
          onClick={() => {
            setMode('manual');
            setError(null);
          }}
          className="flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-semibold transition-colors"
          style={
            mode === 'manual'
              ? { backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }
              : { color: 'var(--muted)' }
          }
        >
          <Server className="h-3.5 w-3.5" />
          <span>手动输入地址</span>
        </button>
        <button
          type="button"
          onClick={() => {
            setMode('code');
            setError(null);
          }}
          className="flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-semibold transition-colors"
          style={
            mode === 'code'
              ? { backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }
              : { color: 'var(--muted)' }
          }
        >
          <Link2 className="h-3.5 w-3.5" />
          <span>粘贴 v2 配对码</span>
        </button>
      </div>

      {scanFeedback && (
        <div
          className="flex items-start gap-2 rounded-xl p-3 text-xs"
          role={scanFeedback.kind === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          style={
            scanFeedback.kind === 'error'
              ? { backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }
              : { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
          }
        >
          {scanFeedback.kind === 'error' ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <QrCode className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span>{scanFeedback.text}</span>
        </div>
      )}

      {mode === 'manual' ? (
        <form onSubmit={handleManualSubmit} className="ao-card space-y-4 p-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="host-url" className="text-xs font-semibold">
                主机地址（局域网 HTTP 或自定义 HTTPS）
              </label>
              {securityCheck.level !== 'invalid' && (
                <SecurityBadge level={securityCheck.level} />
              )}
            </div>
            <input
              id="host-url"
              type="text"
              className="ao-input font-mono"
              value={rawUrl}
              onChange={(e) => {
                setRawUrl(e.target.value);
                setProbeResult(null);
              }}
              placeholder="http://192.168.1.100:3011 或 https://ao.example.com"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <div className="flex flex-wrap gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => setRawUrl('http://192.168.1.10:3011')}
                className="rounded-lg px-2 py-1 text-[11px]"
                style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
              >
                局域网示例 (:3011)
              </button>
              <button
                type="button"
                onClick={() => setRawUrl('https://ao.example.com')}
                className="rounded-lg px-2 py-1 text-[11px]"
                style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
              >
                HTTPS 域名示例
              </button>
            </div>
            {securityCheck.level === 'blocked' && (
              <div
                className="mt-2 flex items-start gap-2 rounded-xl p-3 text-xs"
                style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
                role="alert"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{securityCheck.reason}</span>
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="pairing-secret" className="text-xs font-semibold">
              一次性配对码或连接密码
            </label>
            <div className="relative">
              <input
                id="pairing-secret"
                type={showSecret ? 'text' : 'password'}
                className="ao-input pr-10 font-mono"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder="输入 Connect Mobile 显示的配对码或密码"
                autoComplete="off"
              />
              <button
                type="button"
                onClick={() => setShowSecret((v) => !v)}
                aria-label={showSecret ? '隐藏凭据' : '显示凭据'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1"
                style={{ color: 'var(--muted)' }}
              >
                {showSecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
              将通过 <code className="font-mono">POST /api/v1/remote-host/devices</code> 换取专属
              <code className="font-mono"> aod_*</code> 设备令牌，不会明文保存配对码。
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="host-name" className="text-xs font-semibold">
                主机备注名（可选）
              </label>
              <input
                id="host-name"
                type="text"
                className="ao-input"
                value={hostName}
                onChange={(e) => setHostName(e.target.value)}
                placeholder="例如：办公室台式机"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="device-name" className="text-xs font-semibold">
                本机设备名
              </label>
              <input
                id="device-name"
                type="text"
                className="ao-input"
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                placeholder="AO Harmony Web"
              />
            </div>
          </div>

          {probeResult && (
            <div
              className="flex items-start gap-2 rounded-xl p-3 text-xs"
              style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
            >
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="space-y-0.5">
                <div className="font-semibold">
                  身份探测通过 · apiVersion: {probeResult.identity.apiVersion} ·{' '}
                  {probeResult.latencyMs}ms
                </div>
                <div className="font-mono text-[11px] opacity-90">
                  hostId: {probeResult.identity.hostId}
                </div>
              </div>
            </div>
          )}

          {error && (
            <div
              className="flex items-start gap-2 rounded-xl p-3 text-xs"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
              role="alert"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex flex-col gap-2.5 pt-1 sm:flex-row">
            <button
              type="button"
              onClick={handleProbeIdentity}
              disabled={!securityCheck.valid || probing || submitting}
              className="ao-btn-secondary sm:flex-1"
            >
              {probing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Radio className="h-4 w-4" />
              )}
              <span>先探测 /identity</span>
            </button>

            <button
              type="submit"
              disabled={!securityCheck.valid || !secret.trim() || submitting}
              className="ao-btn-primary sm:flex-1"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              <span>{submitting ? '正在配对...' : '配对并保存主机'}</span>
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={handleCodeSubmit} className="ao-card space-y-4 p-4">
          <div className="space-y-1.5">
            <label htmlFor="pairing-code-text" className="text-xs font-semibold">
              粘贴 v2 配对码或链接
            </label>
            <textarea
              id="pairing-code-text"
              rows={4}
              className="ao-input font-mono text-xs"
              value={pairingInput}
              onChange={(e) => {
                preflightSeqRef.current += 1;
                setPairingInput(e.target.value);
                setCodePreflight(null);
                setError(null);
              }}
              placeholder="支持 aomobile://pair#...、https://.../pair#... 或裸 Base64URL 配对码"
            />
          </div>

          {legacyCodeDetected && (
            <div
              className="flex items-start gap-2 rounded-xl p-3 text-xs"
              style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>检测到旧版 v1 配对码，请升级桌面端 AO 后重新生成 v2 配对码。</span>
            </div>
          )}

          {parsedOffer && (
            <div className="ao-card-elevated space-y-2 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold">{parsedOffer.name}</span>
                <span style={{ color: 'var(--muted)' }}>
                  {parsedOffer.endpoints.length} 个候选端点
                </span>
              </div>
              <div className="space-y-1">
                {parsedOffer.endpoints.map((ep, idx) => (
                  <div
                    key={`${ep.kind}-${ep.host}-${ep.port}-${idx}`}
                    className="flex items-center justify-between gap-2 font-mono text-[11px]"
                  >
                    <span className="truncate">
                      {ep.secure ? 'https' : 'http'}://{ep.host}:{ep.port}
                    </span>
                    <SecurityBadge level={ep.secure ? 'https-tls' : 'lan-http'} compact />
                  </div>
                ))}
              </div>
              {codePreflight && (
                <div
                  data-testid="pairing-code-preflight"
                  className="flex items-start gap-2 rounded-lg px-2.5 py-2 text-[11px]"
                  style={
                    codePreflight.status === 'ok'
                      ? { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
                      : codePreflight.status === 'probing'
                        ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
                        : { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
                  }
                >
                  {codePreflight.status === 'probing' ? (
                    <>
                      <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" />
                      <span>正在预检主机身份...</span>
                    </>
                  ) : codePreflight.status === 'ok' ? (
                    <>
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        预检通过 · apiVersion: {codePreflight.identity.apiVersion} ·{' '}
                        {codePreflight.latencyMs}ms（{codePreflight.endpointUrl}）
                      </span>
                    </>
                  ) : codePreflight.status === 'mismatch' ? (
                    <>
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        主机标识不匹配：预期 {codePreflight.expectedHostId}，实际{' '}
                        {codePreflight.actualHostId}
                      </span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>预检未连通（{codePreflight.message}），仍可点击下方按钮重试配对。</span>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="code-device-name" className="text-xs font-semibold">
              本机设备名
            </label>
            <input
              id="code-device-name"
              type="text"
              className="ao-input"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              placeholder="AO Harmony Web"
            />
          </div>

          {error && (
            <div
              className="flex items-start gap-2 rounded-xl p-3 text-xs"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
              role="alert"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={!parsedOffer || submitting}
            className="ao-btn-primary w-full"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>{submitting ? '正在竞速连接并配对...' : '解析并配对主机'}</span>
          </button>
        </form>
      )}
    </div>
  );
}
