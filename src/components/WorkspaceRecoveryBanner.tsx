import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader2, RotateCcw } from 'lucide-react';
import {
  getBackupRecoveryStatus,
  retryBackupRecovery,
  type BackupRecoveryStatusPayload,
} from '../services/phase1-client';
import { sanitizeDisplayText } from '../utils/sanitizeDisplayText';

interface WorkspaceRecoveryBannerProps {
  onRecovered?: () => void | Promise<void>;
  onToast?: (msg: string, level?: 'info' | 'success' | 'warning' | 'error') => void;
}

export const WorkspaceRecoveryBanner: React.FC<WorkspaceRecoveryBannerProps> = ({
  onRecovered,
  onToast,
}) => {
  const [status, setStatus] = useState<BackupRecoveryStatusPayload | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await getBackupRecoveryStatus();
      setStatus(res);
      if (!res.degraded) {
        setLocalError(null);
      }
    } catch {
      // ignore transient probe errors
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const handleRetry = async () => {
    setRetrying(true);
    setLocalError(null);
    try {
      const res = await retryBackupRecovery('retry_rollback');
      setStatus(res);
      if (!res.degraded) {
        onToast?.('工作区回滚恢复成功，已解除只读保护！', 'success');
        await onRecovered?.();
      }
    } catch (err: any) {
      const msg = sanitizeDisplayText(err?.message || String(err)) || '恢复重试未完成，请关闭占用文件的程序后再试';
      setLocalError(msg);
      onToast?.(`恢复重试失败：${msg}`, 'error');
      void refreshStatus();
    } finally {
      setRetrying(false);
    }
  };

  if (!status?.degraded) return null;

  const rec = status.recovery;
  const detailText =
    localError ||
    sanitizeDisplayText(rec?.error) ||
    '检测到上次分卷备份还原未完成回滚，当前工作区已进入只读保护模式。请关闭可能占用文件的资源管理器或杀毒扫描后点击重试。';

  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
        padding: '10px 16px',
        background: 'rgba(220, 38, 38, 0.12)',
        borderBottom: '1px solid rgba(220, 38, 38, 0.35)',
        color: 'var(--text-primary)',
        fontSize: 13,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 320px' }}>
        <AlertTriangle size={16} style={{ color: 'var(--crimson)', flexShrink: 0 }} />
        <div>
          <strong style={{ color: 'var(--crimson)' }}>工作区只读恢复保护中</strong>
          {rec?.preRestoreBackupId ? (
            <span style={{ marginLeft: 8, color: 'var(--text-muted)', fontSize: 12 }}>
              快照：{rec.preRestoreBackupId}
            </span>
          ) : null}
          <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>{detailText}</div>
        </div>
      </div>
      <button
        type="button"
        className="btn btn-primary"
        onClick={handleRetry}
        disabled={retrying}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
      >
        {retrying ? <Loader2 size={14} className="spin" /> : <RotateCcw size={14} />}
        {retrying ? '正在重试回滚恢复...' : '一键重试回滚恢复'}
      </button>
    </div>
  );
};
