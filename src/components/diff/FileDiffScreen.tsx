import {
  AlertCircle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Braces,
  Check,
  Columns2,
  Eye,
  FileDiff,
  FileText,
  FolderOpen,
  Pencil,
  Rows2,
  Server,
  Trash2,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import * as monaco from 'monaco-editor';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RemoteFilePickerModal, type RemoteFilePickedResult } from '@/components/common/RemoteFilePickerModal';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { Button } from '@/components/ui/button';
import { loadRemoteContent } from '@/editor/contentLoader';
import { useDropTarget } from '@/hooks/useDropTarget';
import { resolveLanguageIdWithContent } from '@/editor/languageMap';
import { ensureExtendedLanguages } from '@/editor/languages';
import { setupMonacoEnvironment } from '@/editor/monacoEnvironment';
import { initMonacoTheme } from '@/editor/monacoTheme';
import { monacoFontSize } from '@/lib/uiFont';
import { cn } from '@/lib/utils';
import { getDbKv, setDbKv } from '@/services/dbStorage';
import {
  looksLikeJson,
  prepareJsonDiff,
  prepareTextDiff,
  type DiffMode,
  type JsonDiffOptions,
  type TextDiffOptions,
} from '@/utils/fileDiffEngine';

interface LocalDiffFilePayload {
  path: string;
  name: string;
  content: string;
  size: number;
}

interface SideFileState {
  name: string;
  path: string;
  content: string;
  error: string | null;
}

interface FileDiffPrefs {
  mode: DiffMode;
  sideBySide: boolean;
  textOptions: TextDiffOptions;
  jsonOptions: JsonDiffOptions;
}

const PREFS_STORAGE_KEY = 'veloterm:file-diff:prefs';

const DEFAULT_PREFS: FileDiffPrefs = {
  mode: 'json',
  sideBySide: true,
  textOptions: {
    ignoreCase: false,
    ignoreTrimWhitespace: true,
  },
  jsonOptions: {
    looseTypeEquality: true,
    ignoreValueCase: false,
    ignoreKeyCase: false,
  },
};

