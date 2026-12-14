import React from 'react';
import { Lock, ShieldCheck, Sparkles } from 'lucide-react';
import { useI18n } from '../i18n';

export interface CommercialFeaturePlaceholderProps {
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
  highlightsZh?: string[];
  highlightsEn?: string[];
  compact?: boolean;
}

export const CommercialFeaturePlaceholder: React.FC<CommercialFeaturePlaceholderProps> = ({
  titleZh,
  titleEn,
  descZh,
  descEn,
  highlightsZh,
  highlightsEn,
  compact = false,
}) => {
  const { t, lang } = useI18n();
  const list = lang === 'en' ? highlightsEn || highlightsZh || [] : highlightsZh || highlightsEn || [];

  return (
    <div
      style={{
        padding: compact ? '16px 18px' : '28px 24px',
        margin: compact ? '8px 0' : '18px auto',
        maxWidth: compact ? '100%' : 680,
        borderRadius: 10,
        border: '1px solid var(--border)',
        background: 'var(--bg-elev)',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <div
          style={{
            width: 34,
            height: 34,
            borderRadius: 8,
            background: 'var(--amber-soft)',
            color: 'var(--amber)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          <Lock size={17} />
        </div>
        <div>
          <div style={{ fontSize: compact ? 13.5 : 15.5, fontWeight: 800, color: 'var(--text)' }}>
            {t(titleZh, titleEn)}
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            {t(
              '全功能商业版（邮箱授权桌面安装包）专享模块 · 开源社区版仅包含 Free Core 基础框架',
              'Commercial Edition (Email-Approved Desktop MSI) Exclusive · Open-Source Edition ships Free Core only'
            )}
          </div>
        </div>
      </div>

      <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.65, color: 'var(--text-secondary)' }}>
        {t(descZh, descEn)}
      </p>

      {list.length > 0 && (
        <div
          style={{
            padding: '10px 13px',
            borderRadius: 8,
            background: 'var(--bg-soft)',
            border: '1px solid var(--border)',
            fontSize: 12,
          }}
        >
          <div style={{ fontWeight: 700, color: 'var(--navy)', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
            <Sparkles size={13} />
            {t('商业版包含的核心能力', 'Included in Commercial Edition')}
          </div>
          <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--text-secondary)', lineHeight: 1.65 }}>
            {list.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
        <ShieldCheck size={14} color="var(--emerald)" />
        <span>
          {t(
            '当前开源版（Apache-2.0）永久免费开放：三库 Markdown 闭环、市场温度与大盘仓位看板、自选与 K 线看盘、A 股题材猎手、合规自定义数据源与手工 Prompt 工作流。',
            'Open-Source Free Core (Apache-2.0) remains permanently free: 3-Library Markdown workflow, Market Temperature & Position Dashboard, Watchlist & K-Line terminal, CN Theme Hunter, custom compliant feeds & manual prompt export.'
          )}
        </span>
      </div>
    </div>
  );
};
