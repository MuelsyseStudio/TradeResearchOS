import { useEffect, useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { evidenceBlobUrl, getEvidenceSnapshot } from '../services/phase1-client';
import type { EvidenceSnapshotRecord } from '../types/phase1-evidence';

const periodNames: Record<string, string> = {
  day: '日线', week: '周线', intraday: '分时', '60m': '60 分钟', '15m': '15 分钟', '1m': '1 分钟',
};
const adjustmentNames: Record<string, string> = { qfq: '前复权', hfq: '后复权', none: '不复权' };
const marketClocks: Record<string, [string, string]> = {
  CN: ['Asia/Shanghai', '北京时间'], HK: ['Asia/Hong_Kong', '香港时间'],
  US: ['America/New_York', '纽约时间'], CRYPTO: ['UTC', 'UTC'],
};

function evidenceTime(value: string | null, market: string) {
  if (!value) return '未记录';
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return value;
  const instant = new Date(value);
  const clock = marketClocks[market];
  if (!clock || !Number.isFinite(instant.getTime())) return value;
  // Date-only bars keep their original precision. Absolute instants use the exchange's clock.
  const stamp = new Intl.DateTimeFormat('sv-SE', {
    timeZone: clock[0], year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(instant);
  return stamp + '（' + clock[1] + '）';
}

export function JudgmentChartEvidence({ snapshotId }: { snapshotId: string }) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<EvidenceSnapshotRecord | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    let active = true;
    getEvidenceSnapshot(snapshotId)
      .then(({ snapshot: record, integrity }) => {
        if (!integrity.ok || record.id !== snapshotId) {
          throw new Error('这份图表证据未通过完整性校验。');
        }
        if (active) setSnapshot(record);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : '读取图表证据失败。');
      });
    return () => { active = false; };
  }, [open, snapshotId]);

  const imageUrl = evidenceBlobUrl(snapshot?.imageSha256);
  return (
    <section style={{ marginTop: 12 }}>
      <button type="button" className="btn btn-sm" aria-expanded={open} onClick={() => {
        setSnapshot(null);
        setError('');
        setOpen(!open);
      }}>
        <ImageIcon size={14} />{open ? '收起图表证据' : '回看图表证据'}
      </button>
      {open && (
        <div className="field-block" role="region" aria-label="研判时的图表证据" style={{ marginTop: 8 }}>
          {error ? <div role="alert">{error}</div> : !snapshot ? <span role="status">正在读取图表证据…</span> : (
            <>
              <strong>{snapshot.name}（{snapshot.symbol}） · {periodNames[snapshot.timeframe] || snapshot.timeframe}</strong>
              <div>
                行情截至 <time dateTime={snapshot.marketAsOf || undefined} title={snapshot.marketAsOf || undefined}>{evidenceTime(snapshot.marketAsOf, snapshot.market)}</time>
                {' · '}截图时间 <time dateTime={snapshot.capturedAt} title={snapshot.capturedAt}>{evidenceTime(snapshot.capturedAt, snapshot.market)}</time>
              </div>
              {typeof snapshot.quoteSnapshot?.price === 'number' && (
                <div>当时报价 {snapshot.quoteSnapshot.price} {typeof snapshot.quoteSnapshot.currency === 'string' ? snapshot.quoteSnapshot.currency : ''}</div>
              )}
              {(snapshot.adjustMode || snapshot.dataSource) && (
                <div>{[snapshot.adjustMode && (adjustmentNames[snapshot.adjustMode] || snapshot.adjustMode),
                  snapshot.dataSource && ('行情来源 ' + snapshot.dataSource)].filter(Boolean).join(' · ')}</div>
              )}
              {imageUrl ? (
                <a href={imageUrl} target="_blank" rel="noreferrer" title="打开原尺寸图表">
                  <img src={imageUrl} alt="研判时保存的原图" style={{ display: 'block', maxWidth: '100%', maxHeight: 480, margin: '8px 0' }} />
                </a>
              ) : <p>这份证据未保存图片。</p>}
              {snapshot.selectedQuestion && <div style={{ whiteSpace: 'pre-wrap' }}><strong>提问　</strong>{snapshot.selectedQuestion}</div>}
              {snapshot.selectedAnswer && <div style={{ whiteSpace: 'pre-wrap' }}><strong>回答　</strong>{snapshot.selectedAnswer}</div>}
            </>
          )}
        </div>
      )}
    </section>
  );
}
