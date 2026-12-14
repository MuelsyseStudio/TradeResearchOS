import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  ExternalLink,
  Loader2,
  Maximize2,
  Minimize2,
  MonitorUp,
  Newspaper,
  Pin,
  PinOff,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { EntityRef, SlimeBotActionCard, SlimeBotCapabilityItem, SlimeBotMessage } from '../types';
import { api } from '../api';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import {
  filterBotMessagesForReplay,
  MascotSprite,
  TOOL_LABELS,
  useSlimeBotCore,
  useSlimeBotInput,
} from '../contexts/SlimeBotContext';
import { sanitizeDisplayText } from '../utils/sanitizeDisplayText';
import { AgentMemoryPanel } from './AgentMemoryPanel';
import { BotAnswerLearning } from './BotAnswerLearning';
import { BotAnswerReview, BotChatProgress } from './BotAnswerReview';
import { MarkdownBlock } from './MarkdownBlock';

function sanitizeBotSourceLabel(raw: string | null | undefined): string {
  return sanitizeDisplayText(raw);
}

function ContrastAnswer({ message }: { message: SlimeBotMessage }) {
  const graph = message.cardAnswer?.graph;
  if (!graph) return <span style={{ whiteSpace: 'pre-wrap' }}>{message.content}</span>;
  // Quotes are untrusted card data. Do not render as Markdown or link actions.
  const [analysis, ...quotes] = message.content.split(/\n\n(?=\[\d+\] [^\n]+ · 版本 [a-f0-9]{12}\n)/);
  return (
    <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 9 }}>
        {graph.nodes.map((node, i) => (
          <React.Fragment key={node.id}>
            {i > 0 && <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>← {graph.relation} →</span>}
            <div style={{ borderLeft: '3px solid var(--teal)', paddingLeft: 8 }}>
              <strong>{node.id}</strong>
              <div className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                {node.updatedAt?.slice(0, 10) || '版本日期待核'} · {node.revision.slice(0, 8)}
              </div>
            </div>
          </React.Fragment>
        ))}
      </div>
      <div style={{ whiteSpace: 'pre-wrap' }}>{analysis}</div>
      {quotes.map((item, i) => {
        const split = item.indexOf('\n');
        return (
          <details key={i} open={i < 2} style={{ borderTop: '1px solid var(--border)', marginTop: 8, paddingTop: 6 }}>
            <summary style={{ cursor: 'pointer', color: 'var(--text-muted)', fontSize: 11 }}>{item.slice(0, split)}</summary>
            <div style={{ whiteSpace: 'pre-wrap', marginTop: 5 }}>{item.slice(split + 1)}</div>
          </details>
        );
      })}
    </div>
  );
}

interface BotDockMessageListProps {
  messages: SlimeBotMessage[];
  sending: boolean;
  botName: string;
  isReplaying: boolean;
  asOfDate: string | null;
  dockDrawerOpen: boolean;
  onOpenEntity?: (ref: EntityRef) => void;
  approveAction: (messageId: string, act: SlimeBotActionCard, viaDiffModal?: boolean) => Promise<void>;
  undoBackup: (backupId?: string | null) => Promise<void>;
}

