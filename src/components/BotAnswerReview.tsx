import React from 'react';
import type { EntityRef, SlimeBotMessage } from '../types';
import { useI18n } from '../i18n';
import { CardLinkText } from './CardLinkText';
import { useSlimeBotCore } from '../contexts/SlimeBotContext';

export const BotChatProgress: React.FC<{ name: string }> = ({ name }) => {
  const { t } = useI18n();
  const { chatPhase } = useSlimeBotCore();
  const [start] = React.useState(Date.now);
  const [seconds, setSeconds] = React.useState(0);
  React.useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [start]);
  const labels = {
    draft: t('正在分析问题', 'Analyzing the question'),
    evidence: t('正在核对工具返回的材料', 'Reading retrieved evidence'),
    crosscheck: t('正在另查反例与适用条件', 'Checking exceptions and counterexamples'),
    review: t('正在复核关键判断和反证', 'Checking claims and counterevidence'),
    lookup: t('正在补查缺失的依据', 'Looking for missing evidence'),
    repair: t('正在重新校对答复与引文', 'Rechecking the answer and citations'),
  };
  return <span><span role="status">{name} · {(chatPhase && labels[chatPhase]) || t('正在处理', 'Working')}</span>
    <span className="mono" aria-hidden="true"> · {seconds}{t(' 秒', 's')}</span>
  </span>;
};

type Props = {
  message: SlimeBotMessage;
  onOpenEntity?: (ref: EntityRef) => void;
};
const kindNames = { 结论: 'Conclusion', 依据: 'Basis', 反证: 'Challenge', 推断: 'Inference', 计算: 'Calculation', 待核: 'Open point' };

// The message can be the last row of either chat. Only move the thread, never the research page.
function revealChecks(event: React.SyntheticEvent<HTMLDetailsElement>) {
  const details = event.currentTarget;
  if (!details.open) return;
  requestAnimationFrame(() => {
    if (!details.open || !details.isConnected) return;
    const thread = details.closest<HTMLElement>('[data-chat-thread]');
    const body = details.querySelector<HTMLElement>('[role="region"]');
    if (!thread || !body) return;
    const headerHeight = details.querySelector('summary')?.offsetHeight ?? 0;
    body.style.maxHeight = `min(34vh, 280px, ${Math.max(64, thread.clientHeight - headerHeight - 20)}px)`;
    const parent = thread.getBoundingClientRect();
    const box = details.getBoundingClientRect();
    const delta = box.top < parent.top ? box.top - parent.top - 4 :
      Math.max(0, box.bottom - parent.bottom + 4);
    if (delta) thread.scrollBy({ top: delta, behavior: 'instant' });
  });
}

