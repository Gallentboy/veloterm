/**
 * WebHook JS / TS 脚本 Monaco 代码编辑器：
 * - 采用与「JS 脚本 (JsScriptScreen)」完全同构的 Monaco Editor 引擎与样式主题
 * - 注入全局 `webhook` 对象的 TypeScript 类型声明（`webhook.req`, `webhook.prev`, `webhook.steps`）
 * - 注入标准沙箱环境 d.ts（console, fetch, fs, crypto, sys）
 * - 支持查找替换、自动换行、代码折叠与快捷格式化
 */

import * as monaco from 'monaco-editor';
import { Copy, Check, Code2, Sparkles } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { setupMonacoEnvironment } from '@/editor/monacoEnvironment';
import { initMonacoTheme, VELOTERM_MONACO_THEME } from '@/editor/monacoTheme';
import { attachFindReplaceCommands, handleEditorKeyDownCapture } from '@/editor/findReplace';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { Button } from '@/components/ui/button';
import { monacoFontSize } from '@/lib/uiFont';
import { cn } from '@/lib/utils';

export interface WebhookScriptEditorProps {
  value: string;
  onChange: (val: string) => void;
  className?: string;
  height?: number | string;
  readOnly?: boolean;
}

const WEBHOOK_EXTRA_DTS = `
declare interface WebhookRequest<TBody = any> {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | string;
  readonly path: string;
  readonly clientIp: string;
  readonly pathParams: Readonly<Record<string, string>>;
  readonly queryParams: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyJson: Readonly<TBody> | null;
  readonly rawBody: string;
}

declare interface WebhookPrevOutput<TData = any> {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode?: number | null;
  readonly success: boolean;
  readonly data?: Readonly<TData> | null;
  readonly output: string;
}

declare interface WebhookStepHistoryItem<TData = any> {
  readonly stepIndex: number;
  readonly stepId: string;
  readonly stepName: string;
  readonly actionType: 'local_command' | 'ssh_command' | 'js_script';
  readonly success: boolean;
  readonly exitCode?: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly data?: Readonly<TData> | null;
  readonly durationMs: number;
}

declare interface WebhookGlobalContext<TBody = any, TData = any> {
  /** 触发本次 WebHook 的原始 HTTP 请求上下文 */
  readonly req: Readonly<WebhookRequest<TBody>>;
  /** 链式流水线中紧邻的前一个步骤执行输出（首个步骤执行时为 null） */
  readonly prev: Readonly<WebhookPrevOutput<TData> | null>;
  /** 链式流水线中先前已完成的所有步骤执行历史与返回数据 */
  readonly steps: ReadonlyArray<WebhookStepHistoryItem<TData>>;
}

/**
 * WebHook 全局上下文对象
 * 访问请求信息：webhook.req.bodyJson, webhook.req.queryParams, webhook.req.headers
 * 访问上一步输出：webhook.prev?.data, webhook.prev?.stdout, webhook.prev?.success
 * 访问历史步骤：webhook.steps[0].data
 */
declare const webhook: WebhookGlobalContext;

declare namespace console {
  function log(...args: any[]): void;
  function info(...args: any[]): void;
  function warn(...args: any[]): void;
  function error(...args: any[]): void;
}
`;

/**
 * 全局 monaco.typescript 默认值的引用计数补丁：多个 WebhookScriptEditor
 * 实例共享同一份全局默认值，首个挂载者保存并应用补丁，最后一个卸载者恢复，
 * 避免多实例各自 save/restore 的「最后写入者赢」互相覆盖。
 */
let webhookTypeDefaultsUsers = 0;
let savedWebhookCompilerOptions: {
  js: ReturnType<typeof monaco.typescript.javascriptDefaults.getCompilerOptions>;
  ts: ReturnType<typeof monaco.typescript.typescriptDefaults.getCompilerOptions>;
} | null = null;
let webhookTypeLibDisposables: monaco.IDisposable[] = [];

