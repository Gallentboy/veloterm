import {
  AlertCircle,
  ArrowLeftRight,
  Check,
  Clock,
  Copy,
  FileCode,
  KeyRound,
  ShieldCheck,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { CertViewer, type CertParseResult } from '@/components/files/CertViewer';
import { Button } from '@/components/ui/button';
import { SelectMenu } from '@/components/ui/SelectMenu';
import { Spinner } from '@/components/ui/spinner';
import { writeClipboardText } from '@/lib/clipboard';
import { cn } from '@/lib/utils';
import {
  convertConfig,
  decodeBase64Utf8,
  decodeJwt,
  decodeUnicodeEscape,
  encodeBase64Utf8,
  encodeUnicodeEscape,
  type ConfigFormat,
} from '@/utils/configConverter';

type DevToolTab = 'config' | 'codec' | 'timeCron' | 'ssl';
type CodecKind = 'base64' | 'url' | 'unicode' | 'jwt';

function CopyButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <ControlHintTooltip title={t('common.copy', { defaultValue: '复制' })} side="bottom">
      <Button
        type="button"
        size="xs"
        variant="ghost"
        disabled={!text}
        onClick={() => {
          void writeClipboardText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
        className="h-7 gap-1 px-2 text-ui-xs"
      >
        {copied ? <Check className="size-3.5 text-terminal-green" /> : <Copy className="size-3.5" />}
        <span>{copied ? t('devTools.copied') : t('devTools.copy')}</span>
      </Button>
    </ControlHintTooltip>
  );
}

const ConfigConverterPanel = memo(function ConfigConverterPanel() {
  const { t } = useTranslation();
  const [fromFmt, setFromFmt] = useState<ConfigFormat>('yaml');
  const [toFmt, setToFmt] = useState<ConfigFormat>('properties');
  const [input, setInput] = useState(
    'server:\n  port: 8080\nspring:\n  application:\n    name: veloterm\n',
  );

  const formatOptions = useMemo(
    () => [
      { value: 'yaml', label: 'YAML' },
      { value: 'properties', label: 'Properties' },
      { value: 'json', label: 'JSON' },
    ],
    [],
  );

  const { output, error } = useMemo(() => {
    try {
      return { output: convertConfig(input, fromFmt, toFmt), error: null };
    } catch (err) {
      return { output: '', error: err instanceof Error ? err.message : String(err) };
    }
  }, [input, fromFmt, toFmt]);

  const handleSwap = useCallback(() => {
    const prevOut = output;
    setFromFmt(toFmt);
    setToFmt(fromFmt);
    if (!error && prevOut) {
      setInput(prevOut);
    }
  }, [fromFmt, toFmt, output, error]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-surface/50 px-3 py-2">
        <div className="flex items-center gap-2">
          <div className="w-36">
            <SelectMenu
              value={fromFmt}
              options={formatOptions}
              onChange={(v) => setFromFmt(v as ConfigFormat)}
            />
          </div>
          <ControlHintTooltip title={t('devTools.swapFormats')} side="bottom">
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              onClick={handleSwap}
              aria-label={t('devTools.swapFormats')}
              className="size-7"
            >
              <ArrowLeftRight className="size-3.5" />
            </Button>
          </ControlHintTooltip>
          <div className="w-36">
            <SelectMenu
              value={toFmt}
              options={formatOptions}
              onChange={(v) => setToFmt(v as ConfigFormat)}
            />
          </div>
        </div>
        <CopyButton text={output} />
      </div>

      {error ? (
        <div className="flex shrink-0 items-center gap-1.5 rounded-lg border border-warning/30 bg-warning/10 px-3 py-1.5 text-ui-xs text-warning">
          <AlertCircle className="size-3.5 shrink-0" />
          <span className="truncate">{error}</span>
        </div>
      ) : null}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2">
        <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
          <div className="border-b border-border/60 bg-surface/70 px-3 py-1.5 text-ui-xs font-medium text-foreground-subtle">
            {t('devTools.sourceInput')} ({fromFmt.toUpperCase()})
          </div>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            spellCheck={false}
            className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-ui-xs text-foreground outline-none"
          />
        </div>
        <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
          <div className="border-b border-border/60 bg-surface/70 px-3 py-1.5 text-ui-xs font-medium text-foreground-subtle">
            {t('devTools.convertedOutput')} ({toFmt.toUpperCase()})
          </div>
          <textarea
            value={output}
            readOnly
            spellCheck={false}
            className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-ui-xs text-foreground outline-none"
          />
        </div>
      </div>
    </div>
  );
});

const CodecJwtPanel = memo(function CodecJwtPanel() {
  const { t } = useTranslation();
  const [kind, setKind] = useState<CodecKind>('base64');
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [error, setError] = useState<string | null>(null);

  const kindOptions = useMemo(
    () => [
      { value: 'base64', label: t('devTools.codecBase64', 'Base64 (UTF-8)') },
      { value: 'url', label: t('devTools.codecUrl', 'URL 编解码') },
      { value: 'unicode', label: t('devTools.codecUnicode', 'Unicode (\\uXXXX)') },
      { value: 'jwt', label: t('devTools.codecJwt', 'JWT 解析') },
    ],
    [t],
  );

  const jwtResult = useMemo(() => {
    if (kind !== 'jwt' || !input.trim()) return { data: null, err: null };
    try {
      return { data: decodeJwt(input), err: null };
    } catch (err) {
      return { data: null, err: err instanceof Error ? err.message : String(err) };
    }
  }, [kind, input]);

  const runEncode = useCallback(() => {
    setError(null);
    try {
      if (kind === 'base64') setOutput(encodeBase64Utf8(input));
      else if (kind === 'url') setOutput(encodeURIComponent(input));
      else if (kind === 'unicode') setOutput(encodeUnicodeEscape(input));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [kind, input]);

  const runDecode = useCallback(() => {
    setError(null);
    try {
      if (kind === 'base64') setOutput(decodeBase64Utf8(input));
      else if (kind === 'url') setOutput(decodeURIComponent(input));
      else if (kind === 'unicode') setOutput(decodeUnicodeEscape(input));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [kind, input]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-surface/50 px-3 py-2">
        <div className="flex items-center gap-2">
          <div className="w-48">
            <SelectMenu
              value={kind}
              options={kindOptions}
              onChange={(v) => {
                setKind(v as CodecKind);
                setError(null);
              }}
            />
          </div>
          {kind !== 'jwt' ? (
            <>
              <Button type="button" size="sm" variant="outline" onClick={runEncode} className="h-7 text-ui-xs">
                {t('devTools.encode')}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={runDecode} className="h-7 text-ui-xs">
                {t('devTools.decode')}
              </Button>
            </>
          ) : null}
        </div>
        {kind !== 'jwt' ? <CopyButton text={output} /> : null}
      </div>

      {(error || jwtResult.err) ? (
        <div className="flex shrink-0 items-center gap-1.5 rounded-lg border border-terminal-red/30 bg-terminal-red/10 px-3 py-1.5 text-ui-xs text-terminal-red">
          <AlertCircle className="size-3.5 shrink-0" />
          <span className="truncate">{error ?? jwtResult.err}</span>
        </div>
      ) : null}

      {kind === 'jwt' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
            spellCheck={false}
            className="h-24 shrink-0 resize-none rounded-xl border border-border/70 bg-surface/40 p-3 font-mono text-ui-xs text-foreground outline-none focus:border-accent"
          />
          {jwtResult.data ? (
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2">
              <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                <div className="flex items-center justify-between border-b border-border/60 bg-surface/70 px-3 py-1.5 text-ui-xs font-medium text-foreground-subtle">
                  <span>{t('devTools.jwtHeader', '头部 (Header)')}</span>
                  <CopyButton text={jwtResult.data.header} />
                </div>
                <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-ui-xs text-foreground">
                  {jwtResult.data.header}
                </pre>
              </div>
              <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
                <div className="flex items-center justify-between border-b border-border/60 bg-surface/70 px-3 py-1.5 text-ui-xs font-medium text-foreground-subtle">
                  <span>
                    {t('devTools.jwtPayload', '载荷 (Payload)')}
                    {jwtResult.data.exp !== undefined ? (
                      <span
                        className={cn(
                          'ml-2 rounded px-1.5 py-0.5 text-ui-xs',
                          jwtResult.data.exp * 1000 > Date.now()
                            ? 'bg-terminal-green/15 text-terminal-green'
                            : 'bg-terminal-red/15 text-terminal-red',
                        )}
                      >
                        exp: {new Date(jwtResult.data.exp * 1000).toLocaleString()}
                      </span>
                    ) : null}
                  </span>
                  <CopyButton text={jwtResult.data.payload} />
                </div>
                <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-ui-xs text-foreground">
                  {jwtResult.data.payload}
                </pre>
              </div>
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-border/70 text-ui-xs text-foreground-subtlest">
              {t('devTools.jwtHint')}
            </div>
          )}
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={t('devTools.sourceInput')}
            spellCheck={false}
            className="min-h-0 resize-none rounded-xl border border-border/70 bg-surface/40 p-3 font-mono text-ui-xs text-foreground outline-none focus:border-accent"
          />
          <textarea
            value={output}
            readOnly
            placeholder={t('devTools.convertedOutput')}
            spellCheck={false}
            className="min-h-0 resize-none rounded-xl border border-border/70 bg-surface/40 p-3 font-mono text-ui-xs text-foreground outline-none"
          />
        </div>
      )}
    </div>
  );
});

const TimeCronPanel = memo(function TimeCronPanel() {
  const { t } = useTranslation();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [tsInput, setTsInput] = useState(() => String(Math.floor(Date.now() / 1000)));
  const [dateInput, setDateInput] = useState(() => new Date().toISOString().slice(0, 19).replace('T', ' '));

  const [cronExpr, setCronExpr] = useState('0 */5 * * * *');
  const [cronNextTimes, setCronNextTimes] = useState<number[]>([]);
  const [cronError, setCronError] = useState<string | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const cronPresets = useMemo(
    () => [
      { value: '0 * * * * *', label: t('devTools.cronEveryMin') },
      { value: '0 */5 * * * *', label: t('devTools.cronEvery5Min') },
      { value: '0 0 * * * *', label: t('devTools.cronHourly') },
      { value: '0 0 2 * * *', label: t('devTools.cronDaily2am') },
      { value: '0 30 9 * * 1-5', label: t('devTools.cronWorkday930') },
    ],
    [t],
  );

  const parsedTsDate = useMemo(() => {
    const num = Number(tsInput.trim());
    if (!Number.isFinite(num) || tsInput.trim() === '') return null;
    const ms = Math.abs(num) < 1e11 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }, [tsInput]);

  const parsedDateTs = useMemo(() => {
    const d = new Date(dateInput.trim());
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }, [dateInput]);

  useEffect(() => {
    if (!cronExpr.trim()) {
      setCronNextTimes([]);
      setCronError(null);
      return;
    }
    void invoke<number[]>('scheduler_preview_next', { cronExpr, count: 10 })
      .then((list) => {
        setCronNextTimes(list);
        setCronError(null);
      })
      .catch((err) => {
        setCronNextTimes([]);
        setCronError(err instanceof Error ? err.message : String(err));
      });
  }, [cronExpr]);

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-2">
      {/* 时间戳互转 */}
      <div className="flex flex-col gap-3 rounded-xl border border-border/70 bg-surface/40 p-4">
        <div className="flex items-center justify-between">
          <span className="text-ui-sm font-semibold text-foreground">{t('devTools.timestampTitle')}</span>
          <span className="font-mono text-ui-xs text-terminal-blue">
            {Math.floor(nowMs / 1000)}s / {nowMs}ms
          </span>
        </div>

        <div className="space-y-1.5">
          <label className="text-ui-xs text-foreground-subtle">{t('devTools.tsToDate')}</label>
          <input
            type="text"
            value={tsInput}
            onChange={(e) => setTsInput(e.target.value)}
            className="h-8 w-full rounded-md border border-border/70 bg-background px-2.5 font-mono text-ui-xs outline-none focus:border-accent"
          />
          <div className="rounded-md bg-background/60 px-2.5 py-2 font-mono text-ui-xs text-foreground">
            {parsedTsDate ? (
              <>
                <div>{t('devTools.localTimeLabel', '本地时间')}: {parsedTsDate.toLocaleString()}</div>
                <div className="text-foreground-subtle">ISO: {parsedTsDate.toISOString()}</div>
              </>
            ) : (
              <span className="text-terminal-red">{t('devTools.invalidTimestamp')}</span>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="text-ui-xs text-foreground-subtle">{t('devTools.dateToTs')}</label>
          <input
            type="text"
            value={dateInput}
            onChange={(e) => setDateInput(e.target.value)}
            className="h-8 w-full rounded-md border border-border/70 bg-background px-2.5 font-mono text-ui-xs outline-none focus:border-accent"
          />
          <div className="rounded-md bg-background/60 px-2.5 py-2 font-mono text-ui-xs text-foreground">
            {parsedDateTs !== null ? (
              <>
                <div>{t('devTools.secondsLabel', '秒')}: {Math.floor(parsedDateTs / 1000)}</div>
                <div className="text-foreground-subtle">{t('devTools.millisLabel', '毫秒')}: {parsedDateTs}</div>
              </>
            ) : (
              <span className="text-terminal-red">{t('devTools.invalidDate')}</span>
            )}
          </div>
        </div>
      </div>

      {/* Cron 表达式推演 */}
      <div className="flex flex-col gap-3 rounded-xl border border-border/70 bg-surface/40 p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui-sm font-semibold text-foreground">{t('devTools.cronTitle')}</span>
          <div className="w-44">
            <SelectMenu
              value=""
              options={cronPresets}
              placeholder={t('devTools.cronPreset')}
              onChange={(v) => setCronExpr(v)}
            />
          </div>
        </div>

        <input
          type="text"
          value={cronExpr}
          onChange={(e) => setCronExpr(e.target.value)}
          placeholder="0 */5 * * * *"
          className="h-8 w-full rounded-md border border-border/70 bg-background px-2.5 font-mono text-ui-xs outline-none focus:border-accent"
        />

        {cronError ? (
          <div className="rounded-md border border-terminal-red/30 bg-terminal-red/10 px-2.5 py-1.5 text-ui-xs text-terminal-red">
            {cronError}
          </div>
        ) : (
          <div className="flex flex-1 flex-col gap-1 overflow-y-auto rounded-lg border border-border/50 bg-background/60 p-2.5">
            <span className="mb-1 text-ui-2xs font-medium text-foreground-subtle">
              {t('devTools.cronNext10')}
            </span>
            {cronNextTimes.map((ts, idx) => (
              <div key={`${ts}-${idx}`} className="flex items-center justify-between font-mono text-ui-xs">
                <span className="text-foreground-subtlest">#{idx + 1}</span>
                <span className="text-foreground">{new Date(ts * 1000).toLocaleString()}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

const SslProbePanel = memo(function SslProbePanel() {
  const { t } = useTranslation();
  const [host, setHost] = useState('github.com');
  const [port, setPort] = useState('443');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CertParseResult | null>(null);

  const handleProbe = useCallback(async () => {
    const trimmed = host.trim();
    if (!trimmed) return;
    setLoading(true);
    setError(null);
    try {
      const p = Number(port.trim());
      const res = await invoke<CertParseResult>('probe_remote_ssl_cert', {
        host: trimmed,
        port: Number.isFinite(p) && p > 0 ? p : 443,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [host, port]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-surface/50 px-3 py-2">
        <input
          type="text"
          value={host}
          onChange={(e) => setHost(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleProbe();
          }}
          placeholder="example.com"
          className="h-8 min-w-[220px] flex-1 rounded-md border border-border/70 bg-background px-2.5 font-mono text-ui-xs outline-none focus:border-accent"
        />
        <input
          type="text"
          value={port}
          onChange={(e) => setPort(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleProbe();
          }}
          placeholder="443"
          className="h-8 w-20 rounded-md border border-border/70 bg-background px-2.5 font-mono text-ui-xs outline-none focus:border-accent"
        />
        <Button type="button" size="sm" disabled={loading || !host.trim()} onClick={() => void handleProbe()}>
          {loading ? <Spinner className="mr-1.5 size-3.5" /> : <ShieldCheck className="mr-1.5 size-3.5" />}
          <span>{t('devTools.sslProbeBtn')}</span>
        </Button>
      </div>

      {error ? (
        <div className="flex shrink-0 items-center gap-1.5 rounded-lg border border-terminal-red/30 bg-terminal-red/10 px-3 py-2 text-ui-xs text-terminal-red">
          <AlertCircle className="size-4 shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      ) : null}

      {result ? (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-border/70 bg-surface/30">
          <CertViewer content={result.rawPem} />
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 text-center text-foreground-subtle">
          <ShieldCheck className="size-9 text-foreground-subtlest" />
          <p className="text-ui-sm">{t('devTools.sslEmptyHint')}</p>
        </div>
      )}
    </div>
  );
});

export const DevToolsScreen = memo(function DevToolsScreen() {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<DevToolTab>('config');

  const tabs: Array<{ id: DevToolTab; label: string; icon: typeof FileCode }> = useMemo(
    () => [
      { id: 'config', label: t('devTools.tabConfig'), icon: FileCode },
      { id: 'codec', label: t('devTools.tabCodec'), icon: KeyRound },
      { id: 'timeCron', label: t('devTools.tabTimeCron'), icon: Clock },
      { id: 'ssl', label: t('devTools.tabSsl'), icon: ShieldCheck },
    ],
    [t],
  );

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      {/* 顶部 Tab 栏 */}
      <div className="flex shrink-0 items-center gap-1 border-b border-border/50 px-3 py-1.5">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-ui-xs font-medium transition-colors select-none',
                active
                  ? 'bg-selected text-foreground shadow-xs'
                  : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
              )}
            >
              <Icon className={cn('size-3.5', active ? 'text-terminal-blue' : 'text-foreground-subtle')} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      <div className="flex min-h-0 flex-1 flex-col p-4">
        {activeTab === 'config' ? (
          <ConfigConverterPanel />
        ) : activeTab === 'codec' ? (
          <CodecJwtPanel />
        ) : activeTab === 'timeCron' ? (
          <TimeCronPanel />
        ) : (
          <SslProbePanel />
        )}
      </div>
    </section>
  );
});