function loadPrefs(): FileDiffPrefs {
  try {
    const raw = getDbKv(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<FileDiffPrefs>;
    return {
      mode: parsed.mode === 'text' || parsed.mode === 'json' ? parsed.mode : DEFAULT_PREFS.mode,
      sideBySide: typeof parsed.sideBySide === 'boolean' ? parsed.sideBySide : DEFAULT_PREFS.sideBySide,
      textOptions: {
        ignoreCase:
          typeof parsed.textOptions?.ignoreCase === 'boolean'
            ? parsed.textOptions.ignoreCase
            : DEFAULT_PREFS.textOptions.ignoreCase,
        ignoreTrimWhitespace:
          typeof parsed.textOptions?.ignoreTrimWhitespace === 'boolean'
            ? parsed.textOptions.ignoreTrimWhitespace
            : DEFAULT_PREFS.textOptions.ignoreTrimWhitespace,
      },
      jsonOptions: {
        looseTypeEquality:
          typeof parsed.jsonOptions?.looseTypeEquality === 'boolean'
            ? parsed.jsonOptions.looseTypeEquality
            : DEFAULT_PREFS.jsonOptions.looseTypeEquality,
        ignoreValueCase:
          typeof parsed.jsonOptions?.ignoreValueCase === 'boolean'
            ? parsed.jsonOptions.ignoreValueCase
            : DEFAULT_PREFS.jsonOptions.ignoreValueCase,
        ignoreKeyCase:
          typeof parsed.jsonOptions?.ignoreKeyCase === 'boolean'
            ? parsed.jsonOptions.ignoreKeyCase
            : DEFAULT_PREFS.jsonOptions.ignoreKeyCase,
      },
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

// 切出页面再返回时保留当前正在比对的文本内容与视图阶段
let cachedViewStage: 'edit' | 'diff' = 'edit';
let cachedLeftSide: SideFileState = { name: '', path: '', content: '', error: null };
let cachedRightSide: SideFileState = { name: '', path: '', content: '', error: null };

interface ToggleChipProps {
  checked: boolean;
  label: string;
  title?: string;
  onToggle: () => void;
}

function ToggleChip({ checked, label, title, onToggle }: ToggleChipProps) {
  const button = (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={onToggle}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-ui-xs font-medium transition-colors select-none',
        checked
          ? 'border-border-hover bg-selected text-foreground'
          : 'border-border/70 bg-surface/60 text-foreground-subtle hover:bg-hover hover:text-foreground',
      )}
    >
      <span
        className={cn(
          'flex size-3.5 items-center justify-center rounded-[3px] border transition-colors',
          checked
            ? 'border-border-hover bg-selected text-foreground'
            : 'border-foreground-subtlest/50 bg-transparent',
        )}
      >
        {checked ? <Check className="size-2.5 stroke-[3]" /> : null}
      </span>
      <span>{label}</span>
    </button>
  );
  if (!title) return button;
  return (
    <ControlHintTooltip title={title} side="bottom" delayMs={250}>
      {button}
    </ControlHintTooltip>
  );
}

interface SourcePaneProps {
  side: 'left' | 'right';
  badge: string;
  badgeTone: 'original' | 'modified';
  state: SideFileState;
  mode: DiffMode;
  jsonError: string | null;
  onChangeContent: (next: string) => void;
  onPickFile: () => void;
  onPickRemoteFile: () => void;
  onDropFile: (path: string) => void;
  onClear: () => void;
}

const SourceEditorPane = memo(function SourceEditorPane({
  badge,
  badgeTone,
  state,
  mode,
  jsonError,
  onChangeContent,
  onPickFile,
  onPickRemoteFile,
  onDropFile,
  onClear,
}: SourcePaneProps) {
  const { t } = useTranslation();
  const dropZoneRef = useRef<HTMLDivElement | null>(null);
  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const onChangeRef = useRef(onChangeContent);
  onChangeRef.current = onChangeContent;
  const suppressChangeRef = useRef(false);
  const [isDragHovered, setIsDragHovered] = useState(false);

  useDropTarget({
    ref: dropZoneRef,
    accepts: ['files'],
    onDrop: (event) => {
      setIsDragHovered(false);
      if (event.kind === 'files' && event.paths.length > 0) {
        onDropFile(event.paths[0]);
      }
    },
    onHoverChange: (hovered) => setIsDragHovered(hovered),
  });

  useEffect(() => {
    const container = editorContainerRef.current;
    if (!container) return;

    initMonacoTheme();
    setupMonacoEnvironment();
    ensureExtendedLanguages(monaco);

    const lang =
      mode === 'json'
        ? 'json'
        : state.name
          ? resolveLanguageIdWithContent(state.name, state.content, state.path || undefined)
          : 'plaintext';

    const editor = monaco.editor.create(container, {
      value: state.content,
      language: lang,
      automaticLayout: true,
      fontFamily: 'var(--font-mono)',
      fontSize: monacoFontSize(1),
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'off',
      renderWhitespace: 'selection',
      smoothScrolling: true,
      tabSize: 2,
      scrollbar: {
        vertical: 'auto',
        horizontal: 'auto',
        verticalScrollbarSize: 8,
        horizontalScrollbarSize: 8,
        useShadows: false,
      },
    });
    editorRef.current = editor;

    const sub = editor.onDidChangeModelContent(() => {
      if (suppressChangeRef.current) return;
      onChangeRef.current(editor.getValue());
    });

    return () => {
      sub.dispose();
      editorRef.current = null;
      editor.dispose();
    };
    // 仅在挂载时初始化一次，内容与语言通过独立 effect 同步
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 外部内容变更（导入文件 / 清空 / 交换左右）同步进 Monaco
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (editor.getValue() !== state.content) {
      suppressChangeRef.current = true;
      editor.setValue(state.content);
      suppressChangeRef.current = false;
    }
  }, [state.content]);

  // 切换模式或文件名变更时同步语言高亮
  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!model) return;
    const lang =
      mode === 'json'
        ? 'json'
        : state.name
          ? resolveLanguageIdWithContent(state.name, state.content, state.path || undefined)
          : 'plaintext';
    if (model.getLanguageId() !== lang) {
      monaco.editor.setModelLanguage(model, lang);
    }
  }, [mode, state.name, state.path, state.content]);

  return (
    <div
      ref={dropZoneRef}
      className={cn(
        'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border bg-surface/40 transition-colors',
        isDragHovered ? 'border-accent ring-2 ring-accent/30' : 'border-border/70',
      )}
    >
      {/* 头部文件栏 */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-surface/70 px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={cn(
              'shrink-0 rounded px-1.5 py-0.5 text-ui-xs font-semibold',
              badgeTone === 'original'
                ? 'bg-terminal-red/12 text-terminal-red'
                : 'bg-terminal-green/12 text-terminal-green',
            )}
          >
            {badge}
          </span>
          <span className="truncate font-mono text-ui-xs text-foreground-subtle">
            {state.name || t('fileDiff.pasteOrDropHint')}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onPickFile}
            className="h-7 gap-1 px-2 text-ui-xs"
          >
            <FolderOpen className="size-3.5" />
            <span>{t('fileDiff.openFile')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onPickRemoteFile}
            className="h-7 gap-1 px-2 text-ui-xs"
          >
            <Server className="size-3.5" />
            <span>{t('fileDiff.openRemoteFile')}</span>
          </Button>
          {state.content || state.name ? (
            <ControlHintTooltip title={t('fileDiff.clearSide')} side="bottom">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('fileDiff.clearSide')}
                onClick={onClear}
                className="size-7 text-foreground-subtle hover:text-foreground"
              >
                <Trash2 className="size-3.5" />
              </Button>
            </ControlHintTooltip>
          ) : null}
        </div>
      </div>

      {/* 读取错误或 JSON 解析错误条 */}
      {state.error || jsonError ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-warning/30 bg-warning/10 px-3 py-1.5 text-ui-xs text-warning">
          <AlertCircle className="size-3.5 shrink-0" />
          <span className="truncate">
            {state.error ?? jsonError}
          </span>
        </div>
      ) : null}

      {/* Monaco 原文编辑区 */}
      <div ref={editorContainerRef} className="min-h-0 flex-1" />

      {isDragHovered ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-accent/10 backdrop-blur-[1px]">
          <div className="rounded-lg border border-accent/50 bg-popover/95 px-4 py-2 text-ui-sm font-medium text-foreground shadow-lg">
            {t('fileDiff.dropToLoad')}
          </div>
        </div>
      ) : null}
    </div>
  );
});

