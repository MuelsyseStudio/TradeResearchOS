import React from 'react';
import { Calculator, RefreshCw } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { CatalystValuationEstimateResult, CatalystValuationModelType } from '../../types';
import { EVENING_THEME, VALUATION_MODEL_META } from './intelHubHelpers';

export interface CatalystValuationDrawerProps {
  calcContainerRef: React.RefObject<HTMLDivElement | null>;
  calcModelType: CatalystValuationModelType;
  calcStockName: string;
  calcStockCode: string;
  calcBaseCapYi: number;
  calcParams: Record<string, number>;
  calcDisclosedFacts: string[];
  newFactInput: string;
  calcEstimate: CatalystValuationEstimateResult | null;
  calcLoading: boolean;
  calcError: string | null;
  onSwitchCalcModel: (nextModel: CatalystValuationModelType) => void;
  onChangeStockName: (val: string) => void;
  onChangeStockCode: (val: string) => void;
  onChangeBaseCapYi: (val: number) => void;
  onUpdateParam: (key: string, val: number) => void;
  onChangeNewFactInput: (val: string) => void;
  onAddDisclosedFact: () => void;
  onRecompute: () => void;
}

export const CatalystValuationDrawer: React.FC<CatalystValuationDrawerProps> = ({
  calcContainerRef,
  calcModelType,
  calcStockName,
  calcStockCode,
  calcBaseCapYi,
  calcParams,
  calcDisclosedFacts,
  newFactInput,
  calcEstimate,
  calcLoading,
  calcError,
  onSwitchCalcModel,
  onChangeStockName,
  onChangeStockCode,
  onChangeBaseCapYi,
  onUpdateParam,
  onChangeNewFactInput,
  onAddDisclosedFact,
  onRecompute,
}) => {
  const { t, pctColor, formatYi } = useI18n();
  const activeMeta = VALUATION_MODEL_META[calcModelType];

  const fmtPctSigned = (v: number | null | undefined) =>
    v == null || !Number.isFinite(Number(v)) ? '--' : `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(2)}%`;

  const fmtDeltaYi = (v: number | null | undefined) => {
    if (v == null || !Number.isFinite(Number(v))) return '--';
    const num = Number(v);
    const sign = num > 0 ? '+' : '';
    return `${sign}${formatYi(num)}`;
  };

  const renderSliderRows = (
    rows: { key: string; label: string; min: number; max: number; step: number; isPct?: boolean; highlightRisk?: boolean }[]
  ) =>
    rows.map((ctrl) => {
      const rawVal = calcParams[ctrl.key] ?? activeMeta.defaultParams[ctrl.key];
      return (
        <div
          key={ctrl.key}
          style={{ display: 'grid', gridTemplateColumns: '190px 1fr 78px', gap: 8, alignItems: 'center', fontSize: 12 }}
        >
          <span style={{ color: ctrl.highlightRisk ? EVENING_THEME.crimson : EVENING_THEME.sub }}>{ctrl.label}</span>
          <input
            type="range"
            min={ctrl.min}
            max={ctrl.max}
            step={ctrl.step}
            value={rawVal}
            onChange={(e) => onUpdateParam(ctrl.key, Number(e.target.value))}
            style={{ accentColor: EVENING_THEME.gold }}
          />
          <input
            type="number"
            className="mono"
            step={ctrl.isPct ? 1 : ctrl.step}
            value={ctrl.isPct ? Number((rawVal * 100).toFixed(1)) : rawVal}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n)) onUpdateParam(ctrl.key, ctrl.isPct ? n / 100 : n);
            }}
            style={{
              background: EVENING_THEME.bg,
              border: `1px solid ${EVENING_THEME.borderStrong}`,
              borderRadius: 4,
              color: EVENING_THEME.text,
              padding: '3px 6px',
              fontSize: 12,
              textAlign: 'right',
            }}
          />
        </div>
      );
    });

  return (
    <div
      ref={calcContainerRef}
      id="evening-valuation-calculator"
      style={{
        background: EVENING_THEME.card,
        border: `1px solid ${EVENING_THEME.goldBorder}`,
        borderRadius: 10,
        padding: '16px 18px',
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Calculator size={16} color={EVENING_THEME.gold} />
          <strong style={{ fontSize: 14.5, color: EVENING_THEME.gold }}>
            {t(
              '交互式 · 四类分型三情景增量市值计算器（确定性算术 · 零 LLM 心算）',
              'Interactive · 4-Archetype 3-Scenario Incremental Cap Calculator (Deterministic · Zero LLM Math)'
            )}
          </strong>
        </div>
        <button
          type="button"
          disabled={calcLoading}
          onClick={onRecompute}
          style={{
            background: EVENING_THEME.cardAlt,
            color: EVENING_THEME.text,
            border: `1px solid ${EVENING_THEME.borderStrong}`,
            borderRadius: 5,
            padding: '4px 10px',
            fontSize: 11.5,
            cursor: calcLoading ? 'wait' : 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
          }}
        >
          <RefreshCw size={12} className={calcLoading ? 'spin' : ''} />
          {calcLoading ? t('重算中...', 'Recalculating...') : t('立即重算', 'Recalculate')}
        </button>
      </div>

      {/* 四类模型分型切换栏 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 8 }}>
        {(Object.keys(VALUATION_MODEL_META) as CatalystValuationModelType[]).map((mKey) => {
          const active = calcModelType === mKey;
          const mDef = VALUATION_MODEL_META[mKey];
          return (
            <button
              key={mKey}
              type="button"
              onClick={() => onSwitchCalcModel(mKey)}
              style={{
                textAlign: 'left',
                padding: '8px 11px',
                borderRadius: 7,
                cursor: 'pointer',
                background: active ? EVENING_THEME.goldSoft : EVENING_THEME.cardAlt,
                border: `1px solid ${active ? EVENING_THEME.gold : EVENING_THEME.border}`,
                color: active ? EVENING_THEME.gold : EVENING_THEME.text,
              }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 700 }}>{t(mDef.labelZh, mDef.labelEn)}</div>
              <div className="mono" style={{ fontSize: 10.5, color: EVENING_THEME.muted, marginTop: 2 }}>
                {mKey}
              </div>
            </button>
          );
        })}
      </div>

      {/* 算式与防呆说明条 */}
      <div
        style={{
          padding: '8px 12px',
          borderRadius: 6,
          background: EVENING_THEME.surfaceInset,
          border: `1px solid ${EVENING_THEME.border}`,
          display: 'flex',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
          fontSize: 12,
        }}
      >
        <div>
          <span style={{ color: EVENING_THEME.muted }}>{t('确定性公式：', 'Deterministic Formula: ')}</span>
          <span className="mono" style={{ color: EVENING_THEME.gold, fontWeight: 600 }}>
            {t(activeMeta.formulaZh, activeMeta.formulaEn)}
          </span>
        </div>
        <div style={{ color: EVENING_THEME.crimson, fontSize: 11.5 }}>
          {t('防呆：', 'Guardrail: ')}
          {t(activeMeta.guardrailZh, activeMeta.guardrailEn)}
        </div>
      </div>

      {/* 参数调节区（左）+ 三情景输出（右） */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.15fr) minmax(0, 1fr)', gap: 14 }}>
        {/* 左侧：标的基础信息 + 拖动滑块与数字输入 */}
        <div
          style={{
            background: EVENING_THEME.cardAlt,
            border: `1px solid ${EVENING_THEME.border}`,
            borderRadius: 8,
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 110px 150px', gap: 8 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: EVENING_THEME.sub }}>
              <span>{t('标的名称', 'Security Name')}</span>
              <input
                type="text"
                value={calcStockName}
                onChange={(e) => onChangeStockName(e.target.value)}
                style={{
                  background: EVENING_THEME.bg,
                  border: `1px solid ${EVENING_THEME.borderStrong}`,
                  borderRadius: 5,
                  color: EVENING_THEME.text,
                  padding: '5px 8px',
                  fontSize: 12,
                }}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: EVENING_THEME.sub }}>
              <span>{t('证券代码', 'Ticker Code')}</span>
              <input
                type="text"
                className="mono"
                placeholder="688xxx"
                value={calcStockCode}
                onChange={(e) => onChangeStockCode(e.target.value)}
                style={{
                  background: EVENING_THEME.bg,
                  border: `1px solid ${EVENING_THEME.borderStrong}`,
                  borderRadius: 5,
                  color: EVENING_THEME.text,
                  padding: '5px 8px',
                  fontSize: 12,
                }}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: EVENING_THEME.gold }}>
              <span>{t('基准收盘总市值 (亿元)', 'Base Market Cap (100M CNY)')}</span>
              <input
                type="number"
                step="1"
                min="0"
                className="mono"
                value={calcBaseCapYi}
                onChange={(e) => onChangeBaseCapYi(Number(e.target.value))}
                style={{
                  background: EVENING_THEME.bg,
                  border: `1px solid ${EVENING_THEME.goldBorder}`,
                  borderRadius: 5,
                  color: EVENING_THEME.gold,
                  fontWeight: 700,
                  padding: '5px 8px',
                  fontSize: 12,
                }}
              />
            </label>
          </div>

          {/* 动态分型参数滑块组 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            {calcModelType === 'order_capacity' &&
              renderSliderRows([
                { key: 'incrementalRevenueYi', label: t('增量营收 (亿元)', 'Incremental Revenue (100M)'), min: 0.5, max: 200, step: 0.5 },
                { key: 'netMargin', label: t('预期净利率 (%)', 'Expected Net Margin (%)'), min: 0.02, max: 0.6, step: 0.01, isPct: true },
                { key: 'equityRatio', label: t('权益比例 (%)', 'Equity Stake (%)'), min: 0.1, max: 1.0, step: 0.05, isPct: true },
                { key: 'targetPE', label: t('目标 PE (倍)', 'Target PE (x)'), min: 5, max: 100, step: 1 },
                {
                  key: 'uncertaintyDiscount',
                  label: t('不确定性折减系数 (20%–50%)', 'Uncertainty Haircut (20%–50%)'),
                  min: 0.2,
                  max: 0.5,
                  step: 0.01,
                  isPct: true,
                },
              ])}

            {calcModelType === 'cash_ma' &&
              renderSliderRows([
                { key: 'targetNetProfitYi', label: t('标的年净利润 (亿元)', 'Target Annual Net Profit (100M)'), min: 0.1, max: 50, step: 0.1 },
                { key: 'acquireRatio', label: t('收购股权比例 (%)', 'Acquired Stake (%)'), min: 0.1, max: 1.0, step: 0.05, isPct: true },
                { key: 'targetPE', label: t('给予 PE (倍)', 'Assigned PE (x)'), min: 5, max: 80, step: 1 },
                {
                  key: 'cashConsiderationYi',
                  label: t('现金收购对价 (亿元 · 必扣)', 'Cash Consideration (100M · Deducted)'),
                  min: 0,
                  max: 200,
                  step: 0.5,
                  highlightRisk: true,
                },
              ])}

            {calcModelType === 'one_off_gain' && (
              <>
                {renderSliderRows([
                  { key: 'oneOffNetProfitYi', label: t('一次性税后净收益 (亿元)', 'One-Off After-Tax Gain (100M)'), min: 0.1, max: 50, step: 0.1 },
                  { key: 'realizationDiscount', label: t('兑现折减系数 (%)', 'Realization Haircut (%)'), min: 0, max: 0.5, step: 0.01, isPct: true },
                ])}
                <div
                  className="mono"
                  style={{
                    padding: '6px 9px',
                    borderRadius: 5,
                    background: EVENING_THEME.crimsonSoft,
                    border: `1px solid ${EVENING_THEME.crimsonBorder}`,
                    color: EVENING_THEME.crimson,
                    fontSize: 11.5,
                  }}
                >
                  {t('倍率已硬锁为 1.0×（严禁乘以持续经营 PE）', 'Multiple hard-locked at 1.0× (never multiply by recurring PE)')}
                </div>
              </>
            )}

            {calcModelType === 'valuation_stress' &&
              renderSliderRows([
                { key: 'stressedProfitYi', label: t('压力情景净利润 (亿元)', 'Stressed Net Profit (100M)'), min: 0.05, max: 50, step: 0.1 },
                { key: 'conservativePE', label: t('保守回归 PE (倍)', 'Conservative Reversion PE (x)'), min: 5, max: 60, step: 1 },
              ])}
          </div>
        </div>

        {/* 右侧：三情景实时测算结果卡片 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {calcError && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 6,
                background: EVENING_THEME.crimsonSoft,
                border: `1px solid ${EVENING_THEME.crimson}`,
                color: EVENING_THEME.crimson,
                fontSize: 12,
              }}
            >
              {t('计算器提示：', 'Calculator Notice: ')}
              {calcError}
            </div>
          )}

          {(calcEstimate?.capVerified === false || calcEstimate?.capStatus === 'degraded_unverified') && (
            <div
              style={{
                padding: '7px 10px',
                borderRadius: 6,
                background: EVENING_THEME.goldSoft,
                border: `1px solid ${EVENING_THEME.gold}`,
                color: EVENING_THEME.gold,
                fontSize: 11.5,
                fontWeight: 600,
              }}
            >
              {t(
                '⚠ 基准总市值未通过市值合约核验（fail-closed）：已自动隐藏相对市值弹性百分比，仅保留绝对增量市值（亿元）。',
                '⚠ Base market cap failed contract verification (fail-closed): relative elasticity % hidden; showing absolute incremental cap only.'
              )}
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
            {(
              [
                ['pessimistic', t('悲观情景', 'Bear Case'), EVENING_THEME.sub],
                ['neutral', t('中性情景', 'Base Case'), EVENING_THEME.gold],
                ['optimistic', t('乐观情景', 'Bull Case'), EVENING_THEME.navy],
              ] as const
            ).map(([sKey, sLabel, titleColor]) => {
              const sc = calcEstimate?.scenarios?.[sKey];
              const capYi = sc?.deltaCapYi;
              const capPct = sc?.deltaCapPct;
              const formulaDisplay = sc?.formulaDetail || sc?.formulaText;
              return (
                <div
                  key={sKey}
                  style={{
                    padding: '11px 12px',
                    borderRadius: 8,
                    background: EVENING_THEME.bg,
                    border: `1px solid ${sKey === 'neutral' ? EVENING_THEME.gold : EVENING_THEME.borderStrong}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <div style={{ fontSize: 11.5, fontWeight: 700, color: titleColor }}>{sc?.label || sLabel}</div>
                  <div
                    className="mono"
                    style={{
                      fontSize: 19,
                      fontWeight: 800,
                      color: pctColor(capYi),
                    }}
                  >
                    {fmtDeltaYi(capYi)}
                  </div>
                  <div className="mono" style={{ fontSize: 12.5, fontWeight: 700, color: pctColor(capPct) }}>
                    {calcEstimate?.capVerified === false || calcEstimate?.capStatus === 'degraded_unverified'
                      ? t('未核验·禁显%', 'Unverified · % hidden')
                      : fmtPctSigned(capPct)}
                  </div>
                  {formulaDisplay && (
                    <div className="mono" style={{ fontSize: 10, color: EVENING_THEME.muted, lineHeight: 1.35, marginTop: 2 }}>
                      {formulaDisplay}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* 公告事实 vs 研究假设 清晰双栏隔离 */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, fontSize: 11.5 }}>
            <div
              style={{
                padding: '9px 11px',
                borderRadius: 7,
                background: EVENING_THEME.surfaceInset,
                border: `1px solid ${EVENING_THEME.borderStrong}`,
              }}
            >
              <div style={{ fontWeight: 800, color: EVENING_THEME.navy, marginBottom: 5 }}>
                {t('公告事实（Disclosed Facts）', 'Disclosed Facts')}
              </div>
              <ul style={{ margin: 0, paddingLeft: 15, color: EVENING_THEME.text, lineHeight: 1.5 }}>
                {(calcEstimate?.disclosedFacts?.length
                  ? calcEstimate.disclosedFacts.map((f) =>
                      typeof f === 'string' ? f : [f.label, f.value, f.ref ? `[${f.ref}]` : ''].filter(Boolean).join('：')
                    )
                  : calcDisclosedFacts
                ).map((f, i) => (
                  <li key={i}>{f}</li>
                ))}
              </ul>
              <div style={{ display: 'flex', gap: 4, marginTop: 6 }}>
                <input
                  type="text"
                  value={newFactInput}
                  onChange={(e) => onChangeNewFactInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') onAddDisclosedFact();
                  }}
                  placeholder={t('追加公告原文事实...', 'Append filing fact...')}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    background: EVENING_THEME.card,
                    border: `1px solid ${EVENING_THEME.border}`,
                    borderRadius: 4,
                    color: EVENING_THEME.text,
                    padding: '3px 6px',
                    fontSize: 11,
                  }}
                />
                <button
                  type="button"
                  onClick={onAddDisclosedFact}
                  style={{
                    background: EVENING_THEME.cardAlt,
                    color: EVENING_THEME.navy,
                    border: `1px solid ${EVENING_THEME.borderStrong}`,
                    borderRadius: 4,
                    padding: '3px 7px',
                    fontSize: 11,
                    cursor: 'pointer',
                  }}
                >
                  +
                </button>
              </div>
            </div>

            <div
              style={{
                padding: '9px 11px',
                borderRadius: 7,
                background: EVENING_THEME.goldSoft,
                border: `1px solid ${EVENING_THEME.goldBorder}`,
              }}
            >
              <div style={{ fontWeight: 800, color: EVENING_THEME.gold, marginBottom: 5 }}>
                {t('研究假设与风控防呆（Assumptions）', 'Assumptions & Risk Guardrails')}
              </div>
              <ul style={{ margin: 0, paddingLeft: 15, color: EVENING_THEME.sub, lineHeight: 1.5 }}>
                {(calcEstimate?.assumptions || []).map((a: any, i: number) => {
                  if (typeof a === 'string') return <li key={`a-${i}`}>{a}</li>;
                  const triple =
                    a.pessimistic !== undefined || a.neutral !== undefined || a.optimistic !== undefined
                      ? `${a.pessimistic ?? '-'} / ${a.neutral ?? '-'} / ${a.optimistic ?? '-'}${a.unit || ''}`
                      : a.value ?? '';
                  return (
                    <li key={`a-${i}`}>
                      {[a.label, triple].filter(Boolean).join('：')}
                      {a.note ? `（${a.note}）` : ''}
                    </li>
                  );
                })}
                {(calcEstimate?.guardrails || calcEstimate?.riskGuardrails || []).map((g: string, i: number) => (
                  <li key={`g-${i}`} style={{ color: EVENING_THEME.crimson }}>
                    {g}
                  </li>
                ))}
                {(calcEstimate?.warnings || []).map((w: string, i: number) => (
                  <li key={`w-${i}`} style={{ color: EVENING_THEME.gold }}>
                    ⚠ {w}
                  </li>
                ))}
                {!(calcEstimate?.assumptions?.length || calcEstimate?.guardrails?.length || calcEstimate?.riskGuardrails?.length) && (
                  <li>
                    {t(
                      '上方滑块参数均属研究假设，与左侧公告原文事实严格分离；仅供内部情景推演，不构成目标价或买卖建议。',
                      'Slider inputs represent research assumptions strictly separated from disclosed facts; for internal scenario modeling only, not investment advice.'
                    )}
                  </li>
                )}
              </ul>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
