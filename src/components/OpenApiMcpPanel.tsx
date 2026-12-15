import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
} from 'lucide-react';
import { api, type OpenApiTokenGrant } from '../api';
import { useI18n } from '../i18n';
import { sanitizeDisplayText } from '../utils/sanitizeDisplayText';

interface OpenApiMcpPanelProps {
  projectRoot: string;
  isActive?: boolean;
  onToast?: (message: string) => void;
}

const SCOPE_ITEMS: {
  key: string;
  zhLabel: string;
  enLabel: string;
  zhDesc: string;
  enDesc: string;
  defaultChecked: boolean;
  isDraft?: boolean;
}[] = [
  {
    key: 'read:kb',
    zhLabel: 'read:kb（三库只读）',
    enLabel: 'read:kb (Read KB)',
    zhDesc: '检索三库卡片/冲突、读单卡、观察锚与每日复盘',
    enDesc: 'Search cards/conflicts, read cards, anchors & daily reviews',
    defaultChecked: true,
  },
  {
    key: 'read:market',
    zhLabel: 'read:market（行情温度）',
    enLabel: 'read:market (Quotes & Temp)',
    zhDesc: '查询单标的多周期 K 线与多指数市场温度（支持 asOfDate 防穿越）',
    enDesc: 'Query K-line bars and multi-index market temperature',
    defaultChecked: true,
  },
  {
    key: 'read:research',
    zhLabel: 'read:research（财务与问答）',
    enLabel: 'read:research (Research & QA)',
    zhDesc: '读取本地已缓存公司年报/估值及双时点互动问答',
    enDesc: 'Read cached annual financials, valuation & point-in-time QA',
    defaultChecked: true,
  },
  {
    key: 'run:backtest',
    zhLabel: 'run:backtest（量化回测）',
    enLabel: 'run:backtest (Backtests)',
    zhDesc: '列出、发起规则/多因子回测并读取归档证据',
    enDesc: 'List, launch declarative/multi-factor backtests & read evidence',
    defaultChecked: true,
  },
  {
    key: 'propose:draft',
    zhLabel: 'propose:draft（草稿提案，默认关）',
    enLabel: 'propose:draft (Draft Inbox, opt-in)',
    zhDesc: '仅提交待审草稿收件箱，绝不直改正式三库；需后端开启 SRW_OPEN_API_ENABLE_DRAFT=1',
    enDesc: 'Submit pending draft proposals only; requires SRW_OPEN_API_ENABLE_DRAFT=1 on server',
    defaultChecked: false,
    isDraft: true,
  },
];

const MCP_TOOL_CATALOG: { name: string; scope: string; readOnly: boolean; desc: string }[] = [
  { name: 'srw_search_kb', scope: 'read:kb', readOnly: true, desc: '检索方法论/认知卡与冲突矩阵' },
  { name: 'srw_get_card', scope: 'read:kb', readOnly: true, desc: '按编号读取单张三库卡片详情' },
  { name: 'srw_list_anchors', scope: 'read:kb', readOnly: true, desc: '列出观察锚与核验状态' },
  { name: 'srw_get_daily_review', scope: 'read:kb', readOnly: true, desc: '读取最新或指定日期每日复盘' },
  { name: 'srw_get_quote_kline', scope: 'read:market', readOnly: true, desc: '获取单标的多周期 K 线（支持防穿越截断）' },
  { name: 'srw_get_market_temperature', scope: 'read:market', readOnly: true, desc: '获取多指数市场温度与仓位诊断' },
  { name: 'srw_get_company_research', scope: 'read:research', readOnly: true, desc: '读取本地缓存公司财报摘要/年报/估值' },
  { name: 'srw_query_investor_qa', scope: 'read:research', readOnly: true, desc: '按双时点可见时间查询互动问答' },
  { name: 'srw_list_backtests', scope: 'run:backtest', readOnly: true, desc: '列出当前工作空间回测归档' },
  { name: 'srw_run_backtest', scope: 'run:backtest', readOnly: false, desc: '运行声明式规则或内置模板回测' },
  { name: 'srw_get_backtest_evidence', scope: 'run:backtest', readOnly: true, desc: '读取指定回测归档的指标与快照证据' },
  { name: 'srw_submit_draft_proposal', scope: 'propose:draft', readOnly: false, desc: '提交待审草稿提案（需显式开启草稿模式）' },
];

