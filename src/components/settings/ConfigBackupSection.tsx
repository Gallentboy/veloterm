import { AlertCircle, Check, Download, Lock, Upload } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { memo, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingsSection, SettingRow } from '@/components/settings';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

interface BackupSummary {
  createdAt: number;
  totalRecords: number;
  tableCounts: Record<string, number>;
}

export const ConfigBackupSection = memo(function ConfigBackupSection() {
  const { t } = useTranslation();
  const [modalMode, setModalMode] = useState<'export' | 'import' | null>(null);
  const [filePath, setFilePath] = useState<string>('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewSummary, setPreviewSummary] = useState<BackupSummary | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const openExport = useCallback(async () => {
    setError(null);
    setStatusMessage(null);
    try {
      const dest = await invoke<string | null>('backup_pick_export_path');
      if (!dest) return;
      setFilePath(dest);
      setPassword('');
      setConfirmPassword('');
      setPreviewSummary(null);
      setModalMode('export');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const openImport = useCallback(async () => {
    setError(null);
    setStatusMessage(null);
    try {
      const src = await invoke<string | null>('backup_pick_import_path');
      if (!src) return;
      setFilePath(src);
      setPassword('');
      setConfirmPassword('');
      setPreviewSummary(null);
      setReplaceExisting(false);
      setModalMode('import');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleExportSubmit = useCallback(async () => {
    if (!password) {
      setError(t('backup.passwordRequired'));
      return;
    }
    if (password !== confirmPassword) {
      setError(t('backup.passwordMismatch'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const summary = await invoke<BackupSummary>('backup_export_encrypted', {
        destPath: filePath,
        password,
      });
      setModalMode(null);
      setStatusMessage(
        t('backup.exportSuccess', { count: summary.totalRecords, path: filePath }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [filePath, password, confirmPassword, t]);

  const handleInspect = useCallback(async () => {
    if (!password) {
      setError(t('backup.passwordRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const summary = await invoke<BackupSummary>('backup_inspect_encrypted', {
        srcPath: filePath,
        password,
      });
      setPreviewSummary(summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPreviewSummary(null);
    } finally {
      setBusy(false);
    }
  }, [filePath, password, t]);

  const handleImportSubmit = useCallback(async () => {
    if (!password) {
      setError(t('backup.passwordRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const summary = await invoke<BackupSummary>('backup_import_encrypted', {
        srcPath: filePath,
        password,
        replaceExisting,
      });
      setModalMode(null);
      setStatusMessage(t('backup.importSuccess', { count: summary.totalRecords }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [filePath, password, replaceExisting, t]);

  return (
    <SettingsSection>
      <SettingRow title={t('backup.actionLabel')} desc={t('backup.sectionDesc')}>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => void openExport()}>
            <Download className="mr-1.5 size-3.5" />
            <span>{t('backup.exportBtn')}</span>
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => void openImport()}>
            <Upload className="mr-1.5 size-3.5" />
            <span>{t('backup.importBtn')}</span>
          </Button>
        </div>
      </SettingRow>

      {statusMessage ? (
        <div className="mt-2 flex items-center gap-1.5 rounded-lg border border-terminal-green/30 bg-terminal-green/10 px-3 py-2 text-ui-xs text-terminal-green">
          <Check className="size-3.5 shrink-0" />
          <span className="break-all">{statusMessage}</span>
        </div>
      ) : null}

      {modalMode !== null ? (
        <Modal
          title={modalMode === 'export' ? t('backup.exportTitle') : t('backup.importTitle')}
          onClose={() => !busy && setModalMode(null)}
          className="w-[min(92vw,460px)] p-5"
        >
          <div className="flex flex-col gap-3">
            <div className="rounded-lg bg-surface/60 px-3 py-2 font-mono text-ui-xs text-foreground-subtle break-all">
              {filePath}
            </div>

            <div className="space-y-1.5">
              <label className="flex items-center gap-1.5 text-ui-xs font-medium text-foreground">
                <Lock className="size-3.5 text-accent" />
                <span>{t('backup.passwordLabel')}</span>
              </label>
              <input
                type="password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t('backup.passwordPlaceholder')}
                className="h-8 w-full rounded-md border border-border/70 bg-background px-2.5 text-ui-xs outline-none focus:border-accent"
              />
            </div>

            {modalMode === 'export' ? (
              <div className="space-y-1.5">
                <label className="text-ui-xs font-medium text-foreground">
                  {t('backup.confirmPasswordLabel')}
                </label>
                <input
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleExportSubmit();
                  }}
                  placeholder={t('backup.confirmPasswordPlaceholder')}
                  className="h-8 w-full rounded-md border border-border/70 bg-background px-2.5 text-ui-xs outline-none focus:border-accent"
                />
              </div>
            ) : (
              <>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={replaceExisting}
                  onClick={() => setReplaceExisting((v) => !v)}
                  className={cn(
                    'flex items-center gap-2 rounded-md border px-3 py-2 text-left text-ui-xs transition-colors select-none',
                    replaceExisting
                      ? 'border-warning/50 bg-warning/10 text-foreground'
                      : 'border-border/70 bg-surface/40 text-foreground-subtle',
                  )}
                >
                  <span
                    className={cn(
                      'flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border',
                      replaceExisting
                        ? 'border-warning bg-warning text-background'
                        : 'border-foreground-subtlest/50',
                    )}
                  >
                    {replaceExisting ? <Check className="size-2.5 stroke-[3]" /> : null}
                  </span>
                  <span>{t('backup.replaceExistingLabel')}</span>
                </button>

                {previewSummary ? (
                  <div className="rounded-lg border border-border/60 bg-surface/40 p-2.5 text-ui-xs">
                    <div className="mb-1 font-medium text-foreground">
                      {t('backup.previewTotal', { count: previewSummary.totalRecords })} (
                      {new Date(previewSummary.createdAt * 1000).toLocaleString()})
                    </div>
                    <div className="grid grid-cols-2 gap-1 font-mono text-[11px] text-foreground-subtle">
                      {Object.entries(previewSummary.tableCounts).map(([tbl, cnt]) => (
                        <div key={tbl} className="flex justify-between pr-2">
                          <span className="truncate">{tbl}</span>
                          <span>{cnt}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </>
            )}

            {error ? (
              <div className="flex items-center gap-1.5 rounded-md border border-terminal-red/30 bg-terminal-red/10 px-2.5 py-1.5 text-ui-xs text-terminal-red">
                <AlertCircle className="size-3.5 shrink-0" />
                <span className="break-all">{error}</span>
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setModalMode(null)}
              >
                {t('common.cancel')}
              </Button>
              {modalMode === 'import' && !previewSummary ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleInspect()}
                >
                  {busy ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  <span>{t('backup.verifyBtn')}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void (modalMode === 'export' ? handleExportSubmit() : handleImportSubmit())
                }
              >
                {busy ? <Spinner className="mr-1.5 size-3.5" /> : null}
                <span>
                  {modalMode === 'export' ? t('backup.confirmExport') : t('backup.confirmImport')}
                </span>
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </SettingsSection>
  );
});
