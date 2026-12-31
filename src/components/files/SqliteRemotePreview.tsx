import { AlertCircle, DownloadCloud, RefreshCw } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { downloadRemoteFile, type TransferHandle, type TransferProgress } from '@/services/sftpService';
import { SqlitePreview } from '@/components/files/SqlitePreview';
import { cn } from '@/lib/utils';

export interface SqliteRemotePreviewProps {
  sessionId: string;
  remotePath: string;
  fileName: string;
  className?: string;
}

export const SqliteRemotePreview = memo(function SqliteRemotePreview({
  sessionId,
  remotePath,
  fileName,
  className,
}: SqliteRemotePreviewProps) {
  const { t } = useTranslation();

  const [downloading, setDownloading] = useState(true);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<TransferProgress | null>(null);
  const [localPath, setLocalPath] = useState<string | null>(null);

  const localPathRef = useRef<string | null>(null);
  const handleRef = useRef<TransferHandle | null>(null);
  /** 下载运行序号：props 变化/重试/卸载时递增，丢弃过期异步回调 */
  const runSeqRef = useRef(0);

  const startDownload = useCallback(async () => {
    const runSeq = ++runSeqRef.current;
    // 重试时清理上一次失败遗留的临时文件
    const prevTemp = localPathRef.current;
    if (prevTemp) {
      localPathRef.current = null;
      invoke('release_pdf_temp_files', { paths: [prevTemp] }).catch(() => undefined);
    }
    setDownloading(true);
    setDownloadError(null);
    setDownloadProgress(null);
    setLocalPath(null);

    // 本地临时路径：文件名带远程路径短哈希，避免同名不同目录互相覆盖
    const hash = Array.from(remotePath).reduce(
      (acc, ch) => ((acc * 31 + ch.charCodeAt(0)) >>> 0),
      0,
    );
    const baseName = fileName || remotePath.split('/').pop() || 'database.db';

    let temp: string;
    let handle: TransferHandle | null = null;
    try {
      temp = await invoke<string>('pdf_temp_path', {
        fileName: `${hash.toString(16)}_${baseName}`,
        kind: 'sqlite',
      });
      if (runSeq !== runSeqRef.current) {
        void invoke('release_pdf_temp_files', { paths: [temp] }).catch(() => undefined);
        return;
      }
      localPathRef.current = temp;

      try {
        handle = await downloadRemoteFile(
          sessionId,
          remotePath,
          temp,
          (p) => {
            if (runSeq !== runSeqRef.current) return;
            setDownloadProgress(p);
          },
        );
        handleRef.current = handle;
        if (runSeq !== runSeqRef.current) {
          handle.cancel();
          if (handleRef.current === handle) handleRef.current = null;
          return;
        }
        await handle.done;
        if (runSeq !== runSeqRef.current) return;
        setLocalPath(temp);
      } catch (err) {
        if (runSeq !== runSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('canceled') || msg.includes('cancelled')) {
          return;
        }
        setDownloadError(msg);
      } finally {
        if (handleRef.current === handle) {
          handleRef.current = null;
        }
        if (runSeq === runSeqRef.current) {
          setDownloading(false);
        }
      }
    } catch (err) {
      if (runSeq !== runSeqRef.current) return;
      setDownloadError(err instanceof Error ? err.message : String(err));
      setDownloading(false);
    }
  }, [sessionId, remotePath, fileName]);

  useEffect(() => {
    void startDownload();
    return () => {
      runSeqRef.current += 1;
      handleRef.current?.cancel();
      handleRef.current = null;
      const path = localPathRef.current;
      localPathRef.current = null;
      if (path) {
        invoke('release_pdf_temp_files', { paths: [path] }).catch((e) =>
          console.warn('Failed to release sqlite temp file', e),
        );
      }
    };
  }, [startDownload]);

  if (downloading) {
    const percent = downloadProgress?.percent ?? 0;

    return (
      <div className={cn('flex h-full w-full flex-col items-center justify-center gap-3 bg-popover p-6 text-center select-none', className)}>
        <div className="flex size-12 items-center justify-center rounded-2xl bg-surface/70 text-terminal-cyan shadow-sm">
          <DownloadCloud className="size-6 animate-pulse" />
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-ui-sm font-medium text-foreground">
            {t('files.sqliteDownloading', '正在下载 SQLite 数据库文件... {{progress}}', {
              progress: downloadProgress ? `${percent.toFixed(0)}%` : '',
            })}
          </span>
          <span className="font-mono text-ui-xs text-foreground-subtle">
            {downloadProgress
              ? `${downloadProgress.transferred} / ${downloadProgress.total}`
              : t('files.preparing', '准备中...')}
          </span>
        </div>

        {downloadProgress ? (
          <div className="h-1.5 w-64 overflow-hidden rounded-full bg-surface">
            <div
              className="h-full rounded-full bg-primary transition-all duration-150"
              style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
            />
          </div>
        ) : (
          <Spinner className="size-4 text-foreground-subtle" />
        )}
      </div>
    );
  }

  if (downloadError) {
    return (
      <div className={cn('flex h-full w-full flex-col items-center justify-center gap-2.5 bg-popover p-6 text-center select-none', className)}>
        <AlertCircle className="size-6 text-warning" />
        <span className="text-ui-sm font-semibold text-foreground">{t('files.sqliteDownloadFailed', '下载 SQLite 数据库失败')}</span>
        <p className="max-w-md font-mono text-ui-xs text-foreground-subtle break-all">{downloadError}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void startDownload()}>
          <RefreshCw className="size-3 mr-1" />
          <span>{t('pdf.retry', '重试')}</span>
        </Button>
      </div>
    );
  }

  if (localPath) {
    return <SqlitePreview filePath={localPath} className={className} />;
  }

  return null;
});