type SnippetTab = 'json' | 'codex' | 'cli' | 'http';

function inferDefaultMcpEntry(projectRoot: string): string {
  const root = String(projectRoot || '').trim();
  if (!root) return 'server/index.cjs';
  const isWin = /^[a-zA-Z]:\\/.test(root) || root.includes('\\');
  const sep = isWin ? '\\' : '/';
  const trimmed = root.replace(/[\\/]+$/, '');
  if (/[\\/]data$/i.test(trimmed)) {
    const parent = trimmed.replace(/[\\/]data$/i, '');
    return `${parent}${sep}server${sep}index.cjs`;
  }
  return `${trimmed}${sep}三库工作台${sep}server${sep}index.cjs`;
}

export const OpenApiMcpPanel: React.FC<OpenApiMcpPanelProps> = ({
  projectRoot,
  isActive = true,
  onToast,
}) => {
  const { t } = useI18n();
  const mountedRef = useRef(true);

  const [workspaceId, setWorkspaceId] = useState<string>('');
  const [grants, setGrants] = useState<OpenApiTokenGrant[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hideRevoked, setHideRevoked] = useState(false);

  // 签发表单
  const [label, setLabel] = useState('antigravity-mcp');
  const [ttlDays, setTtlDays] = useState<number>(90);
  const [selectedScopes, setSelectedScopes] = useState<string[]>(
    SCOPE_ITEMS.filter((s) => s.defaultChecked).map((s) => s.key)
  );
  const [issuing, setIssuing] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [freshToken, setFreshToken] = useState<{ token: string; grant: OpenApiTokenGrant } | null>(null);

  // 配置预览与复制
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('json');
  const [serverName, setServerName] = useState('srw-workbench');
  const [mcpEntryPath, setMcpEntryPath] = useState<string>(() => inferDefaultMcpEntry(projectRoot));
  const [includeDraftFlag, setIncludeDraftFlag] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setMcpEntryPath((prev) => {
      if (!prev || prev === 'server/index.cjs') return inferDefaultMcpEntry(projectRoot);
      return prev;
    });
  }, [projectRoot]);

  const loadTokens = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.listOpenApiTokens(true);
      if (!mountedRef.current) return;
      setWorkspaceId(res.workspaceId || '');
      setGrants(Array.isArray(res.grants) ? res.grants : []);
      if (res.mcpEntry) setMcpEntryPath(res.mcpEntry);
    } catch (err: any) {
      if (!mountedRef.current) return;
      setLoadError(sanitizeDisplayText(err?.message || String(err)) || '加载 Open API 令牌失败');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    void loadTokens();
  }, [isActive, projectRoot, loadTokens]);

  const toggleScope = (scopeKey: string) => {
    setSelectedScopes((prev) =>
      prev.includes(scopeKey) ? prev.filter((k) => k !== scopeKey) : [...prev, scopeKey]
    );
  };

  const handleCopy = async (key: string, text: string, labelText: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        if (mountedRef.current) setCopiedKey((cur) => (cur === key ? null : cur));
      }, 2000);
      onToast?.(t(`已复制${labelText}`, `Copied ${labelText}`));
    } catch {
      onToast?.(t('复制失败，请手动选中文本复制', 'Clipboard copy failed; please copy manually'));
    }
  };

  const handleIssueToken = async () => {
    if (selectedScopes.length === 0) {
      onToast?.(t('请至少勾选 1 个权限 Scope', 'Select at least one scope'));
      return;
    }
    setIssuing(true);
    try {
      const ttlSeconds = Math.max(60, Math.min(90 * 86400, Math.round(ttlDays * 86400)));
      const res = await api.issueOpenApiToken({
        label: label.trim() || 'workbench-agent',
        scopes: selectedScopes,
        ttlSeconds,
      });
      if (!mountedRef.current) return;
      setFreshToken({ token: res.token, grant: res.grant });
      if (selectedScopes.includes('propose:draft')) {
        setIncludeDraftFlag(true);
      }
      onToast?.(
        t(
          `已签发令牌 ${res.grant.tokenId}，下方 MCP 与 CLI 配置已自动填入该令牌`,
          `Issued token ${res.grant.tokenId}; MCP & CLI snippets updated`
        )
      );
      await loadTokens();
    } catch (err: any) {
      const msg = sanitizeDisplayText(err?.message || String(err)) || '签发令牌失败';
      onToast?.(t(`签发失败：${msg}`, `Issue failed: ${msg}`));
    } finally {
      if (mountedRef.current) setIssuing(false);
    }
  };

  const handleRevokeToken = async (tokenId: string) => {
    setRevokingId(tokenId);
    try {
      await api.revokeOpenApiToken(tokenId, 'revoked_from_workbench_ui');
      if (!mountedRef.current) return;
      if (freshToken?.grant.tokenId === tokenId) {
        setFreshToken(null);
      }
      onToast?.(t(`已即时撤销令牌 ${tokenId}`, `Revoked token ${tokenId}`));
      await loadTokens();
    } catch (err: any) {
      const msg = sanitizeDisplayText(err?.message || String(err)) || '撤销令牌失败';
      onToast?.(t(`撤销失败：${msg}`, `Revoke failed: ${msg}`));
    } finally {
      if (mountedRef.current) setRevokingId(null);
    }
  };

  const activeGrantsCount = useMemo(
    () => grants.filter((g) => !g.revokedAt && !g.expired).length,
    [grants]
  );

  const visibleGrants = useMemo(
    () => (hideRevoked ? grants.filter((g) => !g.revokedAt) : grants),
    [grants, hideRevoked]
  );

  const snippetContent = useMemo(() => {
    const tok = freshToken?.token || '<YOUR_SRW_TOKEN>';
    const name = serverName.trim() || 'srw-workbench';
    const entry = mcpEntryPath.trim() || inferDefaultMcpEntry(projectRoot);
    const ws = String(projectRoot || '').trim();
    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'http://127.0.0.1:3721';

    const args = [entry, '--mcp'];
    if (ws) args.push('--workspace', ws);
    if (includeDraftFlag) args.push('--enable-draft');

    const envObj: Record<string, string> = { SRW_MCP_TOKEN: tok };
    if (includeDraftFlag) envObj.SRW_MCP_ENABLE_DRAFT = '1';

    if (snippetTab === 'json') {
      return JSON.stringify(
        {
          mcpServers: {
            [name]: {
              command: 'node',
              args,
              env: envObj,
            },
          },
        },
        null,
        2
      );
    }

    if (snippetTab === 'codex') {
      const tomlLit = (s: string) => `'${s.replace(/'/g, "''")}'`;
      const lines = [
        `[mcp_servers.${name}]`,
        `command = "node"`,
        `args = [${args.map(tomlLit).join(', ')}]`,
        '',
        `[mcp_servers.${name}.env]`,
        `SRW_MCP_TOKEN = "${tok.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
      ];
      if (includeDraftFlag) {
        lines.push(`SRW_MCP_ENABLE_DRAFT = "1"`);
      }
      return lines.join('\n');
    }

    if (snippetTab === 'cli') {
      return [
        '# 1) 将令牌保存到本机 ~/.srw-cli.json（后续免传 --token，且离线/免启 HTTP 服务也能直接查）',
        `srw config set --token "${tok}"${ws ? ` --workspace "${ws}"` : ''}`,
        '',
        '# 2) 一键命令行调用示例（追加 --json 可供脚本/Agent 解析）',
        'srw health',
        'srw kb search 估值 --limit 10',
        'srw card M:001',
        'srw temp',
        'srw quote 600519.SH --tf 1d --limit 30',
        'srw company 600519.SH --view summary',
        'srw backtest list',
      ].join('\n');
    }

    return [
      `# 分级 Open API (HTTP ${origin}/api/open/v1/*)`,
      `curl -H "Authorization: Bearer ${tok}" "${origin}/api/open/v1/meta"`,
      `curl -H "Authorization: Bearer ${tok}" "${origin}/api/open/v1/kb/search?query=估值&limit=10"`,
      `curl -H "Authorization: Bearer ${tok}" "${origin}/api/open/v1/market/temperature"`,
      `curl -H "Authorization: Bearer ${tok}" "${origin}/api/open/v1/market/quote-kline?symbol=600519.SH&timeframe=1d&limit=30"`,
    ].join('\n');
  }, [freshToken, includeDraftFlag, mcpEntryPath, projectRoot, serverName, snippetTab]);

  return (
    <section className="cockpit-sheet">
      <div className="cockpit-sheet-head">
        <div className="cockpit-sheet-title-group">
          <h3 className="cockpit-sheet-title">
            <KeyRound size={15} color="var(--teal)" />
            {t('Open API / MCP 与 CLI 一键接入中心', 'Open API / MCP & CLI Integration Hub')}
          </h3>
          {workspaceId && (
            <>
              <span className="cockpit-meta-sep" aria-hidden="true" />
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                workspace: {workspaceId}
              </span>
            </>
          )}
          <span className="cockpit-meta-sep" aria-hidden="true" />
          <span className="mono num" style={{ fontSize: 11.5, color: 'var(--teal)', fontWeight: 600 }}>
            {t(`生效令牌 ${activeGrantsCount} / ${grants.length}`, `Active ${activeGrantsCount} / ${grants.length}`)}
          </span>
          <span className="cockpit-meta-sep" aria-hidden="true" />
          <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            {t('11+1 Stdio MCP 工具', '11+1 Stdio MCP Tools')}
          </span>
        </div>
        <div className="cockpit-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={loading}
            onClick={() => void loadTokens()}
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
            {t('刷新令牌', 'Refresh')}
          </button>
        </div>
      </div>

      <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
          {t(
            '通过分层 Scope 令牌将本机三库工作台安全接入 Antigravity、Codex、Claude、Cursor 等 AI 客户端（Stdio MCP）或终端命令行（srw CLI）。所有调用严格绑定当前工作空间，支持随时即时撤销；默认仅暴露 11 个核心研究与回测工具，绝不直接改写正式三库。',
            'Connect this workspace to Antigravity, Codex, Claude, Cursor (Stdio MCP) or the srw CLI with scoped tokens. Every call enforces workspace isolation and live revocation, without mutating formal libraries.'
          )}
        </div>

        {loadError && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '8px 12px',
              borderRadius: 6,
              border: '1px solid var(--amber)',
              background: 'rgba(217, 119, 6, 0.08)',
              fontSize: 12.5,
              color: 'var(--text-primary)',
            }}
          >
            <AlertTriangle size={14} color="var(--amber)" style={{ flexShrink: 0 }} />
            <span>{loadError}</span>
          </div>
        )}

        {/* 1. 签发新令牌 */}
        <div
          style={{
            border: '1px solid var(--border)',
            borderRadius: 8,
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <strong style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
              <ShieldCheck size={14} color="var(--teal)" />
              {t('1. 签发新访问令牌', '1. Issue Scoped Access Token')}
            </strong>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <input
                type="text"
                className="input mono"
                style={{ width: 180, height: 30, fontSize: 12 }}
                placeholder={t('令牌标签（如 antigravity-mcp）', 'Token label')}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
              <select
                className="select"
                style={{ height: 30, fontSize: 12 }}
                value={ttlDays}
                onChange={(e) => setTtlDays(Number(e.target.value) || 90)}
              >
                <option value={1}>{t('有效期 1 天', '1 day')}</option>
                <option value={7}>{t('有效期 7 天', '7 days')}</option>
                <option value={30}>{t('有效期 30 天', '30 days')}</option>
                <option value={90}>{t('有效期 90 天（最长）', '90 days (max)')}</option>
              </select>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={issuing || selectedScopes.length === 0}
                onClick={() => void handleIssueToken()}
              >
                <Plus size={13} />
                {issuing ? t('签发中...', 'Issuing...') : t('一键签发令牌', 'Issue Token')}
              </button>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
              gap: 8,
            }}
          >
            {SCOPE_ITEMS.map((item) => {
              const checked = selectedScopes.includes(item.key);
              return (
                <label
                  key={item.key}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 7,
                    padding: '6px 8px',
                    borderRadius: 6,
                    border: `1px solid ${checked ? 'var(--teal)' : 'var(--border)'}`,
                    background: checked ? 'rgba(13, 148, 136, 0.06)' : 'transparent',
                    cursor: 'pointer',
                    fontSize: 12,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleScope(item.key)}
                    style={{ marginTop: 2 }}
                  />
                  <div style={{ minWidth: 0 }}>
                    <div className="mono" style={{ fontWeight: 600, fontSize: 11.5 }}>
                      {t(item.zhLabel, item.enLabel)}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                      {t(item.zhDesc, item.enDesc)}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>

          {freshToken && (
            <div
              style={{
                border: '1px solid var(--emerald)',
                background: 'rgba(16, 185, 129, 0.08)',
                borderRadius: 6,
                padding: '10px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 12.5, color: 'var(--emerald)' }}>
                  {t(
                    '新令牌已生成（明文仅展示这一次，已自动填入下方配置模板）',
                    'New token issued (shown once; auto-filled into snippets below)'
                  )}
                </strong>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleCopy('raw-token', freshToken.token, t('完整令牌', 'token'))}
                  >
                    {copiedKey === 'raw-token' ? <Check size={12} /> : <Copy size={12} />}
                    {t('复制令牌', 'Copy Token')}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setFreshToken(null)}>
                    {t('隐藏明文', 'Hide')}
                  </button>
                </div>
              </div>
              <code
                className="mono"
                style={{
                  fontSize: 11.5,
                  wordBreak: 'break-all',
                  padding: '6px 8px',
                  borderRadius: 4,
                  background: 'var(--surface-1, rgba(0,0,0,0.04))',
                }}
              >
                {freshToken.token}
              </code>
            </div>
          )}
        </div>

        {/* 2. 一键复制 MCP 客户端配置 & CLI 命令 */}
        <div
          style={{
            border: '1px solid var(--border)',
            borderRadius: 8,
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <strong style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
              <Terminal size={14} color="var(--navy)" />
              {t('2. 一键复制 MCP 客户端配置与 CLI 命令', '2. Copy MCP Client Config & CLI Snippets')}
            </strong>
            <div className="cockpit-action-group" style={{ flexWrap: 'wrap' }}>
              {(
                [
                  { id: 'json', label: 'Antigravity / Claude / Cursor (JSON)' },
                  { id: 'codex', label: 'Codex (TOML)' },
                  { id: 'cli', label: 'CLI (srw)' },
                  { id: 'http', label: 'HTTP Open API' },
                ] as { id: SnippetTab; label: string }[]
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={`cockpit-seg-btn${snippetTab === tab.id ? ' active' : ''}`}
                  style={
                    snippetTab === tab.id
                      ? { background: 'var(--navy)', color: '#fff', borderColor: 'var(--navy)' }
                      : undefined
                  }
                  onClick={() => setSnippetTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {(snippetTab === 'json' || snippetTab === 'codex') && (
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ color: 'var(--text-muted)' }}>{t('服务名', 'Server Name')}</span>
                <input
                  type="text"
                  className="input mono"
                  style={{ width: 150, height: 28, fontSize: 11.5 }}
                  value={serverName}
                  onChange={(e) => setServerName(e.target.value)}
                />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 300px' }}>
                <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{t('MCP 入口脚本', 'MCP Entry')}</span>
                <input
                  type="text"
                  className="input mono"
                  style={{ width: '100%', height: 28, fontSize: 11.5 }}
                  value={mcpEntryPath}
                  onChange={(e) => setMcpEntryPath(e.target.value)}
                />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={includeDraftFlag}
                  onChange={(e) => setIncludeDraftFlag(e.target.checked)}
                />
                <span>{t('附加 --enable-draft', 'Include --enable-draft')}</span>
              </label>
            </div>
          )}

          <div style={{ position: 'relative' }}>
            <pre
              className="mono"
              style={{
                margin: 0,
                padding: '10px 12px',
                borderRadius: 6,
                border: '1px solid var(--border)',
                background: 'var(--surface-1, rgba(15, 23, 42, 0.04))',
                fontSize: 11.5,
                lineHeight: 1.55,
                overflowX: 'auto',
                maxHeight: 240,
              }}
            >
              {snippetContent}
            </pre>
            <button
              type="button"
              className="btn btn-sm"
              style={{ position: 'absolute', top: 8, right: 8 }}
              onClick={() => void handleCopy(`snippet-${snippetTab}`, snippetContent, t('配置代码', 'snippet'))}
            >
              {copiedKey === `snippet-${snippetTab}` ? <Check size={12} /> : <Copy size={12} />}
              {copiedKey === `snippet-${snippetTab}` ? t('已复制', 'Copied') : t('一键复制', 'Copy')}
            </button>
          </div>

          <details style={{ fontSize: 12 }}>
            <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)', fontWeight: 600 }}>
              {t('查看全部 11+1 个已暴露 MCP 工具清单', 'Inspect all 11+1 exposed MCP tools')}
            </summary>
            <div style={{ marginTop: 8, overflowX: 'auto' }}>
              <table className="cockpit-table">
                <thead>
                  <tr>
                    <th>{t('工具名', 'Tool')}</th>
                    <th>Scope</th>
                    <th>{t('类型', 'Mode')}</th>
                    <th>{t('能力说明', 'Description')}</th>
                  </tr>
                </thead>
                <tbody>
                  {MCP_TOOL_CATALOG.map((tool) => (
                    <tr key={tool.name}>
                      <td className="mono" style={{ fontSize: 11.5, fontWeight: 600 }}>
                        {tool.name}
                      </td>
                      <td className="mono" style={{ fontSize: 11, color: 'var(--teal)' }}>
                        {tool.scope}
                      </td>
                      <td style={{ fontSize: 11.5 }}>
                        {tool.readOnly ? t('只读', 'Read-only') : t('执行/草稿', 'Action/Draft')}
                      </td>
                      <td style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{tool.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </div>

        {/* 3. 已签发令牌列表与实时撤销 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <strong style={{ fontSize: 13 }}>
              {t(`3. 当前工作空间令牌台账（${visibleGrants.length} 条）`, `3. Workspace Tokens (${visibleGrants.length})`)}
            </strong>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={hideRevoked}
                onChange={(e) => setHideRevoked(e.target.checked)}
              />
              {t('隐藏已撤销令牌', 'Hide revoked tokens')}
            </label>
          </div>

          {visibleGrants.length === 0 ? (
            <div
              style={{
                padding: '14px 10px',
                textAlign: 'center',
                color: 'var(--text-muted)',
                fontSize: 12.5,
                border: '1px dashed var(--border)',
                borderRadius: 6,
              }}
            >
              {t(
                '当前工作空间暂无访问令牌。点击上方「一键签发令牌」即可生成并自动填入 MCP / CLI 配置。',
                'No tokens issued for this workspace yet. Click "Issue Token" above to create one.'
              )}
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="cockpit-table">
                <thead>
                  <tr>
                    <th>{t('标签 / 令牌 ID', 'Label / ID')}</th>
                    <th>{t('前缀', 'Prefix')}</th>
                    <th>{t('权限范围 (Scopes)', 'Scopes')}</th>
                    <th>{t('状态', 'Status')}</th>
                    <th>{t('到期时间', 'Expires')}</th>
                    <th style={{ width: 96 }}>{t('操作', 'Action')}</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleGrants.map((g) => {
                    const isRevoked = Boolean(g.revokedAt);
                    const isExpired = Boolean(g.expired);
                    const statusLabel = isRevoked
                      ? t('已撤销', 'Revoked')
                      : isExpired
                      ? t('已过期', 'Expired')
                      : t('生效中', 'Active');
                    const statusClass =
                      isRevoked || isExpired ? 'cockpit-status-crimson' : 'cockpit-status-emerald';
                    const dotClass =
                      isRevoked || isExpired ? 'cockpit-dot-crimson' : 'cockpit-dot-emerald';
                    return (
                      <tr key={g.tokenId}>
                        <td>
                          <div style={{ fontWeight: 600, fontSize: 12 }}>{g.label || '-'}</div>
                          <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                            {g.tokenId}
                          </div>
                        </td>
                        <td className="mono" style={{ fontSize: 11.5 }}>
                          {g.tokenPrefix}…
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          {(g.scopes || []).join(', ')}
                        </td>
                        <td>
                          <span className={`cockpit-status mono ${statusClass}`} style={{ fontSize: 11 }}>
                            <span className={`cockpit-dot ${dotClass}`} />
                            {statusLabel}
                          </span>
                        </td>
                        <td className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {String(g.expiresAt || '').slice(0, 19).replace('T', ' ')}
                        </td>
                        <td>
                          {!isRevoked ? (
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ color: 'var(--crimson)' }}
                              disabled={revokingId === g.tokenId}
                              onClick={() => void handleRevokeToken(g.tokenId)}
                            >
                              <Trash2 size={12} />
                              {revokingId === g.tokenId ? t('撤销中', '...') : t('撤销', 'Revoke')}
                            </button>
                          ) : (
                            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