function acquireWebhookTypeDefaults(): void {
  if (webhookTypeDefaultsUsers === 0) {
    const ts = monaco.typescript;
    const jsPrev = ts.javascriptDefaults.getCompilerOptions();
    const tsPrev = ts.typescriptDefaults.getCompilerOptions();
    savedWebhookCompilerOptions = { js: jsPrev, ts: tsPrev };
    const tuned = {
      target: ts.ScriptTarget.ESNext,
      lib: ['esnext'],
      allowNonTsExtensions: true,
    };
    webhookTypeLibDisposables = [
      ts.javascriptDefaults.addExtraLib(WEBHOOK_EXTRA_DTS, 'veloterm-webhook.d.ts'),
      ts.typescriptDefaults.addExtraLib(WEBHOOK_EXTRA_DTS, 'veloterm-webhook.d.ts'),
    ];
    ts.javascriptDefaults.setCompilerOptions({ ...jsPrev, ...tuned });
    ts.typescriptDefaults.setCompilerOptions({ ...tsPrev, ...tuned });
  }
  webhookTypeDefaultsUsers += 1;
}

function releaseWebhookTypeDefaults(): void {
  webhookTypeDefaultsUsers = Math.max(0, webhookTypeDefaultsUsers - 1);
  if (webhookTypeDefaultsUsers > 0 || !savedWebhookCompilerOptions) return;
  for (const disposable of webhookTypeLibDisposables) {
    disposable.dispose();
  }
  webhookTypeLibDisposables = [];
  const ts = monaco.typescript;
  ts.javascriptDefaults.setCompilerOptions(savedWebhookCompilerOptions.js);
  ts.typescriptDefaults.setCompilerOptions(savedWebhookCompilerOptions.ts);
  savedWebhookCompilerOptions = null;
}

