/**
 * 编辑器面板 Monaco 模型 / viewState 的模块级缓存。
 *
 * 独立成仅 type-only 引用 monaco 的小模块：EditorProvider（应用启动即加载）
 * 与 ArchiveEditorScreen 关闭文件/标签时可同步清理缓存，而不会把
 * monaco-editor 运行时代码拉进主包（MonacoDocumentCard 仍是懒加载 chunk）。
 */

import type * as MonacoNs from 'monaco-editor';

const modelCache = new Map<number, MonacoNs.editor.ITextModel>();
const viewStateCache = new Map<number, MonacoNs.editor.ICodeEditorViewState>();

export function getCachedEditorModel(
  fileId: number,
): MonacoNs.editor.ITextModel | undefined {
  return modelCache.get(fileId);
}

export function cacheEditorModel(
  fileId: number,
  model: MonacoNs.editor.ITextModel,
): void {
  modelCache.set(fileId, model);
}

export function getCachedEditorViewState(
  fileId: number,
): MonacoNs.editor.ICodeEditorViewState | undefined {
  return viewStateCache.get(fileId);
}

export function setCachedEditorViewState(
  fileId: number,
  state: MonacoNs.editor.ICodeEditorViewState,
): void {
  viewStateCache.set(fileId, state);
}

/** 模型仍挂在编辑器上（关闭当前文件时 React 尚未切换模型）时延后销毁，避免展示中销毁 */
function disposeDetachedOrDeferred(model: MonacoNs.editor.ITextModel): void {
  const dispose = () => {
    if (!model.isDisposed()) {
      model.dispose();
    }
  };
  if (model.isAttachedToEditor()) {
    setTimeout(dispose, 0);
  } else {
    dispose();
  }
}

/**
 * 释放单个文件的模型与 viewState（关闭文件 / 归档虚拟标签时调用）。
 * 模型已不在编辑器中立即销毁；仍在编辑器上（关闭当前文件时 React 尚未
 * 切换模型）则延后到下一轮事件循环销毁，避免销毁正在展示的模型。
 */
export function disposeEditorModel(fileId: number): void {
  viewStateCache.delete(fileId);
  const model = modelCache.get(fileId);
  modelCache.delete(fileId);
  if (model) {
    disposeDetachedOrDeferred(model);
  }
}

/** 释放全部缓存模型与 viewState（编辑器 Provider 卸载时调用） */
export function disposeAllEditorModels(): void {
  const models = Array.from(modelCache.values());
  modelCache.clear();
  viewStateCache.clear();
  for (const model of models) {
    disposeDetachedOrDeferred(model);
  }
}