export const BotAnswerReview: React.FC<Props> = ({ message, onOpenEntity }) => {
  const { t } = useI18n();
  const review = message.answerReview;
  if (!review || review.version !== 1 || review.status !== 'checked' || !review.checks?.length) return null;
  const { checks, elapsedMs, additions, tests, crosscheck, opposition } = review;
  const runtimeLabel = (runtime: SlimeBotMessage['codexRuntime']) => runtime
    ? [runtime.model, runtime.reasoningEffort || t('强度未知', 'unknown effort'), 'CLI ' + runtime.version].join(' · ')
    : t('未读到运行版本', 'Runtime not recorded');
  const quotes = checks.flatMap(c => c.refs).filter(r => r.from !== 'question');
  const labels = new Set(quotes.map(q => q.label));
  const challenges = checks.filter(c => c.kind === '反证').length;
  const seconds = Math.ceil(elapsedMs / 1000);
  const title = labels.size ? t('引文定位', 'Cited locations') + ' ' + labels.size : t('仅引题设', 'Only the question cited');
  const extraLines = new Set(quotes.filter(q => q.from === 'review' && q.index === 0).map(q => q.textHash)).size;

  return (
    <details aria-label={t('答前核验记录', 'Answer checks')} onToggle={revealChecks} style={{
      width: '100%', maxWidth: '96%', minWidth: 0, alignSelf: 'flex-start',
      fontSize: 11.5, lineHeight: 1.6, color: 'var(--text-muted)', overflowWrap: 'anywhere',
    }}>
      <summary style={{ cursor: 'pointer', padding: '3px 0' }}>
        <strong style={{ color: 'var(--text)' }}>{t('答前核验', 'Answer checks')}</strong>
        {' · '}{title}{' · '}{t('反证', 'Challenges')} {challenges}
        {crosscheck && crosscheck.delivered > 0 && <> · {t('另查', 'Extra passages')} {crosscheck.delivered}</>}
        {additions.length > 0 && <> · {t('补查', 'Lookups')} {additions.length}</>}
        {review.extracts && <> · {t('核对摘录', 'Extracts read')} {review.extracts.count}</>}
        {' · '}{seconds}{t(' 秒', 's')}
      </summary>
      <div style={{
        background: 'var(--bg-soft)', border: '1px solid var(--border)', borderRadius: 6,
        padding: '8px 10px', margin: '2px 0', maxHeight: 'min(34vh, 280px)', overflowY: 'auto',
      }} tabIndex={0} role="region" aria-label={t('分段引文', 'Evidence by paragraph')}>
        <div>
          {t('短引保留答题时的原文。核对出处后，仍需判断事实和推断是否成立。',
            'These excerpts preserve the text used for this answer. A matching quote only confirms its location.')}
          {quotes.some(q => q.id) && onOpenEntity && t(' 点卡号查看当前版本。', ' Open a card to see its current version.')}
        </div>
        {opposition && <div style={{ marginTop: 6, borderLeft: '2px solid var(--amber)', paddingLeft: 8 }}>
          <strong style={{ color: 'var(--text)' }}>{t('独立审题', 'Independent reading')}</strong>
          {' · '}{runtimeLabel(opposition.codexRuntime)}
          {opposition.status !== 'ready' ?
            <div>{t('未取得有效的独立质疑。本次仅完成常规复核。', 'No independent challenge was available. Only the standard review ran.')}</div> :
            <div>{t('另一次调用只看了你的问题。下列对照摘自最终回答，不能算多了一份证据。',
              'A separate call saw only your question. These contrasts come from the final answer and supply no new evidence.')}</div>}
          {Boolean(opposition.filtered) && <div>{t('已从审题问题中筛除可疑数字或事实预设。', 'Potentially unsupported figures or presuppositions were filtered from the independent test.')}</div>}
          {opposition.coverage.map(item => {
            const test = item.test > 0 && tests?.[item.test - 1];
            return <div key={item.probe} style={{ marginTop: 5 }}>
              <strong style={{ color: 'var(--text)' }}>“{item.anchor}”</strong>
              {test ? <>
                {' · '}{t(`第 ${test.claim} 段，反查第 ${test.against} 段`, `Claim ${test.claim}, challenge ${test.against}`)}
                <div>{item.yes} ↔ {item.no}</div>
              </> : <div>{t('未采纳的边界', 'Limit on this check')} · {item.yes}</div>}
            </div>;
          })}
        </div>}
        {review.draftModel && <div style={{ marginTop: 4 }}>
          <div>{t('初答', 'Draft')} · {runtimeLabel(review.draftModel.codexRuntime)}</div>
          {review.rounds.map((round, i) => <div key={i}>
            {t('复核', 'Review')} {i + 1} · {runtimeLabel(round.codexRuntime)}
          </div>)}
        </div>}
        {crosscheck && crosscheck.requests > 0 && <div style={{ marginTop: 4 }}>
          {t(`另查反证和适用条件，送核 ${crosscheck.delivered} 段，引用 ${extraLines} 段。`,
            `Extra checks on limitations and counterevidence yielded ${crosscheck.delivered} passages, ${extraLines} cited.`)}
          {crosscheck.unresolved > 0 && t(` 另有 ${crosscheck.unresolved} 项关联材料未展开。`,
            ` ${crosscheck.unresolved} linked items remain unread.`)}
        </div>}
        {review.extracts && <div style={{ marginTop: 6 }} title={review.extracts.digest}>
          <strong>{t('原件对照', 'Reference extracts')}</strong>
          <div>{t('摘录只用于核对原文。相同来源组不能重复计作独立验证。', 'Extracts check wording only. Count each source group once.')}</div>
        </div>}
        {!!review.sourceOverlap?.length && <div style={{ marginTop: 6 }}>
          <strong>{t('来源可能重合', 'Possible source overlap')}</strong>
          {review.sourceOverlap.map((group, i) => <div key={i}>{group.ids.join('、')} · {group.kind}</div>)}
        </div>}
        {checks.map((check, index) => (
          <div key={index} style={{ marginTop: 6, paddingTop: 5, borderTop: '1px solid var(--border)' }}>
            <strong style={{ color: 'var(--text)' }}>
              {index + 1} · {t(check.kind, kindNames[check.kind])}
            </strong>
            {tests?.filter(test => test.against === index + 1).map(test => (
              <div key={test.claim} style={{ margin: '4px 0', paddingLeft: 8, borderLeft: '2px solid var(--amber)' }}>
                {t(`检验第 ${test.claim} 段`, `Tests paragraph ${test.claim}`)} · {test.mode} · {test.pivot}
              </div>
            ))}
            {check.refs.map((ref, n) => (
              <div key={n} style={{ margin: '3px 0', whiteSpace: 'pre-wrap' }}>
                {ref.from === 'question' ? t('题设', 'Question') :
                  ref.id ? <CardLinkText text={ref.label} onOpenEntity={onOpenEntity} /> : ref.label}
                {ref.from === 'review' && <> · {ref.index === 0 ? t('交叉核对', 'Cross-check') : t('补查', 'Lookup')}</>}
                {ref.from === 'extract' && ref.source && <span title={ref.source.sourceSha}>
                  {' · '}{t('来源组', 'Source group')} {ref.family}
                  {' · '}{ref.source.role === 'challenge' ? t('反例候选', 'Possible counterexample') : t('对照材料', 'Context')}
                  {' · '}{t('原件', 'Original')} <span className="mono">{ref.source.sourceSha.slice(0, 10)}</span>
                  <span style={{ display: 'block' }}>{t('核对', 'Checked against')}{' '}
                    <CardLinkText text={ref.source.owner} onOpenEntity={onOpenEntity} />
                    {ref.source.cardLine && <> L{ref.source.cardLine}</>}{' · '}{ref.source.cardAnchor}
                  </span>
                </span>}
                {ref.context && <span title={JSON.stringify(ref.context)}>
                  {Array.from(new Set(['target', 'companyName', 'symbol', 'secuCode', 'period', 'reportPeriod', 'currency', 'unit', 'tradeDate', 'date']
                    .map(k => ref.context?.[k]).filter(Boolean))).map(value => <span key={String(value)}> · {value}</span>)}
                </span>}
                {ref.revision && <span className="mono" title={ref.revision}> · {ref.revision.slice(0, 8)}</span>}
                <span style={{ color: 'var(--text)' }}>{'  “'}{ref.quote}{'”'}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </details>
  );
};
