import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Flame,
  Lock,
  Plus,
  ShieldAlert,
  Trash2,
  Unlock,
} from 'lucide-react';
import {
  CATALYST_TYPE_META,
  createEmptyCatalystCard,
  parseNullableNumberInput,
} from './types';
import { useI18n } from '../../i18n';
import type {
  CatalystCard,
  CatalystType,
  EvidenceGrade,
  IndustryStudioViewProps,
} from './types';

export interface CatalystMatrixPanelProps {
  catalysts: CatalystCard[];
  highlightTargetId?: string | null;
  resetFiltersSignal?: number;
  onChangeCatalysts: (next: CatalystCard[]) => void;
  onOpenEntity?: IndustryStudioViewProps['onOpenEntity'];
}

const ALL_CATALYST_TYPES: CatalystType[] = [
  'type1_calendar',
  'type2_shock',
  'type3_policy_supply',
  'type4_order_filing',
  'type5_slow_variable',
];

const STATUS_LABELS: Record<CatalystCard['status'], [string, string]> = {
  draft: ['草稿 draft', 'Draft'],
  active_watch: ['重点跟踪 active', 'Active Watch'],
  promoted_to_ledger: ['已转台账 promoted', 'Promoted to Ledger'],
  resolved: ['已兑现/了结 resolved', 'Resolved'],
};

const TRACK_LABELS: Record<CatalystCard['recommendedTrack'], [string, string]> = {
  S1_trend: ['S1 趋势主线', 'S1 Trend Mainline'],
  S4_catalyst: ['S4 催化博弈', 'S4 Catalyst Trade'],
  observe_only: ['仅观察', 'Observe Only'],
};

