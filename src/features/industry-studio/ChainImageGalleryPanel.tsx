import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Eye,
  Filter,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  Lock,
  Maximize2,
  Pencil,
  RotateCcw,
  Sparkles,
  Trash2,
  Unlock,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { MarkdownBlock } from '../../components/MarkdownBlock';
import { useI18n } from '../../i18n';
import { industryStudioApi, isImageFileLike } from './api';
import type { ChainImageAsset, ChainNode } from './types';

export interface ChainImageGalleryPanelProps {
  studioId: string;
  images: ChainImageAsset[];
  selectedImageId: string | null;
  onSelectImage: (id: string | null) => void;
  activeNode: ChainNode | null;
  filterByActiveNode: boolean;
  onToggleFilterByActiveNode: (next: boolean) => void;
  highlightTargetId?: string | null;
  uploading?: boolean;
  onUpdateImage: (imageId: string, patch: Partial<ChainImageAsset>, explicitLockToggle?: boolean) => void;
  onMoveImage: (imageId: string, direction: 'up' | 'down') => void;
  onUploadImage: (
    file: File,
    options: { title?: string; sourceCitation?: string; cutoffDate?: string; runVision: boolean }
  ) => Promise<void>;
  onDeleteImage: (imageId: string) => Promise<void>;
}

const IMAGE_TYPE_OPTIONS: Array<{ value: string; label: string; labelEn: string }> = [
  { value: 'industry_chain', label: '产业链全景图', labelEn: 'Value-Chain Overview' },
  { value: 'value_chain', label: '价值量/利润拆解图', labelEn: 'Value / Profit Split' },
  { value: 'capacity_map', label: '供需产能分布图', labelEn: 'Supply & Capacity Map' },
  { value: 'tech_roadmap', label: '技术演进路线图', labelEn: 'Tech Roadmap' },
  { value: 'competitive_landscape', label: '竞争格局矩阵图', labelEn: 'Competitive Landscape' },
  { value: 'other', label: '其他核心图表', labelEn: 'Other Key Chart' },
];

