import { useT } from '../i18n';

/** Reserve space immediately; CSS delays motion so fast requests never flash. */
export function Spinner() {
  return <span className="loading-spinner" aria-hidden="true" />;
}

export function LoadingStatus({ label }: { label?: string }) {
  const t = useT();
  return (
    <span className="loading-status" role="status">
      <Spinner />
      {label ?? t('common.loading')}
    </span>
  );
}

export function LoadingSkeleton({
  label,
  variant = 'rows',
  rows = 6,
}: {
  label?: string;
  variant?: 'rows' | 'files' | 'cards' | 'terminal';
  rows?: number;
}) {
  const t = useT();
  return (
    <div
      className={`loading-skeleton loading-skeleton-${variant}`}
      role="status"
      aria-label={label ?? t('common.loading')}
    >
      <span className="loading-sr">{label ?? t('common.loading')}</span>
      <div className="loading-skeleton-content" aria-hidden="true">
        {Array.from({ length: rows }, (_, index) => (
          <div className="loading-skeleton-row" key={index}>
            <span className="loading-block loading-block-leading" />
            <span className="loading-block loading-block-text" />
            <span className="loading-block loading-block-detail" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function StartupScreen({ error, onRetry }: {
  error?: string | null;
  onRetry?: () => void;
}) {
  const t = useT();
  return (
    <div className="startup-screen" aria-busy={!error}>
      <div className="startup-rail"><LoadingSkeleton rows={8} /></div>
      <div className="startup-main">
        <div className="startup-title">EasyShell</div>
        <div className="startup-content">
          {error ? (
            <div className="loading-error" role="alert">
              <p>{t('common.loadFailed')}</p>
              <p>{error}</p>
              <button type="button" className="button" onClick={onRetry}>{t('common.retry')}</button>
            </div>
          ) : <LoadingStatus label={t('app.starting')} />}
        </div>
      </div>
      <div className="startup-sheet"><LoadingSkeleton rows={10} /></div>
    </div>
  );
}
