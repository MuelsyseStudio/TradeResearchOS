import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, ExternalLink, KeyRound, Loader2, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { api } from '../api';
import type { XueqiuLoginWindowStatus } from '../types';

interface XueqiuLoginModalProps {
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
  initialDetail?: XueqiuAuthTriggerDetail | null;
}

export interface XueqiuAuthTriggerDetail {
  code?: string;
  sessionExpired?: boolean;
  message?: string;
  autoLaunch?: boolean;
  fresh?: boolean;
}

export function triggerXueqiuLoginWindow(detail: XueqiuAuthTriggerDetail = {}) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('srw-xueqiu-auth-required', {
      detail: { autoLaunch: true, ...detail },
    })
  );
}

export const XueqiuLoginModal: React.FC<XueqiuLoginModalProps> = ({ onToast, initialDetail }) => {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [sessionExpired, setSessionExpired] = useState(false);
  const [status, setStatus] = useState<XueqiuLoginWindowStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const autoCloseTimerRef = useRef<number | null>(null);
  const capturedNotifiedRef = useRef<string>('');
  const initialHandledRef = useRef(false);

  const launchWindow = useCallback(
    async (fresh = false) => {
      setStarting(true);
      setErrMsg('');
      try {
        const res = await api.startXueqiuLoginWindow({ fresh });
        setStatus(res);
      } catch (err: any) {
        setErrMsg(err.message || '启动雪球登录窗口失败');
        onToast(err.message || '启动雪球登录窗口失败', 'error');
      } finally {
        setStarting(false);
      }
    },
    [onToast]
  );

  const applyTrigger = useCallback(
    (detail: XueqiuAuthTriggerDetail) => {
      setReason(
        detail.message ||
          (detail.sessionExpired
            ? '雪球登录态已过期，请重新登录以刷新 Cookie'
            : detail.fresh
            ? '正在刷新雪球登录态，请在弹出的雪球窗口完成登录'
            : '首次使用雪球数据，请先在弹出的雪球窗口完成登录')
      );
      setSessionExpired(Boolean(detail.sessionExpired));
      setErrMsg('');
      setOpen(true);
      if (detail.autoLaunch !== false) {
        void launchWindow(Boolean(detail.fresh || detail.sessionExpired));
      }
    },
    [launchWindow]
  );

  useEffect(() => {
    if (initialDetail && !initialHandledRef.current) {
      initialHandledRef.current = true;
      applyTrigger(initialDetail);
    }
  }, [initialDetail, applyTrigger]);

  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<XueqiuAuthTriggerDetail>).detail || {};
      applyTrigger(detail);
    };
    window.addEventListener('srw-xueqiu-auth-required', handler as EventListener);
    return () => window.removeEventListener('srw-xueqiu-auth-required', handler as EventListener);
  }, [applyTrigger]);

  // 轮询登录窗口 Cookie 捕获状态
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const poll = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const st = await api.getXueqiuLoginWindowStatus();
        if (!alive) return;
        setStatus(st);
        if (st.status === 'captured' && st.sessionId && capturedNotifiedRef.current !== st.sessionId) {
          capturedNotifiedRef.current = st.sessionId;
          onToast(st.message || '雪球登录成功，Cookie 已加密存盘', 'success');
          window.dispatchEvent(new CustomEvent('srw-xueqiu-session-captured', { detail: st }));
          if (autoCloseTimerRef.current) window.clearTimeout(autoCloseTimerRef.current);
          autoCloseTimerRef.current = window.setTimeout(() => {
            setOpen(false);
          }, 1100);
        }
      } catch {
        // ignore transient poll error
      }
    };
    poll();
    const id = window.setInterval(poll, 1200);
    return () => {
      alive = false;
      window.clearInterval(id);
      if (autoCloseTimerRef.current) {
        window.clearTimeout(autoCloseTimerRef.current);
        autoCloseTimerRef.current = null;
      }
    };
  }, [open, onToast]);

  const handleManualCapture = async () => {
    setCapturing(true);
    setErrMsg('');
    try {
      const res = await api.captureXueqiuLoginWindowNow();
      setStatus(res);
      if (res.status === 'captured') {
        capturedNotifiedRef.current = res.sessionId || 'manual';
        onToast(res.message || '已捕获并加密保存雪球 Cookie', 'success');
        window.dispatchEvent(new CustomEvent('srw-xueqiu-session-captured', { detail: res }));
        window.setTimeout(() => setOpen(false), 900);
      }
    } catch (err: any) {
      setErrMsg(err.message || '尚未检测到登录 Cookie');
    } finally {
      setCapturing(false);
    }
  };

  const handleClose = useCallback(async () => {
    if (status?.active) {
      await api.cancelXueqiuLoginWindow().catch(() => {});
    }
    setOpen(false);
  }, [status?.active]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        void handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, handleClose]);

  if (!open) return null;

  const isWaiting = starting || status?.status === 'launching' || status?.status === 'waiting_login' || status?.status === 'verifying';
  const isCaptured = status?.status === 'captured';

  const modalContent = (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="雪球登录授权"
      onClick={handleClose}
      style={{ zIndex: 2150 }}
    >
      <div
        className="modal-box"
        style={{ width: 520, maxWidth: '94vw', borderRadius: 4, border: '1px solid var(--border-strong)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <KeyRound size={15} color="var(--navy)" />
            <strong style={{ fontSize: 14 }}>雪球登录授权（本地自动加密保存 Cookie）</strong>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
            {reason}
          </div>

          <div
            style={{
              padding: '10px 12px',
              border: '1px solid var(--border-strong)',
              borderLeft: `2px solid ${isCaptured ? 'var(--emerald)' : errMsg || status?.status === 'error' ? 'var(--crimson)' : 'var(--navy)'}`,
              background: 'var(--bg-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, fontWeight: 700 }}>
              {isCaptured ? (
                <CheckCircle2 size={15} color="var(--emerald)" />
              ) : isWaiting ? (
                <Loader2 size={14} className="spin" color="var(--navy)" />
              ) : (
                <ShieldAlert size={14} color="var(--amber)" />
              )}
              <span>
                {isCaptured
                  ? '雪球登录已完成，正在自动恢复数据访问'
                  : status?.status === 'verifying'
                  ? '正在加密保存 Cookie 并验证接口连通性...'
                  : isWaiting
                  ? `等待你在弹出的 ${status?.browserName || 'Edge/Chrome'} 窗口中完成登录...`
                  : status?.status === 'cancelled'
                  ? '登录窗口已关闭'
                  : '点击下方按钮弹出雪球登录窗口'}
              </span>
            </div>

            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              {errMsg || status?.message || '弹出的独立窗口加载雪球官网，请直接扫码或用手机号登录。登录成功后工作台会自动读取 Cookie 并用本机密钥加密保存，随后自动关闭登录窗。'}
            </div>

            {status && (status.detectedCookiesCount || 0) > 0 && !isCaptured && (
              <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                已监测雪球域 Cookie：{status.detectedCookiesCount} 项{status.hasToken ? '（已获取基础 Token，等待完成登录确认）' : ''}
              </div>
            )}
          </div>

          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.55 }}>
            说明：凭证仅加密保存在你本机 <code>xueqiu-config.local.json</code>，绝不上传至任何第三方服务器；在登录态有效期内可直接复用拉取雪球热榜、组合、自选、讨论与夜盘数据。
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 4 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {!isCaptured && isWaiting && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={capturing}
                  onClick={handleManualCapture}
                >
                  {capturing ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
                  <span>我已完成登录，立即抓取 Cookie</span>
                </button>
              )}
              {!isCaptured && (
                <button
                  type="button"
                  className={`btn btn-sm ${!isWaiting ? 'btn-primary' : ''}`}
                  disabled={starting}
                  onClick={() => launchWindow(sessionExpired || status?.status === 'cancelled')}
                >
                  {starting ? <Loader2 size={12} className="spin" /> : <ExternalLink size={12} />}
                  <span>{isWaiting ? '重新弹出登录窗' : '弹出雪球登录窗口'}</span>
                </button>
              )}
              {!isCaptured && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={starting}
                  onClick={() => launchWindow(true)}
                  title="清空独立登录窗里的旧 Cookie 缓存后重新弹出登录"
                >
                  <RefreshCw size={12} /> 切换账号重登
                </button>
              )}
            </div>

            <button type="button" className="btn btn-ghost btn-sm" onClick={handleClose}>
              {isCaptured ? '关闭' : '取消'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
};