export const ChainImageGalleryPanel: React.FC<ChainImageGalleryPanelProps> = ({
  studioId,
  images,
  selectedImageId,
  onSelectImage,
  activeNode,
  filterByActiveNode,
  onToggleFilterByActiveNode,
  highlightTargetId,
  uploading = false,
  onUpdateImage,
  onMoveImage,
  onUploadImage,
  onDeleteImage,
}) => {
  const { lang, t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [lightboxOpen, setLightboxOpen] = useState<boolean>(false);
  const [lightboxZoom, setLightboxZoom] = useState<number>(1);
  const [metaExpanded, setMetaExpanded] = useState<boolean>(true);
  const [markdownPreview, setMarkdownPreview] = useState<boolean>(false);
  const [runVisionOnUpload, setRunVisionOnUpload] = useState<boolean>(true);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const sortedImages = useMemo(
    () => [...images].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
    [images]
  );

  const visibleImages = useMemo(() => {
    if (!filterByActiveNode || !activeNode) return sortedImages;
    const idSet = new Set(activeNode.linkedImageIds || []);
    return sortedImages.filter((img) => idSet.has(img.id));
  }, [sortedImages, filterByActiveNode, activeNode]);

  const currentImage = useMemo(() => {
    if (visibleImages.length === 0) return null;
    if (selectedImageId) {
      const found = visibleImages.find((img) => img.id === selectedImageId);
      if (found) return found;
    }
    return visibleImages[0];
  }, [visibleImages, selectedImageId]);

  useEffect(() => {
    if (currentImage && currentImage.id !== selectedImageId) {
      onSelectImage(currentImage.id);
    } else if (!currentImage && selectedImageId !== null && visibleImages.length === 0) {
      onSelectImage(null);
    }
  }, [currentImage, selectedImageId, visibleImages.length, onSelectImage]);

  // Auto-expand metadata panel and clear active-node filter if audit highlight points to an image
  useEffect(() => {
    if (!highlightTargetId) return;
    const matchedImage = images.find((img) => img.id === highlightTargetId);
    if (highlightTargetId === 'IMAGE_METADATA_INCOMPLETE' || matchedImage) {
      setMetaExpanded(true);
      if (filterByActiveNode) {
        onToggleFilterByActiveNode(false);
      }
      if (matchedImage) {
        onSelectImage(matchedImage.id);
      }
    }
  }, [highlightTargetId, images, filterByActiveNode, onToggleFilterByActiveNode, onSelectImage]);

  useEffect(() => {
    setZoom(1);
  }, [currentImage?.id]);

  // Lightbox keyboard shortcuts
  useEffect(() => {
    if (!lightboxOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxOpen(false);
      } else if (e.key === '+' || e.key === '=') {
        setLightboxZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)));
      } else if (e.key === '-') {
        setLightboxZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)));
      } else if (e.key === 'ArrowLeft' && currentImage && visibleImages.length > 1) {
        const idx = visibleImages.findIndex((i) => i.id === currentImage.id);
        const prev = visibleImages[(idx - 1 + visibleImages.length) % visibleImages.length];
        if (prev) onSelectImage(prev.id);
      } else if (e.key === 'ArrowRight' && currentImage && visibleImages.length > 1) {
        const idx = visibleImages.findIndex((i) => i.id === currentImage.id);
        const next = visibleImages[(idx + 1) % visibleImages.length];
        if (next) onSelectImage(next.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxOpen, currentImage, visibleImages, onSelectImage]);

  const handleFilesUpload = async (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => isImageFileLike(f));
    for (const file of list) {
      await onUploadImage(file, {
        title: file.name.replace(/\.[^.]+$/, ''),
        runVision: runVisionOnUpload,
      });
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type.startsWith('image/'));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    const ext = file.type.includes('png') ? 'png' : file.type.includes('webp') ? 'webp' : 'jpg';
    const namedFile = new File([file], `pasted-chain-${Date.now()}.${ext}`, { type: file.type });
    await onUploadImage(namedFile, {
      title: `${t('粘贴原图', 'Pasted Image')} ${new Date().toLocaleTimeString(lang === 'en' ? 'en-US' : 'zh-CN', { hour12: false })}`,
      runVision: runVisionOnUpload,
    });
  };

  const handleDeleteCurrent = async () => {
    if (!currentImage) return;
    if (
      !window.confirm(
        t(
          `确认删除原图「${currentImage.title || currentImage.fileName}」？此操作不可撤销。`,
          `Delete image "${currentImage.title || currentImage.fileName}"? This cannot be undone.`
        )
      )
    ) {
      return;
    }
    setDeletingId(currentImage.id);
    try {
      await onDeleteImage(currentImage.id);
    } finally {
      setDeletingId(null);
    }
  };

  const resolveUrl = (img: ChainImageAsset) =>
    img.imageUrl || industryStudioApi.getImageUrl(studioId, img.id);

  const currentIdxInSorted = currentImage
    ? sortedImages.findIndex((i) => i.id === currentImage.id)
    : -1;

  const isHighlighted = Boolean(
    highlightTargetId &&
      (highlightTargetId === 'IMAGE_METADATA_INCOMPLETE' ||
        (currentImage && highlightTargetId === currentImage.id))
  );

  const metadataIncomplete = Boolean(
    currentImage && (!currentImage.sourceCitation.trim() || !currentImage.cutoffDate.trim())
  );

  return (
    <section
      className={`istudio-panel ${isHighlighted ? 'istudio-highlight-pulse' : ''}`}
      data-audit-target={currentImage?.id || 'IMAGE_METADATA_INCOMPLETE'}
      data-istudio-target={currentImage?.id || 'IMAGE_METADATA_INCOMPLETE'}
      onPaste={handlePaste}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files?.length) {
          void handleFilesUpload(e.dataTransfer.files);
        }
      }}
    >
      {/* Header */}
      <div className="istudio-panel-head">
        <div className="istudio-panel-title">
          <ImageIcon size={15} color="var(--teal)" />
          <span>{t('产业链原图画廊', 'Value-Chain Image Gallery')}</span>
          <span className="istudio-tab-count">{images.length}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`istudio-btn istudio-btn-xs ${
              filterByActiveNode ? 'istudio-btn-teal' : ''
            }`}
            disabled={!activeNode}
            title={
              activeNode
                ? t(`筛选关联到「${activeNode.segmentName}」的原图`, `Filter images linked to "${activeNode.segmentName}"`)
                : t('先在右侧点击选中某个产业链环节', 'Select a chain node on the right first')
            }
            onClick={() => onToggleFilterByActiveNode(!filterByActiveNode)}
          >
            <Filter size={11} />
            {t('仅看当前选中环节关联图', 'Linked to Active Node')}
            {activeNode && filterByActiveNode ? ` (${visibleImages.length})` : ''}
          </button>

          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11,
              color: 'var(--text-secondary)',
              cursor: 'pointer',
            }}
            title={t(
              '上传或粘贴原图时同步运行 VLM 视觉模型提取结构化 Markdown',
              'Run VLM vision extraction into structured Markdown on upload/paste'
            )}
          >
            <input
              type="checkbox"
              checked={runVisionOnUpload}
              onChange={(e) => setRunVisionOnUpload(e.target.checked)}
            />
            <Sparkles size={11} color="var(--teal)" />
            {t('VLM转写', 'VLM Extract')}
          </label>

          <button
            type="button"
            className="istudio-btn istudio-btn-xs istudio-btn-primary"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? <Loader2 size={12} className="istudio-spin" /> : <ImagePlus size={12} />}
            {t('上传原图', 'Upload Image')}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files?.length) {
                void handleFilesUpload(e.target.files);
                e.target.value = '';
              }
            }}
          />
        </div>
      </div>

      <div className="istudio-panel-body">
        {dragOver && (
          <div className="istudio-dropzone istudio-dropzone-over" style={{ textAlign: 'center', fontSize: 12 }}>
            {t('释放鼠标即可上传产业链原图（PNG / JPG / WEBP）', 'Drop to upload value-chain image (PNG / JPG / WEBP)')}
          </div>
        )}

        {/* Thumbnail strip */}
        {visibleImages.length > 0 && (
          <div className="istudio-thumb-strip" role="list" aria-label={t('产业链原图缩略图列表', 'Value-chain image thumbnails')}>
            {visibleImages.map((img) => {
              const active = currentImage?.id === img.id;
              const missingMeta = !img.sourceCitation.trim() || !img.cutoffDate.trim();
              return (
                <div
                  key={img.id}
                  role="listitem"
                  data-audit-target={img.id}
                  data-istudio-target={img.id}
                  className={`istudio-thumb-card ${active ? 'istudio-thumb-card-active' : ''}`}
                  onClick={() => onSelectImage(img.id)}
                >
                  <div className="istudio-thumb-img-wrap">
                    <img src={resolveUrl(img)} alt={img.title || img.fileName} loading="lazy" />
                    {img.pageNumber !== null && (
                      <span className="istudio-thumb-page">P.{img.pageNumber}</span>
                    )}
                    {missingMeta && (
                      <span
                        className="istudio-thumb-warn"
                        title={t('缺少出处口径或数据截止日（审校黄标）', 'Missing source citation or cutoff date (Audit Warning)')}
                      />
                    )}
                  </div>
                  <div className="istudio-thumb-caption" title={img.title || img.fileName}>
                    {img.manualLocked ? '🔒 ' : ''}
                    {img.title || img.fileName}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Empty state or Main Viewer */}
        {!currentImage ? (
          <div className="istudio-empty">
            <ImageIcon size={24} style={{ opacity: 0.45, marginBottom: 6 }} />
            <div style={{ fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4 }}>
              {filterByActiveNode && activeNode
                ? t(`「${activeNode.segmentName}」尚未关联原图`, `No images linked to "${activeNode.segmentName}"`)
                : t('暂无产业链原图', 'No value-chain images yet')}
            </div>
            <div>
              {filterByActiveNode && activeNode ? (
                <button
                  type="button"
                  className="istudio-btn istudio-btn-xs"
                  style={{ marginTop: 6 }}
                  onClick={() => onToggleFilterByActiveNode(false)}
                >
                  {t(`显示全部 ${images.length} 张原图`, `Show all ${images.length} images`)}
                </button>
              ) : (
                t(
                  '可从上方扫描 PDF 自动提取产业链页，或直接拖拽图片 / Ctrl+V 粘贴截图至此。',
                  'Scan a PDF above to auto-extract chain pages, or drag-drop / Ctrl+V paste images here.'
                )
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Viewer Toolbar */}
            <div className="istudio-viewer-toolbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="istudio-btn istudio-btn-xs istudio-btn-icon"
                  title={t('缩小', 'Zoom Out')}
                  onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))}
                >
                  <ZoomOut size={12} />
                </button>
                <button
                  type="button"
                  className="istudio-btn istudio-btn-xs istudio-mono"
                  title={t('重置缩放至 100%', 'Reset zoom to 100%')}
                  onClick={() => setZoom(1)}
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  className="istudio-btn istudio-btn-xs istudio-btn-icon"
                  title={t('放大', 'Zoom In')}
                  onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}
                >
                  <ZoomIn size={12} />
                </button>
                <button
                  type="button"
                  className="istudio-btn istudio-btn-xs"
                  title={t('全屏灯箱预览', 'Fullscreen Lightbox')}
                  onClick={() => {
                    setLightboxZoom(1);
                    setLightboxOpen(true);
                  }}
                >
                  <Maximize2 size={11} />
                  {t('灯箱', 'Lightbox')}
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="istudio-btn istudio-btn-xs istudio-btn-icon"
                  title={t('排序前移', 'Move Up')}
                  disabled={currentIdxInSorted <= 0}
                  onClick={() => onMoveImage(currentImage.id, 'up')}
                >
                  <ArrowUp size={11} />
                </button>
                <button
                  type="button"
                  className="istudio-btn istudio-btn-xs istudio-btn-icon"
                  title={t('排序后移', 'Move Down')}
                  disabled={currentIdxInSorted < 0 || currentIdxInSorted >= sortedImages.length - 1}
                  onClick={() => onMoveImage(currentImage.id, 'down')}
                >
                  <ArrowDown size={11} />
                </button>
                <button
                  type="button"
                  className="istudio-btn istudio-btn-xs istudio-btn-danger"
                  title={t('删除当前原图', 'Delete Current Image')}
                  disabled={deletingId === currentImage.id}
                  onClick={handleDeleteCurrent}
                >
                  {deletingId === currentImage.id ? (
                    <Loader2 size={11} className="istudio-spin" />
                  ) : (
                    <Trash2 size={11} />
                  )}
                  {t('删除', 'Delete')}
                </button>
              </div>
            </div>

            {/* Interactive Image Canvas */}
            <div className="istudio-viewer-stage">
              <img
                src={resolveUrl(currentImage)}
                alt={currentImage.title || currentImage.fileName}
                className="istudio-viewer-img"
                style={{ transform: `scale(${zoom})` }}
                onClick={() => {
                  setLightboxZoom(1);
                  setLightboxOpen(true);
                }}
              />
            </div>

            {/* Metadata, VLM Transcript & Notes Collapsible Editor */}
            <div className="istudio-meta-collapse">
              <button
                type="button"
                className="istudio-meta-collapse-head"
                onClick={() => setMetaExpanded((v) => !v)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span>{t('原图元数据、VLM 转写与批注', 'Image Metadata, VLM Transcript & Notes')}</span>
                  {metadataIncomplete && (
                    <span className="istudio-badge istudio-badge-yellow">
                      <AlertTriangle size={10} /> {t('待补出处/截止日', 'Missing Source / Cutoff')}
                    </span>
                  )}
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span
                    className={`istudio-lock-btn ${
                      currentImage.manualLocked
                        ? 'istudio-lock-btn-locked'
                        : 'istudio-lock-btn-ai'
                    }`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpdateImage(
                        currentImage.id,
                        { manualLocked: !currentImage.manualLocked },
                        true
                      );
                    }}
                    title={t(
                      '点击切换人工锁定状态（锁定后新研报不会覆盖你的修改）',
                      'Toggle manual lock (prevents AI merges from overwriting your edits)'
                    )}
                  >
                    {currentImage.manualLocked ? <Lock size={10} /> : <Unlock size={10} />}
                    {currentImage.manualLocked ? t('人工锁定', 'Manual Lock') : t('AI 初稿', 'AI Draft')}
                  </span>
                  {metaExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </span>
              </button>

              {metaExpanded && (
                <div className="istudio-meta-grid">
                  <div>
                    <div className="istudio-field-label">
                      <span>{t('图标题', 'Image Title')}</span>
                      {currentImage.pageNumber !== null && (
                        <span className="istudio-mono">
                          {t('来源页', 'Page')} P.{currentImage.pageNumber}
                        </span>
                      )}
                    </div>
                    <input
                      className="istudio-input istudio-input-sm"
                      value={currentImage.title}
                      placeholder={t('例：人形机器人灵巧手产业链价值量拆解', 'e.g. Value-chain split for actuator assembly')}
                      onChange={(e) => onUpdateImage(currentImage.id, { title: e.target.value })}
                    />
                  </div>

                  <div>
                    <div className="istudio-field-label">
                      <span>{t('图像类型', 'Image Type')}</span>
                      <span className="istudio-mono">{currentImage.sourceFile || t('手工上传', 'Manual Upload')}</span>
                    </div>
                    <select
                      className="istudio-select istudio-select-sm"
                      value={
                        IMAGE_TYPE_OPTIONS.some((o) => o.value === currentImage.imageType)
                          ? currentImage.imageType
                          : 'other'
                      }
                      onChange={(e) => onUpdateImage(currentImage.id, { imageType: e.target.value })}
                    >
                      {IMAGE_TYPE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {lang === 'en' ? opt.labelEn : opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <div className="istudio-field-label">
                      <span>{t('出处与口径（机构/报告/统计口径/单位）', 'Source & Scope (Broker / Report / Scope / Unit)')}</span>
                      {!currentImage.sourceCitation.trim() && (
                        <span style={{ color: 'var(--amber)' }}>{t('必填', 'Required')}</span>
                      )}
                    </div>
                    <input
                      className="istudio-input istudio-input-sm"
                      value={currentImage.sourceCitation}
                      placeholder={t('例：XX证券《深度报告》P14，全球口径/亿元', 'e.g. Broker Deep Dive P14, Global / CNY 100M')}
                      onChange={(e) =>
                        onUpdateImage(currentImage.id, { sourceCitation: e.target.value })
                      }
                    />
                  </div>

                  <div>
                    <div className="istudio-field-label">
                      <span>{t('数据截止日', 'Data Cutoff Date')}</span>
                      {!currentImage.cutoffDate.trim() && (
                        <span style={{ color: 'var(--amber)' }}>{t('必填', 'Required')}</span>
                      )}
                    </div>
                    <input
                      type="date"
                      className="istudio-input istudio-input-sm"
                      value={currentImage.cutoffDate}
                      onChange={(e) =>
                        onUpdateImage(currentImage.id, { cutoffDate: e.target.value })
                      }
                    />
                  </div>

                  <div className="istudio-meta-full">
                    <div className="istudio-field-label">
                      <span>{t('VLM 结构化转写（Markdown）', 'VLM Structured Transcript (Markdown)')}</span>
                      <button
                        type="button"
                        className="istudio-btn istudio-btn-xs istudio-btn-ghost"
                        onClick={() => setMarkdownPreview((v) => !v)}
                      >
                        {markdownPreview ? <Pencil size={10} /> : <Eye size={10} />}
                        {markdownPreview ? t('切换编辑', 'Edit') : t('渲染预览', 'Preview')}
                      </button>
                    </div>
                    {markdownPreview ? (
                      <div
                        style={{
                          padding: '8px 10px',
                          border: '1px solid var(--border)',
                          borderRadius: 'var(--radius)',
                          background: 'var(--bg-elev)',
                          maxHeight: 220,
                          overflowY: 'auto',
                        }}
                      >
                        {currentImage.extractedMarkdown.trim() ? (
                          <MarkdownBlock content={currentImage.extractedMarkdown} compact />
                        ) : (
                          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {t('暂无 VLM 转写内容', 'No VLM transcript yet')}
                          </span>
                        )}
                      </div>
                    ) : (
                      <textarea
                        className="istudio-textarea"
                        rows={4}
                        value={currentImage.extractedMarkdown}
                        placeholder={t(
                          'VLM 自动识别的图内节点、比例与关系，可自由修正...',
                          'VLM-extracted nodes, shares, and links — freely editable...'
                        )}
                        onChange={(e) =>
                          onUpdateImage(currentImage.id, { extractedMarkdown: e.target.value })
                        }
                      />
                    )}
                  </div>

                  <div className="istudio-meta-full">
                    <div className="istudio-field-label">
                      <span>{t('研究员个人批注', 'Analyst Notes')}</span>
                    </div>
                    <textarea
                      className="istudio-textarea"
                      rows={2}
                      value={currentImage.userNotes}
                      placeholder={t(
                        '记录图中的口径偏差、真实瓶颈核对结论或待草根调研问题...',
                        'Note scope deviations, bottleneck checks, or channel-check questions...'
                      )}
                      onChange={(e) =>
                        onUpdateImage(currentImage.id, { userNotes: e.target.value })
                      }
                    />
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Fullscreen Lightbox */}
      {lightboxOpen && currentImage && (
        <div
          className="istudio-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={t('原图灯箱全屏预览', 'Fullscreen Image Lightbox')}
          onClick={() => setLightboxOpen(false)}
        >
          <div className="istudio-lightbox-bar" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
              <strong style={{ fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {currentImage.title || currentImage.fileName}
              </strong>
              {currentImage.pageNumber !== null && (
                <span className="istudio-badge istudio-badge-teal">P.{currentImage.pageNumber}</span>
              )}
              {currentImage.sourceCitation && (
                <span style={{ fontSize: 12, opacity: 0.8 }}>{currentImage.sourceCitation}</span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {visibleImages.length > 1 && (
                <>
                  <button
                    type="button"
                    className="istudio-btn istudio-btn-xs"
                    onClick={() => {
                      const idx = visibleImages.findIndex((i) => i.id === currentImage.id);
                      const prev =
                        visibleImages[(idx - 1 + visibleImages.length) % visibleImages.length];
                      if (prev) onSelectImage(prev.id);
                    }}
                  >
                    <ChevronLeft size={13} /> {t('上一张', 'Prev')}
                  </button>
                  <button
                    type="button"
                    className="istudio-btn istudio-btn-xs"
                    onClick={() => {
                      const idx = visibleImages.findIndex((i) => i.id === currentImage.id);
                      const next = visibleImages[(idx + 1) % visibleImages.length];
                      if (next) onSelectImage(next.id);
                    }}
                  >
                    {t('下一张', 'Next')} <ChevronRight size={13} />
                  </button>
                </>
              )}
              <button
                type="button"
                className="istudio-btn istudio-btn-xs"
                onClick={() => setLightboxZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))}
              >
                <ZoomOut size={12} />
              </button>
              <button
                type="button"
                className="istudio-btn istudio-btn-xs"
                onClick={() => setLightboxZoom(1)}
              >
                <RotateCcw size={11} /> {Math.round(lightboxZoom * 100)}%
              </button>
              <button
                type="button"
                className="istudio-btn istudio-btn-xs"
                onClick={() => setLightboxZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}
              >
                <ZoomIn size={12} />
              </button>
              <button
                type="button"
                className="istudio-btn istudio-btn-xs"
                onClick={() => setLightboxOpen(false)}
              >
                <X size={13} /> {t('关闭 (Esc)', 'Close (Esc)')}
              </button>
            </div>
          </div>

          <div className="istudio-lightbox-canvas" onClick={(e) => e.stopPropagation()}>
            <img
              src={resolveUrl(currentImage)}
              alt={currentImage.title || currentImage.fileName}
              className="istudio-lightbox-img"
              style={{ transform: `scale(${lightboxZoom})` }}
            />
          </div>
        </div>
      )}
    </section>
  );
};