export const FileDiffScreen = memo(function FileDiffScreen() {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<FileDiffPrefs>(() => loadPrefs());
  const [viewStage, setViewStage] = useState<'edit' | 'diff'>(() => cachedViewStage);
  const [leftSide, setLeftSide] = useState<SideFileState>(() => cachedLeftSide);
  const [rightSide, setRightSide] = useState<SideFileState>(() => cachedRightSide);
  const [remotePickSide, setRemotePickSide] = useState<'left' | 'right' | null>(null);

  useEffect(() => {
    cachedViewStage = viewStage;
  }, [viewStage]);

  useEffect(() => {
    cachedLeftSide = leftSide;
  }, [leftSide]);

  useEffect(() => {
    cachedRightSide = rightSide;
  }, [rightSide]);

  const updatePrefs = useCallback((updater: (prev: FileDiffPrefs) => FileDiffPrefs) => {
    setPrefs((prev) => {
      const next = updater(prev);
      setDbKv(PREFS_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  // 读取本地文本文件
  const loadLocalFileToSide = useCallback(async (side: 'left' | 'right', filePath: string) => {
    const setter = side === 'left' ? setLeftSide : setRightSide;
    try {
      const payload = await invoke<LocalDiffFilePayload>('diff_read_local_file', {
        path: filePath,
      });
      setter({
        name: payload.name,
        path: payload.path,
        content: payload.content,
        error: null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setter((prev) => ({ ...prev, error: msg }));
    }
  }, []);

  const handlePickFile = useCallback(
    async (side: 'left' | 'right') => {
      try {
        const picked = await invoke<string | null>('diff_pick_local_file');
        if (picked) {
          await loadLocalFileToSide(side, picked);
        }
      } catch (err) {
        const setter = side === 'left' ? setLeftSide : setRightSide;
        setter((prev) => ({ ...prev, error: err instanceof Error ? err.message : String(err) }));
      }
    },
    [loadLocalFileToSide],
  );

  const handleSwapSides = useCallback(() => {
    setLeftSide(rightSide);
    setRightSide(leftSide);
  }, [leftSide, rightSide]);

  const handleRemoteFileSelected = useCallback(
    async (picked: RemoteFilePickedResult) => {
      const targetSide = remotePickSide;
      if (!targetSide) return;
      const setter = targetSide === 'left' ? setLeftSide : setRightSide;
      try {
        const res = await loadRemoteContent(picked.hostId, picked.remotePath);
        if (!res) {
          setter((prev) => ({
            ...prev,
            error: t('fileDiff.remoteReadUnavailable', { name: picked.fileName }),
          }));
          return;
        }
        setter({
          name: `[${picked.hostName}] ${picked.fileName}`,
          path: picked.remotePath,
          content: res.content,
          error: null,
        });
      } catch (err) {
        setter((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    },
    [remotePickSide, t],
  );

  // 实时计算文本 / JSON 比对结果（编辑阶段用于报错提示，比对阶段直接喂给 DiffEditor）
  const jsonPrepared = useMemo(() => {
    if (prefs.mode !== 'json') return null;
    return prepareJsonDiff(leftSide.content, rightSide.content, prefs.jsonOptions);
  }, [prefs.mode, prefs.jsonOptions, leftSide.content, rightSide.content]);

  const textPrepared = useMemo(() => {
    if (prefs.mode !== 'text') return null;
    return prepareTextDiff(leftSide.content, rightSide.content, prefs.textOptions);
  }, [prefs.mode, prefs.textOptions, leftSide.content, rightSide.content]);

  const canSuggestJson = useMemo(() => {
    if (prefs.mode === 'json') return false;
    const leftIsJson =
      leftSide.name.toLowerCase().endsWith('.json') || looksLikeJson(leftSide.content);
    const rightIsJson =
      rightSide.name.toLowerCase().endsWith('.json') || looksLikeJson(rightSide.content);
    return leftIsJson && rightIsJson && (leftSide.content.trim() !== '' || rightSide.content.trim() !== '');
  }, [prefs.mode, leftSide.name, leftSide.content, rightSide.name, rightSide.content]);

  // DiffEditor 实例化与同步
  const diffContainerRef = useRef<HTMLDivElement | null>(null);
  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const diffModelsRef = useRef<{
    original: monaco.editor.ITextModel;
    modified: monaco.editor.ITextModel;
  } | null>(null);
  const [diffStats, setDiffStats] = useState<{
    added: number;
    removed: number;
    identical: boolean;
  } | null>(null);

  useEffect(() => {
    if (viewStage !== 'diff') return;
    if (prefs.mode === 'json' && jsonPrepared && !jsonPrepared.ok) return;

    const container = diffContainerRef.current;
    if (!container) return;

    initMonacoTheme();
    setupMonacoEnvironment();
    ensureExtendedLanguages(monaco);

    const diffEditor = monaco.editor.createDiffEditor(container, {
      readOnly: true,
      originalEditable: false,
      renderSideBySide: prefs.sideBySide,
      ignoreTrimWhitespace: prefs.mode === 'text' ? prefs.textOptions.ignoreTrimWhitespace : false,
      automaticLayout: true,
      fontFamily: 'var(--font-mono)',
      fontSize: monacoFontSize(1),
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'off',
      renderWhitespace: 'selection',
      smoothScrolling: true,
      scrollbar: {
        vertical: 'auto',
        horizontal: 'auto',
        verticalScrollbarSize: 8,
        horizontalScrollbarSize: 8,
        useShadows: false,
      },
    });
    diffEditorRef.current = diffEditor;

    const leftText =
      prefs.mode === 'json'
        ? jsonPrepared && jsonPrepared.ok
          ? jsonPrepared.leftDisplay
          : ''
        : (textPrepared?.leftDisplay ?? leftSide.content);
    const rightText =
      prefs.mode === 'json'
        ? jsonPrepared && jsonPrepared.ok
          ? jsonPrepared.rightDisplay
          : ''
        : (textPrepared?.rightDisplay ?? rightSide.content);

    const leftLang =
      prefs.mode === 'json'
        ? 'json'
        : leftSide.name
          ? resolveLanguageIdWithContent(leftSide.name, leftText, leftSide.path || undefined)
          : 'plaintext';
    const rightLang =
      prefs.mode === 'json'
        ? 'json'
        : rightSide.name
          ? resolveLanguageIdWithContent(rightSide.name, rightText, rightSide.path || undefined)
          : 'plaintext';

    const originalModel = monaco.editor.createModel(leftText, leftLang);
    const modifiedModel = monaco.editor.createModel(rightText, rightLang);
    diffModelsRef.current = { original: originalModel, modified: modifiedModel };

    diffEditor.setModel({ original: originalModel, modified: modifiedModel });

    const listener = diffEditor.onDidUpdateDiff(() => {
      const changes = diffEditor.getLineChanges();
      if (!changes || changes.length === 0) {
        setDiffStats({ added: 0, removed: 0, identical: true });
        return;
      }
      let added = 0;
      let removed = 0;
      for (const change of changes) {
        // 空区间（如纯删除行的 modified 侧）Monaco 以 endLineNumber=0 表示，须排除
        if (
          change.modifiedEndLineNumber !== 0 &&
          change.modifiedEndLineNumber >= change.modifiedStartLineNumber
        ) {
          added += change.modifiedEndLineNumber - change.modifiedStartLineNumber + 1;
        }
        if (
          change.originalEndLineNumber !== 0 &&
          change.originalEndLineNumber >= change.originalStartLineNumber
        ) {
          removed += change.originalEndLineNumber - change.originalStartLineNumber + 1;
        }
      }
      setDiffStats({ added, removed, identical: false });
    });

    return () => {
      listener.dispose();
      diffEditorRef.current = null;
      diffEditor.dispose();
      originalModel.dispose();
      modifiedModel.dispose();
      diffModelsRef.current = null;
      setDiffStats(null);
    };
  }, [
    viewStage,
    prefs.mode,
    prefs.sideBySide,
    prefs.textOptions.ignoreTrimWhitespace,
    jsonPrepared,
    textPrepared,
    leftSide.content,
    leftSide.name,
    leftSide.path,
    rightSide.content,
    rightSide.name,
    rightSide.path,
  ]);

  const handleGoToDiff = useCallback((dir: 'previous' | 'next') => {
    diffEditorRef.current?.goToDiff(dir);
  }, []);

  // 统计语义忽略提示文案
  const semanticIgnoredSummary = useMemo(() => {
    if (viewStage !== 'diff') return null;
    if (prefs.mode === 'json' && jsonPrepared?.ok) {
      const parts: string[] = [];
      if (jsonPrepared.stats.ignoredTypeCount > 0) {
        parts.push(t('fileDiff.ignoredTypeCount', { count: jsonPrepared.stats.ignoredTypeCount }));
      }
      if (jsonPrepared.stats.ignoredValueCaseCount > 0) {
        parts.push(
          t('fileDiff.ignoredValueCaseCount', { count: jsonPrepared.stats.ignoredValueCaseCount }),
        );
      }
      if (jsonPrepared.stats.ignoredKeyCaseCount > 0) {
        parts.push(
          t('fileDiff.ignoredKeyCaseCount', { count: jsonPrepared.stats.ignoredKeyCaseCount }),
        );
      }
      if (parts.length === 0) return null;
      return parts.join(' · ');
    }
    if (prefs.mode === 'text' && textPrepared && textPrepared.ignoredCaseCount > 0) {
      return t('fileDiff.ignoredTextCaseCount', { count: textPrepared.ignoredCaseCount });
    }
    return null;
  }, [viewStage, prefs.mode, jsonPrepared, textPrepared, t]);

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      {/* 顶部控制栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border/70 bg-surface/50 px-3 py-2">
        {/* 左侧：视图阶段切换 + 模式切换 */}
        <div className="flex flex-wrap items-center gap-2">
          {/* 编辑原文 / 比对视图 */}
          <div className="inline-flex rounded-lg border border-border/70 bg-background/60 p-0.5">
            <button
              type="button"
              onClick={() => setViewStage('edit')}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-ui-xs font-medium transition-colors',
                viewStage === 'edit'
                  ? 'bg-selected text-foreground shadow-xs'
                  : 'text-foreground-subtle hover:text-foreground',
              )}
            >
              <Pencil className="size-3.5" />
              <span>{t('fileDiff.stageEdit')}</span>
            </button>
            <button
              type="button"
              onClick={() => setViewStage('diff')}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-ui-xs font-medium transition-colors',
                viewStage === 'diff'
                  ? 'bg-selected text-foreground shadow-xs'
                  : 'text-foreground-subtle hover:text-foreground',
              )}
            >
              <Eye className="size-3.5" />
              <span>{t('fileDiff.stageDiff')}</span>
            </button>
          </div>

          <div className="h-4 w-px bg-border/60" />

          {/* 比对模式：文本 / JSON */}
          <div className="inline-flex rounded-lg border border-border/70 bg-background/60 p-0.5">
            <button
              type="button"
              onClick={() => updatePrefs((p) => ({ ...p, mode: 'text' }))}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-ui-xs font-medium transition-colors',
                prefs.mode === 'text'
                  ? 'bg-hover text-foreground shadow-xs'
                  : 'text-foreground-subtle hover:text-foreground',
              )}
            >
              <FileText className="size-3.5" />
              <span>{t('fileDiff.modeText')}</span>
            </button>
            <button
              type="button"
              onClick={() => updatePrefs((p) => ({ ...p, mode: 'json' }))}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-ui-xs font-medium transition-colors',
                prefs.mode === 'json'
                  ? 'bg-hover text-foreground shadow-xs'
                  : 'text-foreground-subtle hover:text-foreground',
              )}
            >
              <Braces className="size-3.5" />
              <span>{t('fileDiff.modeJson')}</span>
            </button>
          </div>

          {canSuggestJson ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => updatePrefs((p) => ({ ...p, mode: 'json' }))}
              className="h-7 gap-1 border-terminal-blue/40 text-ui-xs text-terminal-blue hover:bg-terminal-blue/10"
            >
              <Braces className="size-3" />
              <span>{t('fileDiff.switchToJsonHint')}</span>
            </Button>
          ) : null}
        </div>

        {/* 中部：当前模式的配置开关 */}
        <div className="flex flex-wrap items-center gap-1.5">
          {prefs.mode === 'json' ? (
            <>
              <ToggleChip
                checked={prefs.jsonOptions.looseTypeEquality}
                label={t('fileDiff.optLooseType')}
                title={t('fileDiff.optLooseTypeTip')}
                onToggle={() =>
                  updatePrefs((p) => ({
                    ...p,
                    jsonOptions: {
                      ...p.jsonOptions,
                      looseTypeEquality: !p.jsonOptions.looseTypeEquality,
                    },
                  }))
                }
              />
              <ToggleChip
                checked={prefs.jsonOptions.ignoreValueCase}
                label={t('fileDiff.optIgnoreValueCase')}
                title={t('fileDiff.optIgnoreValueCaseTip')}
                onToggle={() =>
                  updatePrefs((p) => ({
                    ...p,
                    jsonOptions: {
                      ...p.jsonOptions,
                      ignoreValueCase: !p.jsonOptions.ignoreValueCase,
                    },
                  }))
                }
              />
              <ToggleChip
                checked={prefs.jsonOptions.ignoreKeyCase}
                label={t('fileDiff.optIgnoreKeyCase')}
                title={t('fileDiff.optIgnoreKeyCaseTip')}
                onToggle={() =>
                  updatePrefs((p) => ({
                    ...p,
                    jsonOptions: {
                      ...p.jsonOptions,
                      ignoreKeyCase: !p.jsonOptions.ignoreKeyCase,
                    },
                  }))
                }
              />
            </>
          ) : (
            <>
              <ToggleChip
                checked={prefs.textOptions.ignoreCase}
                label={t('fileDiff.optIgnoreTextCase')}
                onToggle={() =>
                  updatePrefs((p) => ({
                    ...p,
                    textOptions: {
                      ...p.textOptions,
                      ignoreCase: !p.textOptions.ignoreCase,
                    },
                  }))
                }
              />
              <ToggleChip
                checked={prefs.textOptions.ignoreTrimWhitespace}
                label={t('fileDiff.optIgnoreWhitespace')}
                onToggle={() =>
                  updatePrefs((p) => ({
                    ...p,
                    textOptions: {
                      ...p.textOptions,
                      ignoreTrimWhitespace: !p.textOptions.ignoreTrimWhitespace,
                    },
                  }))
                }
              />
            </>
          )}
        </div>

        {/* 右侧：交换、差异导航与视图布局 */}
        <div className="flex items-center gap-1.5">
          <ControlHintTooltip title={t('files.swapSides')} side="bottom">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleSwapSides}
              className="h-7 gap-1 px-2.5 text-ui-xs"
            >
              <ArrowLeftRight className="size-3.5" />
              <span>{t('fileDiff.swap')}</span>
            </Button>
          </ControlHintTooltip>

          {viewStage === 'diff' ? (
            <>
              <ControlHintTooltip title={t('fileDiff.prevDiff')} side="bottom">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  onClick={() => handleGoToDiff('previous')}
                  aria-label={t('fileDiff.prevDiff')}
                  className="size-7"
                >
                  <ArrowUp className="size-3.5" />
                </Button>
              </ControlHintTooltip>
              <ControlHintTooltip title={t('fileDiff.nextDiff')} side="bottom">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  onClick={() => handleGoToDiff('next')}
                  aria-label={t('fileDiff.nextDiff')}
                  className="size-7"
                >
                  <ArrowDown className="size-3.5" />
                </Button>
              </ControlHintTooltip>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => updatePrefs((p) => ({ ...p, sideBySide: !p.sideBySide }))}
                className="h-7 gap-1.5 px-2.5 text-ui-xs"
              >
                {prefs.sideBySide ? (
                  <Rows2 className="size-3.5" />
                ) : (
                  <Columns2 className="size-3.5" />
                )}
                <span>
                  {prefs.sideBySide ? t('files.diffInline') : t('files.diffSideBySide')}
                </span>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* 主工作区 */}
      {viewStage === 'edit' ? (
        <div className="flex min-h-0 flex-1 gap-3">
          <SourceEditorPane
            side="left"
            badge={t('fileDiff.leftLabel')}
            badgeTone="original"
            state={leftSide}
            mode={prefs.mode}
            jsonError={jsonPrepared && !jsonPrepared.ok ? jsonPrepared.leftError : null}
            onChangeContent={(content) =>
              setLeftSide((prev) => ({ ...prev, content, error: null }))
            }
            onPickFile={() => void handlePickFile('left')}
            onPickRemoteFile={() => setRemotePickSide('left')}
            onDropFile={(path) => void loadLocalFileToSide('left', path)}
            onClear={() => setLeftSide({ name: '', path: '', content: '', error: null })}
          />
          <SourceEditorPane
            side="right"
            badge={t('fileDiff.rightLabel')}
            badgeTone="modified"
            state={rightSide}
            mode={prefs.mode}
            jsonError={jsonPrepared && !jsonPrepared.ok ? jsonPrepared.rightError : null}
            onChangeContent={(content) =>
              setRightSide((prev) => ({ ...prev, content, error: null }))
            }
            onPickFile={() => void handlePickFile('right')}
            onPickRemoteFile={() => setRemotePickSide('right')}
            onDropFile={(path) => void loadLocalFileToSide('right', path)}
            onClear={() => setRightSide({ name: '', path: '', content: '', error: null })}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70 bg-surface/40">
          {/* 比对视图顶部状态条 */}
          <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border/60 bg-surface/70 px-3">
            <div className="flex min-w-0 items-center gap-2 text-ui-xs">
              <FileDiff className="size-4 shrink-0 text-terminal-blue" />
              <span className="truncate font-mono text-foreground">
                {leftSide.name || t('fileDiff.leftLabel')}
              </span>
              <span className="text-foreground-subtlest">vs</span>
              <span className="truncate font-mono text-foreground">
                {rightSide.name || t('fileDiff.rightLabel')}
              </span>

              {diffStats ? (
                diffStats.identical ? (
                  <span className="shrink-0 rounded-full bg-terminal-green/12 px-2 py-0.5 text-ui-2xs font-medium text-terminal-green">
                    {t('files.diffNoChanges')}
                  </span>
                ) : (
                  <div className="flex shrink-0 items-center gap-1.5 font-mono text-ui-xs">
                    <span className="font-semibold text-terminal-green">+{diffStats.added}</span>
                    <span className="font-semibold text-terminal-red">-{diffStats.removed}</span>
                  </div>
                )
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-2 text-ui-xs text-foreground-subtle">
              {semanticIgnoredSummary ? (
                <span className="rounded-md bg-terminal-blue/10 px-2 py-0.5 text-ui-2xs text-terminal-blue">
                  {semanticIgnoredSummary}
                </span>
              ) : null}
              {prefs.mode === 'json' ? (
                <span className="text-ui-2xs text-foreground-subtlest">
                  {t('fileDiff.jsonKeysSortedHint')}
                </span>
              ) : null}
            </div>
          </div>

          {/* 若 JSON 解析失败则提示并引导回编辑原文 */}
          {prefs.mode === 'json' && jsonPrepared && !jsonPrepared.ok ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <AlertCircle className="size-8 text-warning" />
              <div className="space-y-1 text-ui-sm">
                <p className="font-medium text-foreground">{t('fileDiff.jsonInvalidTitle')}</p>
                {jsonPrepared.leftError ? (
                  <p className="font-mono text-ui-xs text-warning">
                    {t('fileDiff.leftLabel')}: {jsonPrepared.leftError}
                  </p>
                ) : null}
                {jsonPrepared.rightError ? (
                  <p className="font-mono text-ui-xs text-warning">
                    {t('fileDiff.rightLabel')}: {jsonPrepared.rightError}
                  </p>
                ) : null}
              </div>
              <Button type="button" size="sm" variant="outline" onClick={() => setViewStage('edit')}>
                <Pencil className="mr-1.5 size-3.5" />
                <span>{t('fileDiff.backToEdit')}</span>
              </Button>
            </div>
          ) : (
            <div ref={diffContainerRef} className="min-h-0 flex-1" />
          )}
        </div>
      )}

      <RemoteFilePickerModal
        open={remotePickSide !== null}
        title={t('fileDiff.pickRemoteTitle')}
        onClose={() => setRemotePickSide(null)}
        onSelect={(picked) => void handleRemoteFileSelected(picked)}
      />
    </div>
  );
});