export const CatalystMatrixPanel: React.FC<CatalystMatrixPanelProps> = ({
  catalysts,
  highlightTargetId,
  resetFiltersSignal = 0,
  onChangeCatalysts,
  onOpenEntity,
}) => {
  const { lang, t } = useI18n();
  const [typeFilter, setTypeFilter] = useState<'all' | CatalystType>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | CatalystCard['status']>('all');

  useEffect(() => {
    if (resetFiltersSignal > 0) {
      setTypeFilter('all');
      setStatusFilter('all');
    }
  }, [resetFiltersSignal]);

  const countsByType = useMemo(() => {
    const map: Record<CatalystType, number> = {
      type1_calendar: 0,
      type2_shock: 0,
      type3_policy_supply: 0,
      type4_order_filing: 0,
      type5_slow_variable: 0,
    };
    for (const c of catalysts) {
      if (map[c.catalystType] !== undefined) map[c.catalystType] += 1;
    }
    return map;
  }, [catalysts]);

  const filtered = useMemo(() => {
    return catalysts.filter((c) => {
      if (typeFilter !== 'all' && c.catalystType !== typeFilter) return false;
      if (statusFilter !== 'all' && c.status !== statusFilter) return false;
      return true;
    });
  }, [catalysts, typeFilter, statusFilter]);

  const updateCard = (
    cardId: string,
    patch: Partial<CatalystCard>,
    explicitLockToggle = false
  ) => {
    const next = catalysts.map((c) => {
      if (c.id !== cardId) return c;
      return {
        ...c,
        ...patch,
        editedBy: explicitLockToggle ? c.editedBy : 'user',
        manualLocked: explicitLockToggle ? Boolean(patch.manualLocked) : true,
      };
    });
    onChangeCatalysts(next);
  };

  const updateFrontRun = (
    cardId: string,
    patch: Partial<CatalystCard['frontRunAssessment']>
  ) => {
    const card = catalysts.find((c) => c.id === cardId);
    if (!card) return;
    updateCard(cardId, {
      frontRunAssessment: { ...card.frontRunAssessment, ...patch },
    });
  };

  const handleAddCard = () => {
    const created = createEmptyCatalystCard(t('新催化事件', 'New Catalyst Event'));
    if (typeFilter !== 'all') {
      created.catalystType = typeFilter;
    }
    onChangeCatalysts([created, ...catalysts]);
  };

  const handleDeleteCard = (cardId: string, title: string) => {
    if (
      !window.confirm(
        t(
          `确认删除催化卡「${title || '未命名催化'}」？`,
          `Delete catalyst card "${title || 'Untitled Catalyst'}"?`
        )
      )
    )
      return;
    onChangeCatalysts(catalysts.filter((c) => c.id !== cardId));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Filter & Action Toolbar */}
      <div className="istudio-sheet-nav">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <Flame size={15} color="var(--crimson)" />
          <div className="istudio-seg-group">
            <button
              type="button"
              className={`istudio-seg-btn ${typeFilter === 'all' ? 'istudio-seg-btn-active' : ''}`}
              onClick={() => setTypeFilter('all')}
            >
              {t('全部', 'All')} ({catalysts.length})
            </button>
            {ALL_CATALYST_TYPES.map((tp) => (
              <button
                key={tp}
                type="button"
                className={`istudio-seg-btn ${typeFilter === tp ? 'istudio-seg-btn-active' : ''}`}
                onClick={() => setTypeFilter(tp)}
              >
                {lang === 'en' ? CATALYST_TYPE_META[tp].shortEn : CATALYST_TYPE_META[tp].short} ({countsByType[tp]})
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
          <select
            className="istudio-select istudio-select-sm"
            style={{ width: 'auto' }}
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as 'all' | CatalystCard['status'])
            }
          >
            <option value="all">{t('全部状态', 'All Statuses')}</option>
            {(Object.keys(STATUS_LABELS) as Array<CatalystCard['status']>).map((st) => (
              <option key={st} value={st}>
                {t(STATUS_LABELS[st][0], STATUS_LABELS[st][1])}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="istudio-btn istudio-btn-xs istudio-btn-primary"
            onClick={handleAddCard}
          >
            <Plus size={12} /> {t('新增催化卡', 'New Catalyst')}
          </button>
        </div>
      </div>

      {/* Cards Grid */}
      {filtered.length === 0 ? (
        <div className="istudio-empty">
          <div style={{ fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4 }}>
            {catalysts.length === 0
              ? t('暂无五类催化立项卡', 'No 5-type catalyst cards yet')
              : t('当前筛选条件下无匹配催化卡', 'No catalyst cards match current filters')}
          </div>
          <div>
            {t(
              '可点击右上角「新增催化卡」手工建卡，或在顶部材料条切换「拆催化立项 / 全量双拆」自动抽取。',
              'Click "New Catalyst" above to add manually, or switch the ingestion bar to "Catalyst / Dual Extract" for AI extraction.'
            )}
          </div>
        </div>
      ) : (
        <div className="istudio-cat-grid">
          {filtered.map((card) => {
            const typeMeta = CATALYST_TYPE_META[card.catalystType] || CATALYST_TYPE_META.type1_calendar;
            const highSeeLightDie = card.frontRunAssessment.seeLightDieRisk === 'high';
            const missingAlternative = !card.alternativeExplanation.trim();
            const trackMismatch =
              card.recommendedTrack === 'S1_trend' &&
              (card.catalystType === 'type1_calendar' || card.catalystType === 'type2_shock');

            const isHighlighted =
              highlightTargetId === card.id ||
              (highlightTargetId === 'CATALYST_FRONT_RUN_DANGER' && highSeeLightDie) ||
              (highlightTargetId === 'MISSING_ALTERNATIVE_EXPLANATION' && missingAlternative) ||
              (highlightTargetId === 'TRACK_MISMATCH_GUARD' && trackMismatch);

            return (
              <article
                key={card.id}
                data-audit-target={card.id}
                data-istudio-target={card.id}
                className={`istudio-cat-card ${typeMeta.toneClass} ${
                  isHighlighted ? 'istudio-highlight-pulse' : ''
                }`}
              >
                {/* Card Header */}
                <div className="istudio-cat-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <input
                      className="istudio-input istudio-input-sm"
                      style={{ flex: '1 1 200px', fontWeight: 700 }}
                      value={card.title}
                      placeholder={t('催化事件标题', 'Catalyst event title')}
                      onChange={(e) => updateCard(card.id, { title: e.target.value })}
                    />

                    <button
                      type="button"
                      className={`istudio-lock-btn ${
                        card.manualLocked ? 'istudio-lock-btn-locked' : 'istudio-lock-btn-ai'
                      }`}
                      onClick={() =>
                        updateCard(card.id, { manualLocked: !card.manualLocked }, true)
                      }
                    >
                      {card.manualLocked ? <Lock size={10} /> : <Unlock size={10} />}
                      {card.manualLocked ? t('人工锁定', 'Manual Lock') : t('AI 初稿', 'AI Draft')}
                    </button>

                    <button
                      type="button"
                      className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-danger"
                      title={t('删除催化卡', 'Delete catalyst card')}
                      onClick={() => handleDeleteCard(card.id, card.title)}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>

                  {/* Type / Track / Grade / Status Row */}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    <select
                      className="istudio-select istudio-select-sm"
                      style={{ width: 'auto', fontWeight: 600 }}
                      value={card.catalystType}
                      onChange={(e) =>
                        updateCard(card.id, { catalystType: e.target.value as CatalystType })
                      }
                    >
                      {ALL_CATALYST_TYPES.map((tp) => (
                        <option key={tp} value={tp}>
                          {lang === 'en' ? CATALYST_TYPE_META[tp].labelEn : CATALYST_TYPE_META[tp].label}
                        </option>
                      ))}
                    </select>

                    <select
                      className="istudio-select istudio-select-sm"
                      style={{ width: 'auto' }}
                      value={card.recommendedTrack}
                      onChange={(e) =>
                        updateCard(card.id, {
                          recommendedTrack: e.target.value as CatalystCard['recommendedTrack'],
                        })
                      }
                    >
                      {(Object.keys(TRACK_LABELS) as Array<CatalystCard['recommendedTrack']>).map(
                        (tr) => (
                          <option key={tr} value={tr}>
                            {t(`轨道: ${TRACK_LABELS[tr][0]}`, `Track: ${TRACK_LABELS[tr][1]}`)}
                          </option>
                        )
                      )}
                    </select>

                    <select
                      className="istudio-select istudio-select-sm"
                      style={{ width: 'auto' }}
                      value={card.evidenceGrade}
                      onChange={(e) =>
                        updateCard(card.id, { evidenceGrade: e.target.value as EvidenceGrade })
                      }
                    >
                      <option value="">{t('未定级', 'Unrated')}</option>
                      <option value="A">{t('A级证据', 'Grade A')}</option>
                      <option value="B">{t('B级证据', 'Grade B')}</option>
                      <option value="C">{t('C级证据', 'Grade C')}</option>
                      <option value="D">{t('D级·待核', 'Grade D · Pending review')}</option>
                    </select>

                    <select
                      className="istudio-select istudio-select-sm"
                      style={{ width: 'auto' }}
                      value={card.status}
                      onChange={(e) =>
                        updateCard(card.id, {
                          status: e.target.value as CatalystCard['status'],
                        })
                      }
                    >
                      {(Object.keys(STATUS_LABELS) as Array<CatalystCard['status']>).map((st) => (
                        <option key={st} value={st}>
                          {t(STATUS_LABELS[st][0], STATUS_LABELS[st][1])}
                        </option>
                      ))}
                    </select>

                    {card.linkedLedgerId && (
                      <button
                        type="button"
                        className="istudio-badge istudio-badge-teal"
                        style={{ border: 'none', cursor: 'pointer' }}
                        onClick={() =>
                          onOpenEntity?.({
                            kind: 'ledger',
                            id: card.linkedLedgerId!,
                            label: card.title,
                          })
                        }
                      >
                        {t('台账', 'Ledger')} {card.linkedLedgerId} <ExternalLink size={10} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Card Body */}
                <div className="istudio-cat-body">
                  {/* Warning Banners */}
                  {highSeeLightDie && (
                    <div className="istudio-inline-warn">
                      <ShieldAlert size={13} />
                      <span>
                        {t(
                          '高见光死风险（seeLightDieRisk = high）：前置抢跑或卖方极度拥挤，严防兑现日反向派发！',
                          'High "sell-the-news" risk (seeLightDieRisk = high): heavy front-running or sell-side crowding — watch for event-day distribution!'
                        )}
                      </span>
                    </div>
                  )}

                  {missingAlternative && (
                    <div className="istudio-inline-caution">
                      <AlertTriangle size={13} />
                      <span>
                        {t(
                          '缺少反方/替代解释：买方风控要求必须写明“若市场不认账或仅为一次性噪声”的替代假设！',
                          'Missing bear/alternative explanation: buy-side risk discipline requires stating the bear case or one-off noise hypothesis.'
                        )}
                      </span>
                    </div>
                  )}

                  {trackMismatch && (
                    <div className="istudio-inline-caution">
                      <AlertTriangle size={13} />
                      <span>
                        {t(
                          '轨道护栏提醒：一类日历/二类冲击事件通常适配 S4 催化博弈，划入 S1 趋势主线需额外验证基本面持续性。',
                          'Track Guard: Type 1 calendar / Type 2 shock events typically fit S4 Catalyst Trade; S1 Trend requires proving fundamental durability.'
                        )}
                      </span>
                    </div>
                  )}

                  {/* Event Summary */}
                  <div>
                    <div className="istudio-field-label">{t('事件摘要', 'Event Summary')}</div>
                    <textarea
                      className="istudio-textarea"
                      rows={2}
                      value={card.eventSummary}
                      placeholder={t(
                        '客观描述催化事件本身（时间、主体、量化规模）...',
                        'Objectively describe the catalyst event (timing, actors, quantified scale)...'
                      )}
                      onChange={(e) => updateCard(card.id, { eventSummary: e.target.value })}
                    />
                  </div>

                  {/* Source + Expiry */}
                  <div className="istudio-form-grid-2">
                    <div>
                      <div className="istudio-field-label">{t('出处 / 链接 / 公告索引', 'Source / URL / Filing Ref')}</div>
                      <input
                        className="istudio-input istudio-input-sm"
                        value={card.sourceUrlOrRef}
                        placeholder={t('公告号 / 研报出处 / 官方URL', 'Filing ID / Report source / Official URL')}
                        onChange={(e) => updateCard(card.id, { sourceUrlOrRef: e.target.value })}
                      />
                    </div>
                    <div>
                      <div className="istudio-field-label">{t('失效/兑现窗口期', 'Expiry / Realization Window')}</div>
                      <input
                        className="istudio-input istudio-input-sm"
                        value={card.expiryWindow}
                        placeholder={t(
                          '例：2026-12-15 发布会后 3 个交易日内',
                          'e.g. Within 3 trading days after 2026-12-15 launch'
                        )}
                        onChange={(e) => updateCard(card.id, { expiryWindow: e.target.value })}
                      />
                    </div>
                  </div>

                  {/* Front-Run Assessment Strip */}
                  <div>
                    <div className="istudio-field-label">
                      <span>{t('抢跑度与见光死评估（Front-Run Assessment）', 'Front-Run & Sell-the-News Assessment')}</span>
                    </div>
                    <div className="istudio-frontrun-box">
                      <div>
                        <div className="istudio-field-label">{t('前20日涨幅 %', 'Pre-20D Return %')}</div>
                        <input
                          type="number"
                          step="0.5"
                          className="istudio-input istudio-input-sm istudio-mono"
                          placeholder={t('待补', 'TBD')}
                          value={
                            card.frontRunAssessment.pre20dReturnPct === null ||
                            card.frontRunAssessment.pre20dReturnPct === undefined
                              ? ''
                              : String(card.frontRunAssessment.pre20dReturnPct)
                          }
                          onChange={(e) =>
                            updateFrontRun(card.id, {
                              pre20dReturnPct: parseNullableNumberInput(e.target.value),
                            })
                          }
                        />
                      </div>

                      <div>
                        <div className="istudio-field-label">{t('卖方拥挤度', 'Sell-Side Crowding')}</div>
                        <select
                          className="istudio-select istudio-select-sm"
                          value={card.frontRunAssessment.sellSideCrowding}
                          onChange={(e) =>
                            updateFrontRun(card.id, {
                              sellSideCrowding: e.target.value as 'low' | 'medium' | 'high',
                            })
                          }
                        >
                          <option value="low">{t('低（无人覆盖）', 'Low (Under-covered)')}</option>
                          <option value="medium">{t('中（温和关注）', 'Medium (Moderate)')}</option>
                          <option value="high">{t('高（一致预期拥挤）', 'High (Crowded Consensus)')}</option>
                        </select>
                      </div>

                      <div>
                        <div className="istudio-field-label">{t('定价坐标轴', 'Pricing Axis')}</div>
                        <select
                          className="istudio-select istudio-select-sm"
                          value={card.frontRunAssessment.priceAxis}
                          onChange={(e) =>
                            updateFrontRun(card.id, {
                              priceAxis: e.target.value as 'axis_1_2' | 'axis_2_3' | 'unknown',
                            })
                          }
                        >
                          <option value="axis_1_2">{t('①-② 左侧价值', '①-② Left-Side Value')}</option>
                          <option value="axis_2_3">{t('②-③ 右侧交易', '②-③ Right-Side Trading')}</option>
                          <option value="unknown">{t('待定', 'Unassessed')}</option>
                        </select>
                      </div>

                      <div>
                        <div className="istudio-field-label">{t('见光死风险', 'Sell-the-News Risk')}</div>
                        <select
                          className="istudio-select istudio-select-sm"
                          value={card.frontRunAssessment.seeLightDieRisk}
                          style={
                            highSeeLightDie
                              ? {
                                  borderColor: 'var(--crimson)',
                                  color: 'var(--crimson)',
                                  fontWeight: 700,
                                }
                              : undefined
                          }
                          onChange={(e) =>
                            updateFrontRun(card.id, {
                              seeLightDieRisk: e.target.value as 'low' | 'medium' | 'high',
                            })
                          }
                        >
                          <option value="low">{t('低风险', 'Low Risk')}</option>
                          <option value="medium">{t('中风险', 'Medium Risk')}</option>
                          <option value="high">{t('高风险（慎防兑现跌）', 'High Risk (Sell-the-News)')}</option>
                        </select>
                      </div>
                    </div>
                  </div>

                  {/* Beneficiary Ranking */}
                  <div>
                    <div className="istudio-field-label">{t('受益排序与弹性标的', 'Beneficiary Ranking & Elasticity')}</div>
                    <input
                      className="istudio-input istudio-input-sm"
                      value={card.beneficiaryRanking}
                      placeholder={t(
                        '例：1) 龙头A（直供份额60%）> 2) 弹性B（低估值补涨）',
                        'e.g. 1) Leader A (60% direct share) > 2) Beta B (catch-up valuation)'
                      )}
                      onChange={(e) => updateCard(card.id, { beneficiaryRanking: e.target.value })}
                    />
                  </div>

                  {/* Main Thesis & Alternative Explanation */}
                  <div className="istudio-form-grid-2">
                    <div>
                      <div className="istudio-field-label">{t('核心主逻辑（Main Thesis）', 'Main Thesis')}</div>
                      <textarea
                        className="istudio-textarea"
                        rows={2}
                        value={card.mainThesis}
                        placeholder={t(
                          '为什么该催化会引发盈利预测上修或估值锚重定价？',
                          'Why will this catalyst drive EPS revisions or valuation re-rating?'
                        )}
                        onChange={(e) => updateCard(card.id, { mainThesis: e.target.value })}
                      />
                    </div>
                    <div>
                      <div className="istudio-field-label">
                        <span>{t('反方 / 替代解释（必填风控）', 'Bear / Alternative Case (Required)')}</span>
                        {missingAlternative && (
                          <span style={{ color: 'var(--crimson)' }}>{t('必填', 'Required')}</span>
                        )}
                      </div>
                      <textarea
                        className="istudio-textarea"
                        rows={2}
                        value={card.alternativeExplanation}
                        style={missingAlternative ? { borderColor: 'var(--amber)' } : undefined}
                        placeholder={t(
                          '若市场将其解读为一次性脉冲/早已定价/被竞争对手抵消，会如何演绎？',
                          'What if the market treats it as one-off noise, priced-in, or offset by peers?'
                        )}
                        onChange={(e) =>
                          updateCard(card.id, { alternativeExplanation: e.target.value })
                        }
                      />
                    </div>
                  </div>

                  {/* Veto Trigger */}
                  <div>
                    <div className="istudio-field-label">{t('证伪退出触发条件（Veto Trigger）', 'Falsification / Veto Trigger')}</div>
                    <input
                      className="istudio-input istudio-input-sm"
                      value={card.vetoTrigger}
                      placeholder={t(
                        '例：落地订单低于 XX 亿，或催化日放量滞涨跌破 10 日线即无条件撤退',
                        'e.g. Orders below threshold, or high-volume stall breaking 10DMA on event day -> exit'
                      )}
                      onChange={(e) => updateCard(card.id, { vetoTrigger: e.target.value })}
                    />
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