const BotDockMessageList = React.memo<BotDockMessageListProps>(
  ({
    messages,
    sending,
    botName,
    isReplaying,
    asOfDate,
    dockDrawerOpen,
    onOpenEntity,
    approveAction,
    undoBackup,
  }) => {
    const endRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      if (dockDrawerOpen) {
        setTimeout(() => endRef.current?.scrollIntoView({ behavior: 'smooth' }), 50);
      }
    }, [dockDrawerOpen, messages.length, sending]);

    return (
      <div
        data-chat-thread="dock"
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: '10px 14px',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          minHeight: 140,
        }}
      >
        {messages.length === 0 ? (
          <div style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 12, padding: '24px 0' }}>
            {isReplaying
              ? `当前处于历史回溯截面（${asOfDate || '回溯中'}），仅展示该研究日的隔离对话；实时会话与预警已静默。`
              : `直接提问三库卡片、让 ${botName} 点评当前标的、设价格预警或增删卡片。`}
          </div>
        ) : (
          messages.slice(-16).map((m) => {
            const isUser = m.role === 'user';
            const replySources = [
              ...(m.preloadedSources || []).map((src) => sanitizeBotSourceLabel(src)),
              ...(m.toolsUsed || []).map((tl) => sanitizeBotSourceLabel(TOOL_LABELS[tl] || tl)),
              sanitizeBotSourceLabel([m.providerUsed, m.modelUsed].filter(Boolean).join(' / ')),
            ].filter(Boolean);
            return (
              <div
                key={m.id}
                style={{
                  alignSelf: isUser ? 'flex-end' : 'flex-start',
                  maxWidth: isUser ? '72%' : 'min(88%, 820px)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                {!isUser && m.toolsUsed && m.toolsUsed.length > 0 && (
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {m.toolsUsed.map((tl, idx) => (
                      <span key={idx} className="badge badge-navy" style={{ fontSize: 10, padding: '1px 6px' }}>
                        {sanitizeBotSourceLabel(TOOL_LABELS[tl] || tl)}
                      </span>
                    ))}
                  </div>
                )}
                <div
                  style={{
                    padding: isUser ? '7px 11px' : '9px 13px',
                    borderRadius: isUser ? '12px 12px 3px 12px' : '12px 12px 12px 3px',
                    background: isUser ? 'var(--navy)' : 'var(--bg-soft)',
                    color: isUser ? '#fff' : 'var(--text)',
                    border: isUser ? 'none' : '1px solid var(--border)',
                    fontSize: 12.5,
                    lineHeight: 1.6,
                    whiteSpace: isUser ? 'pre-wrap' : 'normal',
                    wordBreak: 'break-word',
                  }}
                >
                  {isUser ? m.content : m.cardAnswer?.mode === 'contrast' ? <ContrastAnswer message={m} /> : <MarkdownBlock content={m.content} compact onOpenEntity={onOpenEntity} />}
                </div>
                {!isUser && !isReplaying && m.answerReview && <BotAnswerReview message={m} onOpenEntity={onOpenEntity} />}
                {!isUser && replySources.length > 0 && (
                  <div
                    className="mono"
                    style={{
                      fontSize: 10.5,
                      color: 'var(--text-muted)',
                      paddingLeft: 2,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    数据与引擎：{replySources.join(' ｜ ')}
                  </div>
                )}
                {!isUser && !isReplaying && m.id.startsWith('msg-a-') && !m.learningExcluded && <BotAnswerLearning message={m} />}
                {!isUser && [...(m.proposedActions || []), ...(m.appliedActions || [])].length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    {[...(m.proposedActions || []), ...(m.appliedActions || [])].map((act) => (
                      <div
                        key={act.id}
                        style={{
                          padding: '6px 9px',
                          borderRadius: 8,
                          border: '1px solid var(--border-strong)',
                          background: 'var(--bg-elev)',
                          fontSize: 11.5,
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <div>
                          <strong>{act.label}</strong>
                          {act.summary && <div style={{ color: 'var(--text-muted)', fontSize: 11 }}>{act.summary}</div>}
                        </div>
                        <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                          {act.status === 'pending' && (
                            <>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={isReplaying}
                                style={{ fontSize: 11, ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined) }}
                                title={isReplaying ? `历史回溯态（${asOfDate || '回溯中'}）下禁止批准写库操作` : undefined}
                                onClick={() => {
                                  if (!isReplaying) void approveAction(m.id, act, false);
                                }}
                              >
                                <CheckCircle2 size={11} /> 批准执行
                              </button>
                              {act.kind === 'library_mutation' && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={isReplaying}
                                  style={{ fontSize: 11, ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined) }}
                                  title={isReplaying ? `历史回溯态（${asOfDate || '回溯中'}）下禁止执行写库核对` : undefined}
                                  onClick={() => {
                                    if (!isReplaying) void approveAction(m.id, act, true);
                                  }}
                                >
                                  Diff 核对
                                </button>
                              )}
                            </>
                          )}
                          {act.status === 'applied' && (
                            <span className="badge badge-emerald" style={{ fontSize: 10.5 }}>
                              已执行
                            </span>
                          )}
                          {act.backupId && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={isReplaying}
                              style={{ fontSize: 11, ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined) }}
                              title={isReplaying ? `历史回溯态（${asOfDate || '回溯中'}）下禁止撤回快照` : undefined}
                              onClick={() => {
                                if (!isReplaying) void undoBackup(act.backupId);
                              }}
                            >
                              <RotateCcw size={11} /> 撤回
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
        {sending && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)' }}>
            <Loader2 size={13} className="spin" /> <BotChatProgress name={botName} />
          </div>
        )}
        <div ref={endRef} />
      </div>
    );
  }
);
BotDockMessageList.displayName = 'BotDockMessageList';

interface BotDockInputFieldProps {
  placeholder: string;
  sending: boolean;
  onSubmit: () => void;
  style?: React.CSSProperties;
}

const BotDockInputField: React.FC<BotDockInputFieldProps> = ({ placeholder, sending, onSubmit, style }) => {
  const { inputText, setInputText } = useSlimeBotInput();
  const { botState } = useSlimeBotCore();
  const field = useRef<HTMLTextAreaElement>(null);
  const local = /^[\/／]查卡/.test(inputText.trim());
  const comparing = /^[\/／]对证/.test(inputText.trim());
  const body = inputText.trimStart().replace(/^[\/／](?:对证|查卡)\s*[：:]?\s*(?:AI\s+)?/i, '');
  const rows = Math.min(4, inputText.split('\n').length);
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (inputText.trim() && !sending) {
        onSubmit();
      }
    }
  };
  return (
    <>
    {botState?.localCardLookupConfigured && (
      <button
        type="button"
        className="btn btn-sm"
        title="在当前问题前加上 /查卡，只用本机模型查阅卡片原句。请写明对象或卡号。"
        disabled={sending}
        aria-pressed={local}
        onClick={() => {
          setInputText(local ? body : '/查卡 ' + body);
          field.current?.focus();
        }}
        style={{ flexShrink: 0, height: 30, fontSize: 12, color: local ? 'var(--teal)' : undefined }}
      >
        本机查卡
      </button>
    )}
    {botState?.localContrastAvailable && (
      <button
        type="button" className="btn btn-sm" disabled={sending} aria-pressed={comparing}
        title="对读两张卡或一项冲突。输入 /对证 C:001 C:002 或 /对证 CF:01。已配置本机模型时可用 /对证 AI 加卡号。"
        onClick={() => { setInputText(comparing ? body : '/对证 ' + body); field.current?.focus(); }}
        style={{ flexShrink: 0, height: 30, fontSize: 12, color: comparing ? 'var(--teal)' : undefined }}
      >
        对证
      </button>
    )}
    <textarea
      ref={field}
      rows={rows}
      aria-label={placeholder}
      className="input"
      value={inputText}
      onChange={(e) => setInputText(e.target.value)}
      onKeyDown={handleKeyDown}
      placeholder={comparing ? '输入两张卡号或一个冲突号' : placeholder}
      style={{ ...style, minWidth: 0, resize: 'none', ...(rows > 1 && { height: 'auto' }) }}
    />
    </>
  );
};

interface BotDockSendButtonProps {
  sending: boolean;
  onSubmit: () => void;
  style?: React.CSSProperties;
}

const BotDockSendButton: React.FC<BotDockSendButtonProps> = ({ sending, onSubmit, style }) => {
  const { inputText } = useSlimeBotInput();
  return (
    <button
      type="button"
      className="btn btn-primary btn-sm"
      disabled={sending || !inputText.trim()}
      style={style}
      onClick={onSubmit}
    >
      {sending ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
      <span>发送</span>
    </button>
  );
};

interface BotBottomDockProps {
  compactDefault?: boolean;
  collapsedToStatusBar?: boolean;
  pinnedBottomBar?: boolean;
  onTogglePinBottomBar?: () => void;
  focusProMode?: boolean;
  slimeHidden?: boolean;
  onShowSlime?: () => void;
  onOpenFullscreenStock?: (secidOrQuery: string) => void;
  onOpenEntity?: (ref: EntityRef) => void;
}

const DOCK_QUICK_PROMPTS = [
  { label: '复盘昨日大盘', prompt: '结合催化消息、量能环比与情绪周期，深度复盘最近一个交易日 A 股盘面并给出下一交易日观察锚', attach: false },
  { label: '点评当前标的', prompt: '结合财务基本面、6流派技术位与三库方法论点评当前标的，给出支撑压力与失效边界', attach: true },
  { label: '全市场选股', prompt: '在 A 股全市场筛选 ROE≥15% 且 PE≤25 的前 8 只标的，交代样本覆盖和估值对比', attach: false },
  { label: '观察锚与方法论', prompt: '排查我台账里已到期或临近兑现的观察锚，以及方法论库里风控止损核心卡片', attach: false },
];

const FALLBACK_CAPABILITIES: SlimeBotCapabilityItem[] = [
  {
    id: 'kb',
    title: '三库深度检索与冲突预警',
    minLevel: 0,
    tools: ['search_knowledge', 'get_card_detail', 'get_kb_topic_view'],
    desc: '检索方法论/认知/研判/复盘，自动提示冲突矩阵 CF:NN、反证卡与过期预警。',
    examplePrompt: '检索我方法论库里关于情绪高潮、止损和回撤控制的核心卡片及冲突矩阵',
  },
  {
    id: 'market',
    title: '实时行情、盘面宽度与情绪周期',
    minLevel: 1,
    tools: ['get_market_breadth', 'get_short_term_cycle', 'get_market_board'],
    desc: '拉取指数收盘、量能环比、分时异动节奏、涨跌停梯队与近 7 日情绪周期/赚钱效应。',
    examplePrompt: '结合催化消息、量能环比与情绪周期，深度复盘最近一个交易日 A 股盘面',
  },
  {
    id: 'news_stock',
    title: '全网财经要闻与个股深度诊断',
    minLevel: 1,
    tools: ['get_market_news', 'web_search_info', 'get_stock_fundamentals', 'analyze_stock'],
    desc: '搜索东财全网新闻/7×24快讯；查 A/港/美股多期财报、主营结构与 6 流派支撑压力位。',
    examplePrompt: '查一下最新 A 股宏观政策与热点板块催化消息，梳理市场主线逻辑',
  },
  {
    id: 'quant_compare',
    title: '全市场选股与跨标的横向对比',
    minLevel: 1,
    tools: ['run_market_screener', 'compare_stocks'],
    desc: '按 ROE、PE 等条件全市场筛股，或跨市场横向对比多只个股的成长性与盈利能力。',
    examplePrompt: '在 A 股全市场筛选 ROE≥15% 且 PE≤25 的前 8 只标的并交代样本覆盖',
  },
  {
    id: 'ledger_anchor',
    title: '观察锚核验、交易账本与长期记忆',
    minLevel: 0,
    tools: ['query_observation_anchors', 'get_trade_stats', 'memory_remember', 'memory_search'],
    desc: '排查观察锚到期状态、实盘胜率与坏习惯成本，沉淀你的个人风控红线记忆。',
    examplePrompt: '排查我台账里已到期或临近兑现节点的观察锚和过期认知卡片',
  },
  {
    id: 'ops_write',
    title: '盯盘预警、定时播报与受控改库',
    minLevel: 2,
    tools: ['manage_watch_alert', 'manage_bot_schedule', 'manage_watchlist', 'mutate_library', 'rollback_last_backup'],
    desc: '一句话设价格/涨跌预警或每日定时任务；起草三库变更（默认强制人工确认锁+原子快照）。',
    examplePrompt: '帮我查一下当前自选股预警与定时播报，并说明三库安全锁状态',
  },
];

export const BotBottomDock: React.FC<BotBottomDockProps> = ({
  compactDefault = false,
  collapsedToStatusBar = false,
  pinnedBottomBar = false,
  onTogglePinBottomBar,
  focusProMode = false,
  slimeHidden = false,
  onShowSlime,
  onOpenFullscreenStock,
  onOpenEntity,
}) => {
  const {
    botState,
    sending,
    dockDrawerOpen,
    setDockDrawerOpen,
    setMode,
    desktopPetActive,
    desktopPetRecalling,
    nativePetCapability,
    nativeCapabilityReady,
    externalFloatingActive,
    pipSupported,
    launchDesktopPet,
    recallDesktopPet,
    setDrawerTab,
    contextPill,
    dismissContextPill,
    sendMessage,
    approveAction,
    undoBackup,
    clearHistory,
    watchState,
    setWatchState,
    saveConfig,
    deleteWatchAlertQuick,
    loadState,
  } = useSlimeBotCore();

  const [minimized, setMinimized] = useState(compactDefault);
  const [dockTab, setDockTab] = useState<'chat' | 'capabilities' | 'memory' | 'alerts' | 'schedules' | 'perm'>('chat');
  const [dockAlertView, setDockAlertView] = useState<'signal' | 'news'>('signal');
  const [dockPollingNews, setDockPollingNews] = useState(false);
  const { isReplaying, asOfDate } = useReplay();
  const capabilities = botState?.capabilities?.length ? botState.capabilities : FALLBACK_CAPABILITIES;

  const ALERT_COND_LABEL: Record<string, string> = {
    price_above: '价格突破 ≥',
    price_below: '价格跌破 ≤',
    pct_above: '盘中涨幅 ≥',
    pct_below: '盘中跌幅 ≤',
    vol_ratio_above: '量比放量 ≥',
  };

  const cfg = botState?.config;
  const messages = useMemo(
    () => filterBotMessagesForReplay(botState?.messages, isReplaying, asOfDate),
    [botState?.messages, isReplaying, asOfDate]
  );

  useEffect(() => {
    if (!collapsedToStatusBar || !dockDrawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        setDockDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [collapsedToStatusBar, dockDrawerOpen, setDockDrawerOpen]);

  const permLevel = cfg?.permissionLevel ?? 2;
  const libraryApprovalLocked = cfg?.requireApprovalForLibraryMutations !== false;
  const permShortLabel =
    permLevel === 0 ? '只读' : permLevel === 1 ? '行情' : permLevel === 2 ? '提案' : libraryApprovalLocked ? '写库待确认' : '自动';
  const permFullTitle =
    permLevel === 0
      ? '助手权限：只读分析（仅回答问题）'
      : permLevel === 1
      ? '助手权限：实时行情（可查行情与三库）'
      : permLevel === 2
      ? '助手权限：提案确认（写库前须您确认）'
      : libraryApprovalLocked ? 'L3 · 三库写入和回滚须人工确认' : 'L3 · 自动写库并留快照';
  const permClass =
    permLevel === 3
      ? 'badge-crimson'
      : permLevel === 2
      ? 'badge-navy'
      : permLevel === 1
      ? 'badge-emerald'
      : 'badge-muted';

  const handleSubmitCurrentInput = () => {
    void sendMessage(undefined, { openDockDrawer: true, attachContext: true });
  };
  const inputPlaceholder = focusProMode
    ? '向 AI 投研助手提问…（Enter 发送 · 整理公开资料 / 设预警 / 查三库）'
    : `向 ${cfg?.botName || '波波'} 提问…（Enter 发送 · 输入 /查卡 加问题核对本机原句）`;

  if (collapsedToStatusBar && !dockDrawerOpen) {
    return null;
  }

  if (!collapsedToStatusBar && minimized) {
    return (
      <div
        className="bot-bottom-dock bot-bottom-dock-mini"
        style={{
          height: 24,
          flexShrink: 0,
          borderTop: '1px solid var(--border)',
          background: 'var(--bg-elev)',
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          minWidth: 0,
          overflow: 'hidden',
          fontSize: 11,
          color: 'var(--text-muted)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1, overflow: 'hidden' }}>
          <Sparkles size={11} color="#0284c7" style={{ flexShrink: 0 }} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {cfg?.botName || '波波'} (L{permLevel}) 常驻对话栏已收起
            {contextPill ? ` · 上下文：${contextPill.label}` : ''}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          style={{ padding: '0 8px', height: 20, fontSize: 11, flexShrink: 0 }}
          onClick={() => setMinimized(false)}
        >
          <ChevronUp size={12} /> 展开底部对话栏
        </button>
      </div>
    );
  }

  return (
    <div style={{ position: 'relative', flexShrink: 0, zIndex: 'var(--z-chrome)' as unknown as number }}>
      {/* Upward Smooth Shared Chat Drawer */}
      {dockDrawerOpen && (
        <div
          style={{
            position: 'absolute',
            left: 12,
            right: 12,
            bottom: '100%',
            marginBottom: 6,
            maxHeight: 'min(560px, 68vh)',
            background: 'var(--bg-elev)',
            border: '1px solid var(--border-strong)',
            borderRadius: 12,
            boxShadow: '0 -10px 36px rgba(15, 23, 42, 0.24)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              padding: '7px 12px',
              borderBottom: '1px solid var(--border)',
              background: 'var(--bg-soft)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, flexWrap: 'wrap', minWidth: 0 }}>
              {focusProMode ? (
                <Sparkles size={15} color="var(--navy)" />
              ) : (
                <MascotSprite
                  avatarId={cfg?.avatarId}
                  size={22}
                  thinking={sending}
                  showBadges={false}
                />
              )}
              <strong>{focusProMode ? 'AI 投研助手' : `${cfg?.botName || '波波'} · AI 助手`}</strong>
              <span className={`badge ${permClass}`} style={{ fontSize: 10, padding: '0 5px' }} title={permFullTitle}>
                {permShortLabel}
              </span>
              <div style={{ display: 'inline-flex', gap: 3, marginLeft: 4, flexWrap: 'wrap', minWidth: 0 }}>
                {(
                  [
                    ['chat', '对话'],
                    ['capabilities', '能力清单'],
                    [
                      'memory',
                      `记忆${
                        isReplaying
                          ? ''
                          : (botState?.memoryBadge?.pendingCount || 0) > 0
                          ? `(!${botState?.memoryBadge?.pendingCount})`
                          : (botState?.memoryBadge?.activeCount || 0) > 0
                          ? `(${botState?.memoryBadge?.activeCount})`
                          : ''
                      }`,
                    ],
                    ['alerts', `预警(${isReplaying ? 0 : watchState?.alertsStore?.alerts?.length || 0})`],
                    ['schedules', `定时(${isReplaying ? 0 : watchState?.schedulesStore?.tasks?.length || 0})`],
                    ['perm', '权限'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={`btn btn-sm ${dockTab === k ? 'btn-primary' : 'btn-ghost'}`}
                    style={{
                      fontSize: 11,
                      padding: '1px 7px',
                      height: 22,
                      ...(!isReplaying && k === 'memory' && (botState?.memoryBadge?.pendingCount || 0) > 0 && dockTab !== 'memory'
                        ? { border: '1px solid #f59e0b', color: '#b45309' }
                        : {}),
                    }}
                    onClick={() => setDockTab(k)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
              {onTogglePinBottomBar && (
                <button
                  type="button"
                  className={`btn btn-sm ${pinnedBottomBar ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ fontSize: 11, padding: '2px 7px' }}
                  onClick={onTogglePinBottomBar}
                  title={pinnedBottomBar ? '取消固定到底部（收口进状态栏）' : '固定底部 AI 输入条（恢复常驻底栏）'}
                >
                  {pinnedBottomBar ? <PinOff size={11} /> : <Pin size={11} />}
                  <span>{pinnedBottomBar ? '取消固定' : '固定底栏'}</span>
                </button>
              )}
              {messages.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={sending || isReplaying}
                  style={{
                    fontSize: 11,
                    padding: '2px 7px',
                    ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined),
                  }}
                  onClick={() => {
                    if (!isReplaying) void clearHistory();
                  }}
                  title={
                    isReplaying
                      ? `历史回溯态（${asOfDate || '回溯中'}）下禁止清空共享对话历史，防止误删实时上下文`
                      : '清空历史对话，避免旧上下文干扰'
                  }
                >
                  <Trash2 size={11} /> 清空
                </button>
              )}
              {!focusProMode && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ fontSize: 11, padding: '2px 7px' }}
                  onClick={() => {
                    if (slimeHidden) onShowSlime?.();
                    setDockDrawerOpen(false);
                    setDrawerTab('chat');
                    setMode('chat');
                  }}
                  title="切换到悬浮大窗"
                >
                  <Maximize2 size={11} /> 悬浮窗
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ padding: '2px 6px' }}
                onClick={() => setDockDrawerOpen(false)}
              >
                <ChevronDown size={14} />
              </button>
            </div>
          </div>

          {dockTab === 'capabilities' && (
            <div style={{ flex: 1, overflowY: 'auto', padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 8, minHeight: 160 }}>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                <span>当前已接入 <strong>6 大投研能力模块（22 项工作台实时工具）</strong>，问答时按需自动预取 + 多轮并发调工具：</span>
                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>当前权限：L{permLevel} · {permShortLabel}</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: 8 }}>
                {capabilities.map((cap) => {
                  const unlocked = permLevel >= cap.minLevel;
                  return (
                    <div
                      key={cap.id}
                      style={{
                        padding: '9px 11px',
                        borderRadius: 8,
                        border: '1px solid var(--border)',
                        background: 'var(--bg-soft)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                        opacity: unlocked ? 1 : 0.72,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                        <strong style={{ fontSize: 12.5, color: 'var(--text)' }}>{cap.title}</strong>
                        <span className={`badge ${unlocked ? 'badge-emerald' : 'badge-muted'}`} style={{ fontSize: 10 }}>
                          {unlocked ? `L${cap.minLevel}+ 已启用` : `需 L${cap.minLevel}+`}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>{cap.desc}</div>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {cap.tools.map((tl) => (
                          <span key={tl} className="badge badge-muted" style={{ fontSize: 10, padding: '1px 5px' }}>
                            {TOOL_LABELS[tl] || tl}
                          </span>
                        ))}
                      </div>
                      <div style={{ marginTop: 'auto', paddingTop: 4 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ fontSize: 11, padding: '2px 8px', height: 24 }}
                          disabled={sending}
                          onClick={() => {
                            setDockTab('chat');
                            sendMessage(cap.examplePrompt, { openDockDrawer: true, attachContext: false });
                          }}
                        >
                          <Sparkles size={10} /> 一键试问
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {dockTab === 'memory' && (
            isReplaying ? (
              <div style={{ flex: 1, overflowY: 'auto', padding: '10px 14px' }}>
                <ReplayMuteNotice moduleName="AI 记忆库" />
              </div>
            ) : (
              <AgentMemoryPanel compact onMemoryMutated={loadState} />
            )
          )}

          {dockTab === 'alerts' && (
            <div style={{ flex: 1, overflowY: 'auto', padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 8, minHeight: 140 }}>
              {isReplaying ? (
                <div style={{ padding: '18px 0', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                  历史回溯态（{asOfDate || '回溯中'}）下实时盯盘预警已静默，请退出回溯后查看或管理。
                </div>
              ) : (
                <>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'inline-flex', gap: 4 }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${dockAlertView === 'signal' ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ fontSize: 11, padding: '2px 8px', height: 24 }}
                    onClick={() => setDockAlertView('signal')}
                  >
                    信号预警 ({watchState?.alertsStore?.alerts?.length || 0})
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${dockAlertView === 'news' ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ fontSize: 11, padding: '2px 8px', height: 24 }}
                    onClick={() => setDockAlertView('news')}
                  >
                    <Newspaper size={11} /> 新闻信息流推送 ({watchState?.alertsStore?.newsStream?.enabled !== false ? '开' : '关'})
                  </button>
                </div>
                {dockAlertView === 'news' && (
                  <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={watchState?.alertsStore?.newsStream?.enabled !== false}
                        onChange={async (e) => {
                          const ws = await api.saveBotWatchSettings({ newsStream: { enabled: e.target.checked } }).catch(() => null);
                          if (ws) setWatchState(ws);
                        }}
                      />
                      <span>自动推送</span>
                    </label>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={dockPollingNews}
                      style={{ fontSize: 11, padding: '2px 8px', height: 24 }}
                      onClick={async () => {
                        setDockPollingNews(true);
                        try {
                          const r = await api.pollBotWatchNewsNow({ force: true });
                          if (r.watchState) setWatchState(r.watchState);
                          await loadState();
                        } finally {
                          setDockPollingNews(false);
                        }
                      }}
                    >
                      <RefreshCw size={11} className={dockPollingNews ? 'spin' : ''} /> 立即拉取快讯
                    </button>
                  </div>
                )}
              </div>

              {dockAlertView === 'news' ? (
                <>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    后台定时抓取华尔街见闻、东财 7×24 要闻/公告及情报中心 RSS 并推送至预警流（点右下角助手 →「预警设置」可定制关键词、自选匹配与飞书/Bark 渠道）。
                  </div>
                  {(watchState?.alertsStore?.newsStream?.recentItems || []).length === 0 ? (
                    <div style={{ padding: '14px 0', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                      暂无缓存快讯，点击上方「立即拉取快讯」即刻获取最新新闻信息流。
                    </div>
                  ) : (
                    (watchState?.alertsStore?.newsStream?.recentItems || []).slice(0, 8).map((item) => {
                      const safeUrl = /^https?:\/\//i.test(String(item.url || '')) ? String(item.url) : '';
                      return (
                        <div
                          key={item.id}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            justifyContent: 'space-between',
                            gap: 8,
                            padding: '7px 10px',
                            borderRadius: 8,
                            border: '1px solid var(--border)',
                            background: 'var(--bg-soft)',
                            fontSize: 12,
                          }}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', marginBottom: 2 }}>
                              <span className="badge badge-navy" style={{ fontSize: 10, padding: '0 5px' }}>{item.sourceName || '快讯'}</span>
                              {item.important && <span className="badge badge-crimson" style={{ fontSize: 10, padding: '0 4px' }}>重磅</span>}
                              {item.publishedAt && <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{item.publishedAt}</span>}
                            </div>
                            <div style={{ fontWeight: 600 }}>{item.title}</div>
                          </div>
                          <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ fontSize: 10.5, padding: '2px 7px' }}
                              disabled={sending}
                              onClick={() => {
                                setDockTab('chat');
                                void sendMessage(`请结合三库与市场背景解读这条新闻催化：\n[${item.sourceName}] ${item.title}\n${item.summary || ''}`);
                              }}
                            >
                              <Sparkles size={10} /> 解读
                            </button>
                            {safeUrl && (
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="btn btn-ghost btn-sm"
                                style={{ fontSize: 10.5, padding: '2px 6px', textDecoration: 'none' }}
                              >
                                <ExternalLink size={10} />
                              </a>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </>
              ) : (
                <>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                已配置的盯盘价格/涨跌预警（可在聊天框直接说「帮我设 600519 突破 1600 预警」或在 K 线图右键添加）
              </div>
              {(watchState?.alertsStore?.alerts || []).length === 0 ? (
                <div style={{ padding: '18px 0', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                  暂无盯盘预警规则。
                </div>
              ) : (
                (watchState?.alertsStore?.alerts || []).map((al: any) => (
                  <div
                    key={al.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '7px 10px',
                      borderRadius: 8,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-soft)',
                      fontSize: 12,
                    }}
                  >
                    <div>
                      <strong>{al.name || al.code}</strong>{' '}
                      <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11 }}>{al.code}</span>{' '}
                      <span className="badge badge-navy" style={{ fontSize: 10.5 }}>
                        {ALERT_COND_LABEL[al.condition] || al.condition} {al.threshold}
                      </span>
                      {al.note && <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--text-muted)' }}>{al.note}</span>}
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ fontSize: 11, color: 'var(--crimson)', padding: '2px 7px' }}
                      onClick={() => deleteWatchAlertQuick(al.id)}
                    >
                      删除
                    </button>
                  </div>
                ))
              )}
                </>
              )}
                </>
              )}
            </div>
          )}

          {dockTab === 'schedules' && (
            <div style={{ flex: 1, overflowY: 'auto', padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 8, minHeight: 140 }}>
              {isReplaying ? (
                <div style={{ padding: '18px 0', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                  历史回溯态（{asOfDate || '回溯中'}）下实时定时播报任务已静默，请退出回溯后查看。
                </div>
              ) : (
                <>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                AI 助手自定义定时播报任务（可在聊天框说「每天 08:30 帮我做盘前摘要」快速添加）
              </div>
              {(watchState?.schedulesStore?.tasks || []).length === 0 ? (
                <div style={{ padding: '18px 0', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                  暂无定时任务。
                </div>
              ) : (
                (watchState?.schedulesStore?.tasks || []).map((tk: any) => (
                  <div
                    key={tk.id}
                    style={{
                      padding: '7px 10px',
                      borderRadius: 8,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-soft)',
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong>{tk.name}</strong>
                      <span className="badge badge-navy mono" style={{ fontSize: 10.5 }}>
                        {tk.timeHHMM} {tk.weekdaysOnly ? '工作日' : '每日'}
                      </span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>{tk.prompt}</div>
                  </div>
                ))
              )}
                </>
              )}
            </div>
          )}

          {dockTab === 'perm' && (
            <div style={{ flex: 1, overflowY: 'auto', padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 8, minHeight: 140 }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                调整 AI 助手操作权限（所有写入三库的变更均会生成可一键回滚的本地备份快照）：
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}>
                {[
                  { lv: 0, title: '只读分析', desc: '仅回答问题与检索本地三库，不拉行情不写库' },
                  { lv: 1, title: '实时行情', desc: '可查实时行情、点位诊断与三库检索（推荐默认）' },
                  { lv: 2, title: '提案确认（Pro）', desc: '写库前展示变更预览，经您点击批准后落盘' },
                  { lv: 3, title: '自动写库（Pro）', desc: libraryApprovalLocked ? '当前确认锁已开启，三库写入和回滚须人工确认' : '当前确认锁已关闭，写库时保留回滚快照' },
                ].map((opt) => (
                  <button
                    key={opt.lv}
                    type="button"
                    onClick={() => saveConfig({ permissionLevel: opt.lv as 0 | 1 | 2 | 3 }, `已切换助手权限为「${opt.title}」`)}
                    style={{
                      textAlign: 'left',
                      cursor: 'pointer',
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: permLevel === opt.lv ? '2px solid var(--navy)' : '1px solid var(--border)',
                      background: permLevel === opt.lv ? 'var(--navy-soft)' : 'var(--bg-card)',
                    }}
                  >
                    <div style={{ fontWeight: 700, fontSize: 12.5 }}>{opt.title}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>{opt.desc}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {dockTab === 'chat' && (
            <BotDockMessageList
              messages={messages}
              sending={sending}
              botName={cfg?.botName || '波波'}
              isReplaying={isReplaying}
              asOfDate={asOfDate}
              dockDrawerOpen={dockDrawerOpen}
              onOpenEntity={onOpenEntity}
              approveAction={approveAction}
              undoBackup={undoBackup}
            />
          )}

          {collapsedToStatusBar && (
            <div
              style={{
                borderTop: '1px solid var(--border)',
                background: 'var(--bg-soft)',
                padding: '8px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {contextPill && (
                  <span
                    className="badge badge-teal"
                    style={{
                      fontSize: 11,
                      padding: '2px 7px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    <span
                      style={{ cursor: contextPill.secid && onOpenFullscreenStock ? 'pointer' : 'default' }}
                      onClick={() => contextPill.secid && onOpenFullscreenStock?.(contextPill.secid)}
                    >
                      上下文：{contextPill.label}
                    </span>
                    <button
                      type="button"
                      onClick={dismissContextPill}
                      style={{ border: 'none', background: 'transparent', color: 'inherit', padding: 0, cursor: 'pointer', display: 'inline-flex' }}
                    >
                      <X size={11} />
                    </button>
                  </span>
                )}
                {DOCK_QUICK_PROMPTS.map((q) => (
                  <button
                    key={q.label}
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={sending}
                    style={{ fontSize: 11, padding: '2px 7px', height: 22, border: '1px solid var(--border)' }}
                    onClick={() => sendMessage(q.prompt, { openDockDrawer: true, attachContext: q.attach })}
                  >
                    {q.label}
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <BotDockInputField
                  placeholder={inputPlaceholder}
                  sending={sending}
                  onSubmit={handleSubmitCurrentInput}
                  style={{ flex: 1, minWidth: 0, height: 32, padding: '0 10px', fontSize: 12.5 }}
                />
                <BotDockSendButton
                  sending={sending}
                  onSubmit={handleSubmitCurrentInput}
                  style={{ height: 32, padding: '0 12px', fontSize: 12 }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Persistent Compact Bottom Bar (44-46px, only rendered when pinnedBottomBar is true) */}
      {!collapsedToStatusBar && (
      <div
        className="bot-bottom-dock"
        style={{
          minHeight: 45,
          padding: '5px 12px',
          borderTop: '1px solid var(--border)',
          background: 'var(--bg-elev)',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minWidth: 0,
          overflow: 'hidden',
        }}
      >
        {/* Left: Mini Mascot + Perm Badge + Dismissible Context Capsule */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            onClick={() => setDockDrawerOpen((v) => !v)}
            title="点击展开/收起对话抽屉"
            style={{
              border: 'none',
              background: 'transparent',
              padding: 0,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            {focusProMode ? (
              <span
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 6,
                  background: 'var(--navy-soft)',
                  color: 'var(--navy)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Sparkles size={14} />
              </span>
            ) : (
              <MascotSprite
                avatarId={cfg?.avatarId}
                size={26}
                thinking={sending}
                showBadges={false}
              />
            )}
            <span className={`badge ${permClass}`} style={{ fontSize: 10, padding: '1px 5px' }} title={permFullTitle}>
              {permShortLabel}
            </span>
          </button>

          {contextPill && (
            <span
              className="badge badge-teal"
              style={{
                fontSize: 11,
                padding: '2px 7px',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                maxWidth: 'min(195px, 22vw)',
              }}
            >
              <span
                style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: contextPill.secid && onOpenFullscreenStock ? 'pointer' : 'default' }}
                onClick={() => contextPill.secid && onOpenFullscreenStock?.(contextPill.secid)}
                title={`当前上下文：${contextPill.label}`}
              >
                上下文：{contextPill.label}
              </span>
              <button
                type="button"
                onClick={dismissContextPill}
                title="取消附带当前上下文"
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  padding: 0,
                  cursor: 'pointer',
                  display: 'inline-flex',
                }}
              >
                <X size={11} />
              </button>
            </span>
          )}
        </div>

        {/* Center: Input + Quick Command Chips */}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
          <BotDockInputField
            placeholder={inputPlaceholder}
            sending={sending}
            onSubmit={handleSubmitCurrentInput}
            style={{
              flex: 1,
              minWidth: 0,
              height: 32,
              padding: '0 10px',
              fontSize: 12.5,
              lineHeight: '32px',
            }}
          />
          <div className="dock-quick-chips" style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
            {DOCK_QUICK_PROMPTS.map((q) => (
              <button
                key={q.label}
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={sending}
                style={{ fontSize: 11, padding: '2px 7px', height: 26, border: '1px solid var(--border)' }}
                onClick={() => sendMessage(q.prompt, { openDockDrawer: true, attachContext: q.attach })}
              >
                {q.label}
              </button>
            ))}
          </div>
        </div>

        {/* Right: Send + Drawer Toggle + Minimize Strip */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          <BotDockSendButton
            sending={sending}
            onSubmit={handleSubmitCurrentInput}
            style={{ height: 30, padding: '0 10px', fontSize: 12 }}
          />
          <button
            type="button"
            className="btn btn-sm"
            style={{ height: 30, padding: '0 8px', fontSize: 11.5 }}
            onClick={() => setDockDrawerOpen((v) => !v)}
            title={dockDrawerOpen ? '收起对话抽屉' : '展开对话抽屉'}
          >
            {dockDrawerOpen ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            <span>{dockDrawerOpen ? '收起' : `记录(${messages.length})`}</span>
          </button>
          {externalFloatingActive ? (
            <>
              <button
                type="button"
                className="btn btn-sm"
                style={{
                  height: 30,
                  padding: '0 8px',
                  fontSize: 11,
                  borderColor: 'color-mix(in srgb, var(--emerald) 45%, var(--border))',
                  background: 'color-mix(in srgb, var(--emerald-soft) 55%, var(--bg-elev))',
                  color: 'var(--emerald)',
                }}
                onClick={recallDesktopPet}
                disabled={desktopPetRecalling}
                title="桌宠当前已在桌面悬浮（网页内挂件已自动隐身防重复）；点击一键收回网页内"
              >
                <CornerDownLeft size={12} />
                <span>
                  {desktopPetRecalling
                    ? '正在收回桌宠...'
                    : desktopPetActive
                    ? '桌面悬浮中·收回'
                    : '浮窗置顶中·收回'}
                </span>
              </button>
              {desktopPetActive && !desktopPetRecalling && (!nativePetCapability?.probed || nativePetCapability.canLaunchNative) && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ height: 30, padding: '0 6px', fontSize: 11 }}
                  onClick={launchDesktopPet}
                  title="唤醒并重新置顶桌面悬浮伙伴"
                >
                  <MonitorUp size={12} color="var(--navy)" />
                </button>
              )}
            </>
          ) : (
            !focusProMode &&
            (botState?.hasDesktopPet || pipSupported) && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 30, padding: '0 7px', fontSize: 11 }}
                disabled={!nativeCapabilityReady || desktopPetRecalling}
                onClick={launchDesktopPet}
                title={
                  nativeCapabilityReady
                    ? '一键将伙伴移出到桌面悬浮（自动隐藏网页内挂件，绝不出现两只）'
                    : '正在探测本地桌面悬浮能力，请稍候片刻...'
                }
              >
                <MonitorUp size={12} color="var(--navy)" />
                <span>{nativeCapabilityReady ? '移出桌面' : '探测中...'}</span>
              </button>
            )
          )}
          {slimeHidden && !externalFloatingActive && !focusProMode && onShowSlime && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 30, padding: '0 7px', fontSize: 11 }}
              onClick={onShowSlime}
              title="恢复显示右下角悬浮挂件"
            >
              <Sparkles size={12} color="var(--navy)" />
              <span>挂件</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ height: 30, padding: '0 6px' }}
            onClick={() => {
              setDockDrawerOpen(false);
              setMinimized(true);
            }}
            title="最小化成底部细条（全屏盯盘不占纵向高度）"
          >
            <Minimize2 size={13} />
          </button>
        </div>
      </div>
      )}
    </div>
  );
};
