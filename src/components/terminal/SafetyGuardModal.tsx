import { AlertTriangle, ShieldAlert, Terminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import type { HostEnvironmentLevel } from '@/hosts/types';
import type { SafetyInspectResult } from '@/services/safetyGuardService';
import { cn } from '@/lib/utils';

interface SafetyGuardModalProps {
  isOpen: boolean;
  command: string;
  inspectResult: SafetyInspectResult;
  hostName: string;
  envLevel: HostEnvironmentLevel;
  onConfirm: () => void;
  onCancel: () => void;
}

export function SafetyGuardModal({
  isOpen,
  command,
  inspectResult,
  hostName,
  envLevel,
  onConfirm,
  onCancel,
}: SafetyGuardModalProps) {
  const { t } = useTranslation();
  const [verificationInput, setVerificationInput] = useState('');
  const requireCode = inspectResult.requireVerificationCode;

  // 必须输入的确认码：主机名，或者 'CONFIRM'
  const expectedCode = hostName || 'CONFIRM';
  const isCodeMatched =
    !requireCode ||
    verificationInput.trim() === expectedCode ||
    verificationInput.trim().toUpperCase() === 'CONFIRM';

  // 打开时重置输入
  useEffect(() => {
    if (isOpen) {
      setVerificationInput('');
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const levelColor =
    inspectResult.level === 'critical'
      ? 'text-destructive bg-destructive/10 border-destructive/30'
      : 'text-warning bg-warning/10 border-warning/30';

  const badgeText =
    inspectResult.level === 'critical'
      ? t('safetyGuard.levelCritical', 'CRITICAL 毁灭级')
      : inspectResult.level === 'high'
      ? t('safetyGuard.levelHigh', 'HIGH 高危级')
      : t('safetyGuard.levelWarning', 'WARNING 警告级');

  return (
    <Modal
      onClose={onCancel}
      title={t('safetyGuard.interceptTitle', '生产环境安全拦截')}
    >
      <div className="space-y-4 text-ui-base text-foreground">
        <div className="flex items-center gap-2 border-b border-border/40 pb-2 text-ui-base font-semibold text-destructive">
          <ShieldAlert className="size-5 animate-pulse text-destructive" />
          <span>{t('safetyGuard.interceptAlert', '高危敏感命令阻断警示')}</span>
        </div>
        {/* 顶部风险提示条 */}
        <div className={`flex items-start gap-3 rounded-lg border p-3 ${levelColor}`}>
          <AlertTriangle className="mt-0.5 size-5 shrink-0" />
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="rounded border border-current px-1.5 py-0.5 text-ui-xs font-bold uppercase">
                {badgeText}
              </span>
              <span className="font-medium">
                {inspectResult.ruleTitle || t('safetyGuard.unknownRule', '命中安全规则')}
              </span>
            </div>
            <p className="text-ui-xs leading-relaxed opacity-90">
              {inspectResult.explanation ||
                t('safetyGuard.defaultExplanation', '该命令在生产环境中执行可能导致不可逆的数据丢失或服务中断。')}
            </p>
          </div>
        </div>

        {/* 目标环境与主机信息 */}
        <div className="flex items-center justify-between rounded border border-border/40 bg-surface px-2 py-1.5 text-ui-xs">
          <span className="text-foreground-subtle">{t('safetyGuard.targetHost', '目标主机与环境')}:</span>
          <div className="flex items-center gap-1.5 font-mono">
            <span
              className={cn(
                'rounded px-1.5 py-0.5 text-ui-xs font-bold uppercase',
                envLevel === 'prod'
                  ? 'bg-destructive text-destructive-foreground'
                  : 'bg-warning text-warning-foreground',
              )}
            >
              {envLevel.toUpperCase()}
            </span>
            <span className="font-medium text-foreground">{hostName}</span>
          </div>
        </div>

        {/* 待执行命令详情 */}
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-ui-xs font-medium text-foreground-subtle">
            <Terminal className="size-3.5" />
            <span>{t('safetyGuard.commandToRun', '拦截到的命令行')}:</span>
          </div>
          <div className="max-h-36 overflow-y-auto whitespace-pre-wrap break-all rounded border border-border bg-surface p-2.5 font-mono text-ui-xs text-foreground select-text">
            {command}
          </div>
        </div>

        {/* Critical 级别的强制确认码输入 */}
        {requireCode && (
          <div className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between text-ui-xs font-medium text-foreground">
              <span>{t('safetyGuard.confirmCodePrompt', '为防止肌肉记忆误触，请输入确认词')}:</span>
              <span className="font-mono text-ui-xs font-semibold text-destructive select-all">
                {expectedCode}
              </span>
            </div>
            <input
              type="text"
              autoFocus
              value={verificationInput}
              onChange={(e) => setVerificationInput(e.target.value)}
              placeholder={t('safetyGuard.inputPlaceholder', '输入主机名或 CONFIRM 以解锁')}
              className="w-full rounded border border-border bg-background px-3 py-1.5 font-mono text-ui-sm focus:outline-none focus:ring-1 focus:ring-destructive"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && isCodeMatched) {
                  e.preventDefault();
                  onConfirm();
                } else if (e.key === 'Escape') {
                  // 阻止继续冒泡到 Modal 的 window 级 Escape 监听，避免取消回调触发两次（双 Ctrl+C）
                  e.preventDefault();
                  e.stopPropagation();
                  onCancel();
                }
              }}
            />
          </div>
        )}

        {/* 操作按钮区 */}
        <div className="flex items-center justify-end gap-2.5 border-t border-border/50 pt-2">
          <Button type="button" variant="outline" size="md" onClick={onCancel}>
            {t('safetyGuard.cancelButton', '取消执行 (Esc)')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="md"
            disabled={!isCodeMatched}
            onClick={onConfirm}
          >
            {t('safetyGuard.confirmButton', '确认放行并执行')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
