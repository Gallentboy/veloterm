import {
  AlertCircle,
  Braces,
  Check,
  Copy,
  Globe,
  Plus,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { Button } from '@/components/ui/button';
import { SelectMenu } from '@/components/ui/SelectMenu';
import { Spinner } from '@/components/ui/spinner';
import { useHostsStore } from '@/hosts/HostsProvider';
import { writeClipboardText } from '@/lib/clipboard';
import { cn } from '@/lib/utils';
import { getDbKv, setDbKv } from '@/services/dbStorage';

interface HeaderKV {
  id: number;
  key: string;
  value: string;
}

interface EnvVarKV {
  id: number;
  key: string;
  value: string;
}

interface HttpResponseResult {
  status: number;
  statusText: string;
  durationMs: number;
  headers: Array<{ key: string; value: string }>;
  body: string;
  via: string;
}

const ENV_STORAGE_KEY = 'veloterm:http-client:envs';

let nextRowId = 100;

function loadEnvVars(): EnvVarKV[] {
  try {
    const raw = getDbKv(ENV_STORAGE_KEY);
    if (!raw) return [{ id: 1, key: 'baseUrl', value: 'https://httpbin.org' }];
    const arr = JSON.parse(raw) as Array<{ key: string; value: string }>;
    return arr.map((e, idx) => ({ id: idx + 1, key: e.key, value: e.value }));
  } catch {
    return [{ id: 1, key: 'baseUrl', value: 'https://httpbin.org' }];
  }
}

function interpolateEnv(text: string, envs: EnvVarKV[]): string {
  let out = text;
  for (const e of envs) {
    const k = e.key.trim();
    if (k) {
      out = out.split(`{{${k}}}`).join(e.value);
    }
  }
  return out;
}

export const HttpClientScreen = memo(function HttpClientScreen() {
  const { t } = useTranslation();
  const { hosts } = useHostsStore();

  const [method, setMethod] = useState('GET');
  const [url, setUrl] = useState('{{baseUrl}}/get');
  const [channelValue, setChannelValue] = useState('local');
  const [insecureTls, setInsecureTls] = useState(false);

  const [reqTab, setReqTab] = useState<'headers' | 'body' | 'env'>('headers');
  const [resTab, setResTab] = useState<'body' | 'headers'>('body');

  const [headers, setHeaders] = useState<HeaderKV[]>([
    { id: 1, key: 'Accept', value: 'application/json' },
  ]);
  const [body, setBody] = useState('{\n  "hello": "veloterm"\n}');
  const [envs, setEnvs] = useState<EnvVarKV[]>(() => loadEnvVars());

  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<HttpResponseResult | null>(null);
  const [copiedBody, setCopiedBody] = useState(false);

  const methodOptions = useMemo(
    () => [
      { value: 'GET', label: 'GET' },
      { value: 'POST', label: 'POST' },
      { value: 'PUT', label: 'PUT' },
      { value: 'DELETE', label: 'DELETE' },
      { value: 'PATCH', label: 'PATCH' },
      { value: 'HEAD', label: 'HEAD' },
    ],
    [],
  );

  const channelOptions = useMemo(
    () => [
      { value: 'local', label: t('httpClient.viaLocal') },
      ...hosts.map((h) => ({
        value: `ssh:${h.id}`,
        label: `${t('httpClient.viaSsh')}: ${h.name}`,
        description: `${h.username}@${h.host}`,
      })),
    ],
    [hosts, t],
  );

  const envsRef = useRef(envs);
  envsRef.current = envs;
  const updateEnvs = useCallback((updater: (prev: EnvVarKV[]) => EnvVarKV[]) => {
    const next = updater(envsRef.current);
    envsRef.current = next;
    setEnvs(next);
    // 持久化副作用放在状态更新器之外（StrictMode 双调用更新器时不重复写库）
    setDbKv(
      ENV_STORAGE_KEY,
      JSON.stringify(next.map(({ key, value }) => ({ key, value }))),
    );
  }, []);

  const handleSend = useCallback(async () => {
    const resolvedUrl = interpolateEnv(url.trim(), envs);
    if (!resolvedUrl) return;
    setSending(true);
    setError(null);
    try {
      const sshHostId = channelValue.startsWith('ssh:')
        ? Number(channelValue.slice(4))
        : null;
      const res = await invoke<HttpResponseResult>('http_send_request', {
        spec: {
          method,
          url: resolvedUrl,
          headers: headers
            .filter((h) => h.key.trim() !== '')
            .map((h) => ({
              key: interpolateEnv(h.key, envs),
              value: interpolateEnv(h.value, envs),
            })),
          body:
            method === 'GET' || method === 'HEAD'
              ? null
              : interpolateEnv(body, envs),
          timeoutSecs: 20,
          insecureTls,
          sshHostId,
        },
      });
      setResponse(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }, [url, envs, channelValue, method, headers, body, insecureTls]);

  const formattedResponseBody = useMemo(() => {
    if (!response) return '';
    try {
      const parsed = JSON.parse(response.body);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return response.body;
    }
  }, [response]);

  const handleFormatBodyJson = useCallback(() => {
    try {
      const parsed = JSON.parse(body);
      setBody(JSON.stringify(parsed, null, 2));
    } catch {
      // 非 JSON 不做处理
    }
  }, [body]);

  return (
    <section className="flex h-full min-h-0 flex-col gap-3 overflow-hidden bg-background p-4">
      {/* 顶部请求栏 */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-surface/50 px-3 py-2">
        <div className="w-28 shrink-0">
          <SelectMenu value={method} options={methodOptions} onChange={setMethod} />
        </div>

        <input
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSend();
          }}
          placeholder="https://api.example.com/v1/health"
          className="h-8 min-w-[240px] flex-1 rounded-md border border-border/70 bg-background px-3 font-mono text-ui-xs text-foreground outline-none focus:border-accent"
        />

        <div className="w-48 shrink-0">
          <SelectMenu value={channelValue} options={channelOptions} onChange={setChannelValue} />
        </div>

        <button
          type="button"
          role="checkbox"
          aria-checked={insecureTls}
          onClick={() => setInsecureTls((v) => !v)}
          className={cn(
            'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-ui-xs font-medium transition-colors select-none',
            insecureTls
              ? 'border-warning/50 bg-warning/15 text-foreground'
              : 'border-border/70 bg-surface/60 text-foreground-subtle hover:bg-hover',
          )}
        >
          <span
            className={cn(
              'flex size-3.5 items-center justify-center rounded-[3px] border',
              insecureTls ? 'border-warning bg-warning text-background' : 'border-foreground-subtlest/50',
            )}
          >
            {insecureTls ? <Check className="size-2.5 stroke-[3]" /> : null}
          </span>
          <span>{t('httpClient.insecureTls')}</span>
        </button>

        <Button
          type="button"
          size="sm"
          disabled={sending || !url.trim()}
          onClick={() => void handleSend()}
          className="h-8 gap-1.5 px-4"
        >
          {sending ? <Spinner className="size-3.5" /> : <Send className="size-3.5" />}
          <span>{t('httpClient.send')}</span>
        </Button>
      </div>

      {error ? (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-terminal-red/30 bg-terminal-red/10 px-3 py-1.5 text-ui-xs text-terminal-red">
          <div className="flex items-center gap-1.5 truncate">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
          <button type="button" onClick={() => setError(null)}>
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {/* 上下/左右分栏：请求配置 + 响应结果 */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-2">
        {/* 请求配置 */}
        <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
          <div className="flex shrink-0 items-center justify-between border-b border-border/60 bg-surface/70 px-3 py-1.5">
            <div className="flex items-center gap-1">
              {(
                [
                  {
                    id: 'headers',
                    label: t('httpClient.reqHeadersTab', '请求头 ({{count}})', { count: headers.length }),
                  },
                  { id: 'body', label: t('httpClient.reqBodyTab', '请求体') },
                  { id: 'env', label: `${t('httpClient.envVars')} (${envs.length})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setReqTab(tab.id)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-ui-xs font-medium transition-colors',
                    reqTab === tab.id
                      ? 'bg-selected text-foreground'
                      : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {reqTab === 'body' ? (
              <ControlHintTooltip title={t('httpClient.formatJson')} side="bottom">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={handleFormatBodyJson}
                  className="h-6 gap-1 px-2 text-ui-xs"
                >
                  <Braces className="size-3" />
                  <span>JSON</span>
                </Button>
              </ControlHintTooltip>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 overflow-auto p-3">
            {reqTab === 'headers' ? (
              <div className="flex flex-col gap-2">
                {headers.map((h) => (
                  <div key={h.id} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={h.key}
                      onChange={(e) =>
                        setHeaders((prev) =>
                          prev.map((row) => (row.id === h.id ? { ...row, key: e.target.value } : row)),
                        )
                      }
                      placeholder={t('httpClient.headerPlaceholder', '请求头')}
                      className="h-7 w-40 rounded border border-border/70 bg-background px-2 font-mono text-ui-xs outline-none focus:border-accent"
                    />
                    <input
                      type="text"
                      value={h.value}
                      onChange={(e) =>
                        setHeaders((prev) =>
                          prev.map((row) =>
                            row.id === h.id ? { ...row, value: e.target.value } : row,
                          ),
                        )
                      }
                      placeholder={t('httpClient.valuePlaceholder', '值')}
                      className="h-7 min-w-0 flex-1 rounded border border-border/70 bg-background px-2 font-mono text-ui-xs outline-none focus:border-accent"
                    />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      onClick={() => setHeaders((prev) => prev.filter((row) => row.id !== h.id))}
                      className="size-7 text-foreground-subtle hover:text-terminal-red"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    setHeaders((prev) => [...prev, { id: ++nextRowId, key: '', value: '' }])
                  }
                  className="w-fit gap-1"
                >
                  <Plus className="size-3.5" />
                  <span>{t('httpClient.addRow')}</span>
                </Button>
              </div>
            ) : reqTab === 'body' ? (
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                spellCheck={false}
                className="h-full w-full resize-none rounded-lg border border-border/60 bg-background/60 p-3 font-mono text-ui-xs text-foreground outline-none focus:border-accent"
              />
            ) : (
              <div className="flex flex-col gap-2">
                <p className="text-ui-xs text-foreground-subtle">{t('httpClient.envTip')}</p>
                {envs.map((env) => (
                  <div key={env.id} className="flex items-center gap-2">
                    <input
                      type="text"
                      value={env.key}
                      onChange={(e) =>
                        updateEnvs((prev) =>
                          prev.map((row) =>
                            row.id === env.id ? { ...row, key: e.target.value } : row,
                          ),
                        )
                      }
                      placeholder={t('httpClient.keyPlaceholder', '键')}
                      className="h-7 w-40 rounded border border-border/70 bg-background px-2 font-mono text-ui-xs outline-none focus:border-accent"
                    />
                    <input
                      type="text"
                      value={env.value}
                      onChange={(e) =>
                        updateEnvs((prev) =>
                          prev.map((row) =>
                            row.id === env.id ? { ...row, value: e.target.value } : row,
                          ),
                        )
                      }
                      placeholder={t('httpClient.valuePlaceholder', '值')}
                      className="h-7 min-w-0 flex-1 rounded border border-border/70 bg-background px-2 font-mono text-ui-xs outline-none focus:border-accent"
                    />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      onClick={() => updateEnvs((prev) => prev.filter((row) => row.id !== env.id))}
                      className="size-7 text-foreground-subtle hover:text-terminal-red"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    updateEnvs((prev) => [...prev, { id: ++nextRowId, key: '', value: '' }])
                  }
                  className="w-fit gap-1"
                >
                  <Plus className="size-3.5" />
                  <span>{t('httpClient.addRow')}</span>
                </Button>
              </div>
            )}
          </div>
        </div>

        {/* 响应结果 */}
        <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
          <div className="flex shrink-0 items-center justify-between border-b border-border/60 bg-surface/70 px-3 py-1.5">
            <div className="flex items-center gap-1">
              {(['body', 'headers'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setResTab(tab)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-ui-xs font-medium transition-colors',
                    resTab === tab
                      ? 'bg-selected text-foreground'
                      : 'text-foreground-subtle hover:bg-hover hover:text-foreground',
                  )}
                >
                  {tab === 'body'
                    ? t('httpClient.resBodyTab', '响应体')
                    : t('httpClient.resHeadersTab', '响应头 ({{count}})', {
                        count: response?.headers.length ?? 0,
                      })}
                </button>
              ))}
            </div>

            {response ? (
              <div className="flex items-center gap-2 font-mono text-ui-xs">
                <span
                  className={cn(
                    'rounded px-1.5 py-0.5 font-semibold',
                    response.status >= 200 && response.status < 300
                      ? 'bg-terminal-green/15 text-terminal-green'
                      : response.status >= 400
                        ? 'bg-terminal-red/15 text-terminal-red'
                        : 'bg-warning/15 text-warning',
                  )}
                >
                  {response.status} {response.statusText}
                </span>
                <span className="text-foreground-subtle">{response.durationMs} ms</span>
                <span className="rounded bg-surface px-1.5 py-0.5 text-ui-xs uppercase text-foreground-subtlest">
                  {response.via}
                </span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  onClick={() => {
                    void writeClipboardText(formattedResponseBody).then(() => {
                      setCopiedBody(true);
                      setTimeout(() => setCopiedBody(false), 1500);
                    });
                  }}
                  className="size-6"
                >
                  {copiedBody ? (
                    <Check className="size-3.5 text-terminal-green" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </Button>
              </div>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 overflow-auto p-3">
            {!response ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-foreground-subtle">
                <Globe className="size-8 text-foreground-subtlest" />
                <p className="text-ui-sm">{t('httpClient.emptyHint')}</p>
              </div>
            ) : resTab === 'body' ? (
              <pre className="font-mono text-ui-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
                {formattedResponseBody}
              </pre>
            ) : (
              <div className="flex flex-col gap-1 font-mono text-ui-xs">
                {response.headers.map((h, idx) => (
                  <div key={`${h.key}-${idx}`} className="flex gap-2 border-b border-border/30 py-1">
                    <span className="w-48 shrink-0 font-semibold text-terminal-blue">{h.key}</span>
                    <span className="min-w-0 flex-1 text-foreground-subtle break-all">
                      {h.value}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
});
