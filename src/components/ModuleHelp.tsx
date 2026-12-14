import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleHelp, X } from 'lucide-react';
import { getModuleHelp, type HelpTopic } from '../config/moduleHelp';
import { useI18n } from '../i18n';
import '../styles/module-help.css';

export function ModuleHelp({ topic }: { topic: HelpTopic }) {
  const { lang, t } = useI18n();
  const guide = getModuleHelp(topic, lang);
  const label = t(`查看「${guide.title}」说明`, `Help for ${guide.title}`);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    if (!open || !dialog.current) return;
    const panel = dialog.current;
    const opener = trigger.current;
    panel.showModal();
    return () => {
      panel.close();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  return (
    <>
      <button
        ref={trigger}
        className="module-help-trigger"
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(true)}
      >
        <CircleHelp size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
      {open && createPortal(
        <dialog
          ref={dialog}
          id={id}
          className="module-help-dialog"
          aria-labelledby={`${id}-title`}
          aria-describedby={`${id}-purpose`}
          onCancel={event => { event.preventDefault(); setOpen(false); }}
          onKeyDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <header className="module-help-header">
            <h2 id={`${id}-title`}>{guide.title}</h2>
            <button className="module-help-close" type="button" aria-label={t('关闭说明', 'Close help')} onClick={() => setOpen(false)}>
              <X size={19} aria-hidden="true" />
            </button>
          </header>
          <div className="module-help-body" tabIndex={0} role="region" aria-labelledby={`${id}-title`}>
            <p id={`${id}-purpose`}>{guide.purpose}</p>
            <h3>{t('怎么读', 'How to read it')}</h3>
            <p>{guide.read}</p>
            {guide.example && <><h3>{t('复盘实例', 'From the ledger')}</h3><p>{guide.example}</p></>}
            <h3>{t('核对要点', 'What to check')}</h3>
            <p>{guide.verify}</p>
          </div>
        </dialog>,
        document.fullscreenElement || document.body
      )}
    </>
  );
}
