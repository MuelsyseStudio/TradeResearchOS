import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../api';
import { useI18n } from '../i18n';
import type { BotAnswerBasis, BotCorrection, BotCorrectionKind, SlimeBotMessage } from '../types';

export function BotAnswerLearning({ message }: { message: SlimeBotMessage }) {
  const { t } = useI18n();
  const id = useId();
  const actionButton = useRef<HTMLButtonElement>(null);
  const operation = useRef<string | null>(null);
  const [panel, setPanel] = useState<'correction' | 'basis' | null>(null);
  const [basis, setBasis] = useState<BotAnswerBasis | null>(null);
  const [latest, setLatest] = useState<BotCorrection | null>(null);
  const [kind, setKind] = useState<BotCorrectionKind>('fact');
  const [detail, setDetail] = useState('');
  const [evidence, setEvidence] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  async function showBasis() {
    if (panel === 'basis') {
      setPanel(null);
      return;
    }
    setPanel('basis');
    setBusy(true);
    setError('');
    try {
      setBasis(await api.getBotAnswerBasis(message.id));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function correct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail.trim() || busy) return;
    setBusy(true);
    setError('');
    setStatus('');
    operation.current ??= crypto.randomUUID();
    try {
      const result = await api.correctBotAnswer(message.id, {
        operationId: operation.current, kind, detail: detail.trim(), evidenceText: evidence.trim(),
      });
      operation.current = null;
      setLatest(result.correction);
      setDetail('');
      setEvidence('');
      setPanel(null);
      setStatus(result.savedMemories
        ? t('已保存长期偏好', 'Preference saved')
        : result.correction.lessonId ? t('已核对并形成经验', 'Correction checked and lesson saved')
          : result.correction.repair ? t('已核对修正', 'Correction checked')
            : t('已记录，等待核对', 'Recorded for review'));
      actionButton.current?.focus();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function updateLesson(action: 'not_applicable' | 'revoke') {
    if (!basis?.lesson || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await api.updateBotLesson(message.id, basis.lesson.id, action);
      setBasis({
        ...basis,
        answer: { ...basis.answer, markedInapplicable: action === 'not_applicable' || basis.answer.markedInapplicable },
        lesson: { ...basis.lesson, status: response.status },
      });
      setStatus(action === 'revoke' ? t('经验已撤回', 'Lesson revoked') : t('已标记此回答不适用', 'Marked as inapplicable here'));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const corrections = basis?.corrections ?? [];
  const formStyle = {
    display: 'grid', gap: 6, padding: '8px 10px', borderRadius: 8,
    border: '1px solid var(--border)', background: 'var(--bg-card)', minWidth: 0,
  };
  return (
    <div style={{ maxWidth: '100%', minWidth: 0, fontSize: 11, overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
        <button
          ref={actionButton}
          type="button"
          className="btn btn-ghost btn-sm"
          aria-expanded={panel === 'correction'}
          aria-controls={id + '-correction'}
          disabled={busy}
          onClick={() => { setError(''); setPanel(panel === 'correction' ? null : 'correction'); }}
        >
          {t('纠正这条', 'Correct answer')}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-expanded={panel === 'basis'}
          aria-controls={id + '-basis'}
          disabled={busy}
          onClick={() => void showBasis()}
        >
          {t('查看依据', 'View evidence')}
        </button>
        {message.learningLessonId && <span className="badge badge-muted">{t('匹配到已核经验', 'Related lesson')}</span>}
      </div>
      <div role="status">
        {status}
        {latest?.repair && <p style={{ margin: '4px 0', whiteSpace: 'pre-line' }}>{latest.repair}</p>}
        {latest?.reason && !latest.repair && <p style={{ margin: '4px 0' }}>{latest.reason}</p>}
      </div>
      {error && <p role="alert" style={{ color: 'var(--crimson)' }}>{error}</p>}
      <div id={id + '-correction'} hidden={panel !== 'correction'}>
        <form style={formStyle} onSubmit={correct}>
          <label htmlFor={id + '-kind'}>{t('纠正类型', 'Correction type')}</label>
          <select id={id + '-kind'} className="input" value={kind} onChange={event => setKind(event.target.value as BotCorrectionKind)}>
            <option value="fact">{t('事实或口径', 'Fact or scope')}</option>
            <option value="process">{t('核查步骤', 'Research steps')}</option>
            <option value="preference">{t('表达偏好', 'Response preference')}</option>
          </select>
          <label htmlFor={id + '-detail'}>{t('哪一步需要改', 'What should change?')}</label>
          <textarea id={id + '-detail'} className="input" rows={2} maxLength={1200} required value={detail}
            onChange={event => { setDetail(event.target.value); operation.current = null; }} />
          {kind !== 'preference' && <>
            <label htmlFor={id + '-evidence'}>{t('原件摘录（可选）', 'Source excerpt (optional)')}</label>
            <textarea id={id + '-evidence'} className="input" rows={3} maxLength={2400} value={evidence}
              onChange={event => { setEvidence(event.target.value); operation.current = null; }} />
            <details>
              <summary>{t('看摘录示例', 'See excerpt format')}</summary>
              <p>{t('每行一项，例如“来源：公告编号”“证券代码：600001”“首次披露：2026-04-18 17:32”“核验时点：2026-04-18 15:00”。成交额可提供来源、指数代码、交易日和带单位的指数成交额。', 'Enter one field per line, using the labels shown in the source data.')}</p>
            </details>
          </>}
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy} style={{ justifySelf: 'start' }}>
            {busy ? t('核对中…', 'Checking…') : t('提交纠正', 'Save correction')}
          </button>
        </form>
      </div>
      <div id={id + '-basis'} hidden={panel !== 'basis'}>
        {busy && !basis && <span role="status">{t('加载依据…', 'Loading evidence…')}</span>}
        {basis && <div style={formStyle}>
          {basis.answer.legacy && <span>{t('这条旧回答没有完整的核查记录', 'Limited evidence for this earlier answer')}</span>}
          {basis.answer.evidence && <span>{basis.answer.evidence.sourceKind === 'user_excerpt'
            ? t('用户提供的资料', 'User-provided source') : t('工具来源', 'Tool source')} · {basis.answer.evidence.source}</span>}
          {basis.answer.assessment && <span>{basis.answer.assessment.status === 'passed'
            ? t('独立核对通过', 'Independent check passed') : basis.answer.assessment.status === 'failed'
              ? t('答复与已留存证据不一致', 'Answer and evidence differ') : t('等候独立核对', 'Awaiting independent check')}</span>}
          {basis.answer.tools.length > 0 && <ol style={{ margin: 0, paddingInlineStart: '1.5em' }}>
            {basis.answer.tools.map((tool, index) => <li key={index}>
              {[tool.tool, tool.source, tool.tradeDate, tool.status === 'error' && t('未完成', 'Failed')].filter(Boolean).join(' · ')}
            </li>)}
          </ol>}
          {basis.answer.sources?.length ? <span>{basis.answer.sources.join(' · ')}</span> : null}
          {basis.answer.memories.map(ref => <div key={ref.id}>
            {ref.withdrawn ? t('曾提供一条后来已遗忘的记忆', 'A later-forgotten memory was provided')
              : [ref.content || ref.id, t('版本', 'Revision') + ' ' + ref.revision, ref.evidenceExcerpt].filter(Boolean).join(' · ')}
          </div>)}
          {basis.lesson && <div>
            <strong>{basis.lesson.title}</strong>
            <div>{basis.lesson.instruction}</div>
            <div>{basis.lesson.exception}</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 5 }}>
              {basis.lesson.status === 'revoked' ? <span>{t('已撤回', 'Revoked')}</span> : <>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy || basis.answer.markedInapplicable}
                  onClick={() => void updateLesson('not_applicable')}>{t('这次不适用', 'Does not apply here')}</button>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                  onClick={() => void updateLesson('revoke')}>{t('撤回经验', 'Revoke lesson')}</button>
              </>}
            </div>
          </div>}
          {corrections.map(item => <div key={item.id}>
            {item.status === 'verified' ? t('已核对的纠正', 'Checked correction') : t('等待核对的纠正', 'Pending correction')}
            <div>{item.repair || item.detail}</div>
          </div>)}
          {!basis.lesson && !corrections.length && !basis.answer.tools.length && !basis.answer.memories.length &&
            !basis.answer.evidence && <span>{t('本条回答没有可展开的证据', 'No recorded evidence for this answer')}</span>}
        </div>}
      </div>
    </div>
  );
}
