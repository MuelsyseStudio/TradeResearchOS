import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, CornerDownLeft, Loader2, RefreshCw, Send, Sparkles } from 'lucide-react';
import { MascotSprite, useSlimeBotCore } from '../contexts/SlimeBotContext';

/**
 * 浏览器系统级置顶悬浮窗（Document Picture-in-Picture）
 * - 点击网页内「桌面悬浮」且原生 .exe 不可跨桌面弹出（或非 Windows 环境）时无缝接管；
 * - 最小化主浏览器窗口时依然置顶悬浮在桌面所有窗口之上；
 * - 存在期间网页内悬浮宠自动隐身，彻底杜绝双桌宠重叠。
 */
export const BotPipWindow: React.FC = () => {
  const {
    pipWindow,
    closePipWindow,
    botState,
    ticker,
    tickerLoading,
    watchState,
    sending,
    refreshTicker,
    sendMessage,
  } = useSlimeBotCore();

  const [pipTickerMode, setPipTickerMode] = useState(false);
  const [draft, setDraft] = useState('');

  useEffect(() => {
    if (!pipWindow || pipWindow.closed) return;
    try {
      const targetW = pipTickerMode ? 344 : 232;
      const targetH = pipTickerMode ? 336 : 254;
      pipWindow.resizeTo(targetW, targetH);
    } catch {
      // Some browsers constrain programmatic PiP resize
    }
    if (pipTickerMode) {
      refreshTicker(false);
    }
  }, [pipWindow, pipTickerMode, refreshTicker]);

  useEffect(() => {
    if (!pipWindow || pipWindow.closed) return;
    const syncAttrs = ['data-theme', 'data-ui-theme', 'data-focus-pro', 'data-density'] as const;
    const syncTheme = () => {
      try {
        const src = document.documentElement;
        const dst = pipWindow.document.documentElement;
        for (const attr of syncAttrs) {
          const val = src.getAttribute(attr);
          if (val !== null) dst.setAttribute(attr, val);
          else dst.removeAttribute(attr);
        }
      } catch {
        // ignore
      }
    };
    syncTheme();
    const obs = new MutationObserver(syncTheme);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-ui-theme', 'data-focus-pro', 'data-density'],
    });
    return () => obs.disconnect();
  }, [pipWindow]);

  if (!pipWindow || pipWindow.closed) return null;

  const cfg = botState?.config;
  // 最新 watchState 显式覆盖旧 ticker 缓存（unreadCount=0 与 latestUnread=null 必须立即清零，绝不用 || 回退）
  const hasWatchNotif = Boolean(watchState && watchState.notifications);
  const unreadCount = hasWatchNotif
    ? Number(watchState!.notifications.unreadCount ?? 0)
    : Number(ticker?.unreadAlerts ?? 0);
  const latestUnread = hasWatchNotif
    ? watchState!.notifications.latestUnread ?? null
    : ticker?.latestAlert ?? null;
  const lastBotMsg = [...(botState?.messages || [])].reverse().find((m) => m.role === 'assistant');
  const liveMood = sending ? 'thinking' : unreadCount > 0 ? 'alert' : lastBotMsg?.mood || ticker?.mood || 'happy';

  const handleQuickSend = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    setDraft('');
    await sendMessage(text, { openDockDrawer: false, openFloatingChat: false, attachContext: false });
  };

  return createPortal(
    <div
      style={{
        height: '100vh',
        width: '100vw',
        boxSizing: 'border-box',
        background: 'var(--bg)',
        color: 'var(--text)',
        display: 'flex',
        flexDirection: 'column',
        fontFamily: 'var(--font-sans)',
        overflow: 'hidden',
        userSelect: 'none',
      }}
    >
      {/* Top Control Header */}
      <div
        style={{
          padding: '6px 9px',
          background: 'var(--bg-elev)',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: 99,
              background: '#22c55e',
              flexShrink: 0,
            }}
          />
          <strong style={{ fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {cfg?.botName || '波波'} · 桌面悬浮
          </strong>
        </div>
        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
          <button
            type="button"
            className="btn btn-sm"
            style={{ padding: '2px 6px', fontSize: 10.5, height: 'auto' }}
            onClick={() => setPipTickerMode((v) => !v)}
            title={pipTickerMode ? '切回桌面形象形态' : '变身桌面迷你行情看板'}
          >
            {pipTickerMode ? <Sparkles size={11} /> : <Activity size={11} color="var(--crimson)" />}
            {pipTickerMode ? '形象' : '看板'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ padding: '2px 6px', fontSize: 10.5, height: 'auto' }}
            onClick={() => closePipWindow()}
            title="收回至网页内（不留重复挂件）"
          >
            <CornerDownLeft size={11} /> 收回
          </button>
        </div>
      </div>

      {/* Main Content: Mascot Mode or Mini Ticker Mode */}
      {!pipTickerMode ? (
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '8px 10px 6px',
            gap: 6,
            overflow: 'hidden',
          }}
        >
          <div
            style={{ position: 'relative', cursor: 'pointer' }}
            onDoubleClick={() => setPipTickerMode(true)}
            title="双击变身桌面迷你行情看板"
          >
            {unreadCount > 0 && (
              <span
                style={{
                  position: 'absolute',
                  top: -2,
                  right: -2,
                  zIndex: 5,
                  minWidth: 19,
                  height: 19,
                  borderRadius: 999,
                  background: '#dc2626',
                  color: '#fff',
                  fontSize: 10.5,
                  fontWeight: 800,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '0 5px',
                }}
              >
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
            <MascotSprite
              avatarId={cfg?.avatarId}
              size={84}
              mood={liveMood}
              thinking={sending}
              showBadges={false}
            />
          </div>

          <div
            style={{
              width: '100%',
              fontSize: 11,
              color: 'var(--text-secondary)',
              background: 'var(--bg-elev)',
              border: '1px solid var(--border)',
              borderRadius: 8,
              padding: '5px 8px',
              lineHeight: 1.4,
              maxHeight: 48,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              textAlign: 'center',
            }}
          >
            {latestUnread
              ? `🔔 ${latestUnread.title}`
              : lastBotMsg?.content
              ? lastBotMsg.content.slice(0, 56)
              : '最小化网页也能一直置顶盯盘 · 双击变看板'}
          </div>
        </div>
      ) : (
        <div style={{ flex: 1, overflowY: 'auto', padding: '7px 9px', display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, color: 'var(--text-muted)' }}>
            <span>
              {ticker?.sentiment?.node
                ? `情绪: ${ticker.sentiment.node}${ticker.sentiment.score != null ? ` (${ticker.sentiment.score}分)` : ''}`
                : '自选实时盯盘'}
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: '1px 5px', fontSize: 10.5, height: 'auto' }}
              onClick={() => refreshTicker(true)}
            >
              <RefreshCw size={10} className={tickerLoading ? 'spin' : ''} /> 刷新
            </button>
          </div>
          {(ticker?.stocks || []).slice(0, 7).map((s) => {
            const up = (s.pct ?? 0) >= 0;
            return (
              <div
                key={s.secid}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '4px 7px',
                  borderRadius: 6,
                  background: 'var(--bg-elev)',
                  border: '1px solid var(--border)',
                  fontSize: 11.5,
                }}
              >
                <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 135 }}>
                  {s.name}
                </span>
                <span className="mono" style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                  <span>{s.price != null ? s.price : '—'}</span>
                  <span style={{ fontWeight: 700, color: up ? '#ef4444' : '#22c55e', minWidth: 52, textAlign: 'right' }}>
                    {s.pct != null ? `${up ? '+' : ''}${s.pct.toFixed(2)}%` : '—'}
                  </span>
                </span>
              </div>
            );
          })}
          {(ticker?.stocks || []).length === 0 && (
            <div style={{ padding: 14, textAlign: 'center', fontSize: 11.5, color: 'var(--text-muted)' }}>
              暂无自选股行情，先在工作台添加自选吧
            </div>
          )}
        </div>
      )}

      {/* Compact Quick Chat Input */}
      <form
        onSubmit={handleQuickSend}
        style={{
          padding: '6px 8px',
          borderTop: '1px solid var(--border)',
          background: 'var(--bg-elev)',
          display: 'flex',
          gap: 5,
          flexShrink: 0,
        }}
      >
        <input
          className="input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={`问 ${cfg?.botName || '波波'}...`}
          style={{ height: 27, fontSize: 11.5, padding: '0 8px', flex: 1 }}
        />
        <button
          type="submit"
          className="btn btn-primary btn-sm"
          disabled={sending || !draft.trim()}
          style={{ height: 27, padding: '0 8px' }}
        >
          {sending ? <Loader2 size={11} className="spin" /> : <Send size={11} />}
        </button>
      </form>
    </div>,
    pipWindow.document.getElementById('srw-pip-root') || pipWindow.document.body
  );
};