export const WebhookScriptEditor = memo(function WebhookScriptEditor({
  value,
  onChange,
  className,
  height = 240,
  readOnly = false,
}: WebhookScriptEditorProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<monaco.editor.ITextModel | null>(null);
  const [copied, setCopied] = useState(false);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });

  const isTs =
    value.includes('interface ') ||
    value.includes('type ') ||
    value.includes(': string') ||
    value.includes(': number') ||
    value.includes(': boolean');
  const language = isTs ? 'typescript' : 'javascript';

  // 1. 注入 WebHook 上下文 d.ts 声明（引用计数：多实例共享默认值，末个卸载恢复）
  useEffect(() => {
    acquireWebhookTypeDefaults();
    return () => {
      releaseWebhookTypeDefaults();
    };
  }, []);

  // 2. 初始化 Monaco 编辑器
  useEffect(() => {
    if (!containerRef.current) return;
    setupMonacoEnvironment();
    initMonacoTheme();

    const uri = monaco.Uri.parse(`inmemory://webhook-editor-${crypto.randomUUID()}.${isTs ? 'ts' : 'js'}`);
    const model = monaco.editor.createModel(value, language, uri);
    const contentListener = model.onDidChangeContent(() => {
      onChangeRef.current(model.getValue());
    });
    modelRef.current = model;

    const editor = monaco.editor.create(containerRef.current, {
      model,
      theme: VELOTERM_MONACO_THEME,
      automaticLayout: true,
      fontFamily: 'var(--font-mono)',
      fontLigatures: true,
      fontSize: monacoFontSize(1.5),
      lineHeight: 19,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      glyphMargin: false,
      folding: true,
      readOnly,
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      overviewRulerBorder: false,
      scrollbar: {
        vertical: 'auto',
        horizontal: 'auto',
        verticalScrollbarSize: 7,
        horizontalScrollbarSize: 7,
        useShadows: false,
      },
      padding: { top: 8, bottom: 8 },
      tabSize: 2,
      suggestSelection: 'first',
    });
    editorRef.current = editor;

    attachFindReplaceCommands(editor);

    return () => {
      contentListener.dispose();
      editor.dispose();
      model.dispose();
      editorRef.current = null;
      modelRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 2.1 运行时切换 JS / TS（value 推导出的语言变化时同步模型语言）
  useEffect(() => {
    const model = modelRef.current;
    if (!model || model.isDisposed() || model.getLanguageId() === language) return;
    monaco.editor.setModelLanguage(model, language);
  }, [language]);

  // 2.2 只读态变化同步到已创建的编辑器
  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly });
  }, [readOnly]);

  // 当外部 value 改变且与当前 model 不一致时同步（如切换步骤）
  useEffect(() => {
    if (modelRef.current && modelRef.current.getValue() !== value) {
      modelRef.current.setValue(value);
    }
  }, [value]);

  const handleCopy = () => {
    if (!editorRef.current) return;
    void navigator.clipboard.writeText(editorRef.current.getValue());
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleInsertTemplate = (snippet: string) => {
    if (!editorRef.current) return;
    const editor = editorRef.current;
    const selection = editor.getSelection();
    if (!selection) return;
    editor.executeEdits('insert-snippet', [
      {
        range: selection,
        text: snippet,
        forceMoveMarkers: true,
      },
    ]);
    editor.focus();
  };

  return (
    <div
      className={cn(
        'group flex flex-col rounded-lg border border-border bg-input overflow-hidden shadow-xs transition-colors focus-within:border-border-hover',
        className,
      )}
    >
      {/* 编辑器顶栏辅助条 */}
      <div className="flex h-7 shrink-0 items-center justify-between border-b border-border/50 bg-surface/50 px-2.5 text-ui-2xs text-foreground-subtle select-none">
        <div className="flex items-center gap-2">
          <Code2 className="size-3 text-terminal-yellow" />
          <span className="font-mono font-medium text-foreground">
            {language === 'typescript' ? 'TypeScript' : 'JavaScript'} (V8)
          </span>
          <span className="text-border">|</span>
          {/* 快捷插值提示按钮 */}
          <ControlHintTooltip title={t('webhook.insertReqSnippet', { defaultValue: '插入请求解构' })} side="top">
            <button
              type="button"
              onClick={() => handleInsertTemplate('const { method, path, bodyJson } = webhook.req;\n')}
              className="flex items-center gap-1 text-ui-xs text-foreground-subtlest hover:text-foreground transition-colors"
            >
              <Sparkles className="size-2.5 text-terminal-blue" />
              <span>+ webhook.req</span>
            </button>
          </ControlHintTooltip>
          <ControlHintTooltip title={t('webhook.insertPrevSnippet', { defaultValue: '插入前一步数据' })} side="top">
            <button
              type="button"
              onClick={() => handleInsertTemplate('const prevData = webhook.prev?.data;\n')}
              className="flex items-center gap-1 text-ui-xs text-foreground-subtlest hover:text-foreground transition-colors"
            >
              <Sparkles className="size-2.5 text-terminal-green" />
              <span>+ webhook.prev</span>
            </button>
          </ControlHintTooltip>
          <ControlHintTooltip title={t('webhook.insertReturnSnippet', { defaultValue: '返回供后续步骤消费的对象' })} side="top">
            <button
              type="button"
              onClick={() => handleInsertTemplate('return { success: true, timestamp: Date.now() };\n')}
              className="flex items-center gap-1 text-ui-xs text-foreground-subtlest hover:text-foreground transition-colors"
            >
              <Sparkles className="size-2.5 text-terminal-yellow" />
              <span>+ return data</span>
            </button>
          </ControlHintTooltip>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleCopy}
            className="h-5 px-1.5 text-ui-xs text-foreground-subtle hover:text-foreground"
          >
            {copied ? <Check className="size-2.5 text-terminal-green mr-1" /> : <Copy className="size-2.5 mr-1" />}
            <span>{copied ? t('common.copied', { defaultValue: '已复制' }) : t('common.copy', { defaultValue: '复制' })}</span>
          </Button>
        </div>
      </div>

      {/* Monaco 容器 */}
      <div
        style={{ height: typeof height === 'number' ? `${height}px` : height }}
        onKeyDownCapture={(e) => handleEditorKeyDownCapture(e, editorRef.current)}
        className="relative w-full"
      >
        <div ref={containerRef} className="absolute inset-0 h-full w-full" />
      </div>
    </div>
  );
});
