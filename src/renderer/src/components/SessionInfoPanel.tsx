import { useState } from 'react';
import type { SessionHop, SessionInfo, SessionOrigin } from '@shared/types';
import { useT } from '../i18n';
import type { TFn } from '../i18n';
import { formatDateTime, formatMemory, formatPort } from '../lib/format';
import { IconCopy, IconRefresh, IconTerminal } from './Icons';
import { InfoGroup, InfoRow } from './InfoRows';
import { LoadingSkeleton, Spinner } from './Loading';

type PanelSection = 'overview' | 'system' | 'chain' | 'raw';

const SECTIONS: Array<{ id: PanelSection; labelKey: string }> = [
  { id: 'overview', labelKey: 'sessionInfo.tab.overview' },
  { id: 'system', labelKey: 'sessionInfo.tab.system' },
  { id: 'chain', labelKey: 'sessionInfo.tab.chain' },
  { id: 'raw', labelKey: 'sessionInfo.tab.raw' },
];

function originLabel(origin: SessionOrigin, t: TFn): string {
  if (origin.type === 'ui') return t('sessionInfo.origin.ui');
  if (origin.type === 'api') return t('sessionInfo.origin.api');
  return `${t('sessionInfo.origin.cli')} \u00b7 ${origin.via}`;
}

type HopPosition = 'initial' | 'middle' | 'current';

/**
 * Where a hop sits in the chain: the machine the tab was opened on is the
 * initial session, the end of the chain is where the user is right now, and
 * everything between came after the one and before the other. A session that
 * never moved has no middle, and its only hop is the current one.
 */
function hopPosition(index: number, total: number): HopPosition {
  if (index === total - 1) return 'current';
  return index === 0 ? 'initial' : 'middle';
}

function ChainHop({
  hop,
  position,
  current,
}: {
  hop: SessionHop;
  /** Where this hop sits between the first machine and the one on screen. */
  position: HopPosition;
  /** The hop the user is on right now: the end of the chain. */
  current: boolean;
}) {
  const t = useT();
  const identity = hop.identity;
  const access = hop.access;
  return (
    <li className="chain-hop" data-current={current ? 'true' : undefined}>
      <span className="chain-node" aria-hidden="true" />
      <div className="chain-body">
        <div className="chain-head">
          <span className="chain-label">{identity?.hostname ? `${identity.user ? `${identity.user}@` : ''}${identity.hostname}` : hop.label}</span>
          <span className={current ? 'chain-badge chain-badge-current' : 'chain-badge'}>
            {t(`sessionInfo.hop.${position}`)}
          </span>
        </div>
        <div className="chain-facts">
          <h4 className="chain-section-title">{t('sessionInfo.actualHost')}</h4>
          {identity ? (
            <dl className="info-list">
              <InfoRow label={t('sessionInfo.hostname')} value={identity.hostname} mono />
              <InfoRow label={t('sessionInfo.user')} value={identity.user} mono />
              <InfoRow label={t('sessionInfo.ips')} value={identity.ips?.join(', ')} mono />
              {identity.os ? <InfoRow label={t('sessionInfo.os')} value={identity.os} /> : null}
              <InfoRow label={t('sessionInfo.identitySource')} value={t(`sessionInfo.identity.${identity.source}`)} />
            </dl>
          ) : <p className="chain-hint">{t('sessionInfo.identityUnknown')}</p>}
          <h4 className="chain-section-title">{t('sessionInfo.access')}</h4>
          <dl className="info-list">
            <InfoRow label={t('sessionInfo.accessMethod')} value={t(`sessionInfo.method.${access?.method ?? 'unknown'}`)} />
            {access ? <InfoRow label={t('sessionInfo.origin')} value={t(`sessionInfo.via.${access.via}`)} /> : null}
            {access?.host ? <InfoRow label={t('sessionInfo.accessHost')} value={access.host} mono /> : null}
            {access?.port ? <InfoRow label={t('sessionInfo.accessPort')} value={formatPort(access.port)} mono /> : null}
            {access?.username ? <InfoRow label={t('sessionInfo.accessUser')} value={access.username} mono /> : null}
            {access?.distribution ? <InfoRow label={t('sessionInfo.distribution')} value={access.distribution} /> : null}
          </dl>
          {hop.sameHost ? <p className="chain-hint">{t('sessionInfo.sameHost')}</p> : null}
          {access?.method === 'unknown' ? <p className="chain-hint">{t('sessionInfo.accessUnknown')}</p> : null}
        </div>
        <div className="chain-meta">
          <span>
            <span className="chain-meta-key">{t('sessionInfo.confidence')}</span>
            {t(`sessionInfo.confidence.${hop.confidence}`)}
          </span>
          <span>
            <span className="chain-meta-key">{t('sessionInfo.created')}</span>
            <span className="tnum">{formatDateTime(hop.at) ?? t('common.none')}</span>
          </span>
          <span>
            <span className="chain-meta-key">{t('sessionInfo.detectedBy')}</span>
            {t(`sessionInfo.detectedBy.${hop.detectedBy}`)}
          </span>
        </div>
      </div>
    </li>
  );
}

export interface SessionInfoPanelProps {
  /** The active terminal tab, or null when no terminal is open. */
  session: SessionInfo | null;
  onRefresh: (id: string) => Promise<void>;
  onCopyJson: (session: SessionInfo) => void;
  /** Opens a local shell: the one action the empty state can offer. */
  onNewTerminal: () => void;
}

/**
 * Body of the "terminal session" tab.
 *
 * The four sections are chips inside the body instead of a second tab row: the
 * sheet header owns the only real tabs, so this stays a secondary switch.
 */
export function SessionInfoPanel({
  session,
  onRefresh,
  onCopyJson,
  onNewTerminal,
}: SessionInfoPanelProps) {
  const t = useT();
  const [section, setSection] = useState<PanelSection>('overview');
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const refreshing = !!session && refreshingId === session.id;

  const refresh = async (id: string) => {
    setRefreshingId(id);
    try {
      await onRefresh(id);
    } finally {
      setRefreshingId((current) => current === id ? null : current);
    }
  };

  if (!session) {
    return (
      <div className="info-empty-wrap">
        <div className="info-empty-card">
          <span className="info-empty-icon" aria-hidden="true">
            <IconTerminal size={26} />
          </span>
          <h3 className="info-empty-title">{t('sessionInfo.noSession')}</h3>
          <p className="info-empty-hint">{t('sessionInfo.noSessionHint')}</p>
          <button
            type="button"
            className="button button-primary info-empty-action"
            onClick={onNewTerminal}
          >
            <IconTerminal size={14} />
            {t('welcome.newTerminal')}
          </button>
        </div>
      </div>
    );
  }

  const endpoint = session.metadata.endpoint;
  const os = session.metadata.os;
  const probed = typeof os.probedAt === 'number' || Boolean(os.hostname || os.os || os.ips?.length);
  const probing = refreshing || session.probe.running || session.status === 'connecting' || (
    session.status === 'connected' && session.probe.enabled && !probed &&
    !session.probe.lastAt && !session.probe.lastError && !os.probeError
  );
  const chain = endpoint.chain;
  const current = chain.at(-1);

  return (
    <>
      <div className="info-chips" role="tablist" aria-label={t('sessionInfo.title')}>
        {SECTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={section === item.id}
            className="info-chip"
            data-active={section === item.id ? 'true' : undefined}
            onClick={() => setSection(item.id)}
          >
            {t(item.labelKey)}
          </button>
        ))}
      </div>

      <div className="info-body" aria-busy={probing}>
        {section === 'overview' ? (
          <>
            <InfoGroup title={t('sessionInfo.session')}>
              <InfoRow label={t('sessionInfo.id')} value={session.id} mono />
              <InfoRow label={t('sessionInfo.kind')} value={t(`kind.${session.kind}`)} />
              <InfoRow label={t('sessionInfo.status')} value={t(`status.${session.status}`)} />
              <InfoRow label={t('sessionInfo.title_field')} value={session.title} />
              <InfoRow
                label={t('sessionInfo.created')}
                value={formatDateTime(session.createdAt)}
                mono
              />
              <InfoRow label={t('sessionInfo.origin')} value={originLabel(session.origin, t)} />
              <InfoRow
                label={t('sessionInfo.clients')}
                value={
                  session.attachedClients > 0
                    ? t('sessionInfo.attached', { count: session.attachedClients })
                    : t('sessionInfo.attachedNone')
                }
              />
              {typeof session.exitCode === 'number' ? (
                <InfoRow label={t('sessionInfo.exitCode')} value={String(session.exitCode)} mono />
              ) : null}
            </InfoGroup>
            <InfoGroup title={t('sessionInfo.location')}>
              <InfoRow label={t('sessionInfo.displayName')} value={endpoint.displayName} />
              <InfoRow label={t('sessionInfo.hostname')} value={current?.identity?.hostname ?? endpoint.hostname} mono />
              <InfoRow label={t('sessionInfo.ips')} value={current?.identity?.ips?.join(', ') ?? os.ips?.join(', ')} mono />
              <InfoRow label={t('sessionInfo.user')} value={current?.identity?.user ?? os.user} mono />
              <InfoRow label={t('sessionInfo.accessHost')} value={current?.access ? current.access.host : endpoint.host} mono />
              <InfoRow label={t('sessionInfo.accessPort')} value={formatPort(current?.access ? current.access.port : endpoint.port)} mono />
              <InfoRow label={t('sessionInfo.accessUser')} value={current?.access?.username} mono />
              <InfoRow label={t('sessionInfo.distribution')} value={endpoint.distribution} />
              <InfoRow label={t('sessionInfo.source')} value={t(`sessionInfo.source.${endpoint.source}`)} />
            </InfoGroup>
          </>
        ) : null}

        {section === 'system' ? (
          probed ? (
            <InfoGroup title={t('sessionInfo.system')}>
              <InfoRow label={t('sessionInfo.hostname')} value={os.hostname} />
              <InfoRow label={t('sessionInfo.os')} value={os.os} />
              <InfoRow label={t('sessionInfo.osVersion')} value={os.osVersion} />
              <InfoRow label={t('sessionInfo.kernel')} value={os.kernel} mono />
              <InfoRow label={t('sessionInfo.arch')} value={os.arch} mono />
              <InfoRow label={t('sessionInfo.shell')} value={os.shell} mono />
              <InfoRow label={t('sessionInfo.ips')} value={os.ips?.join(', ')} mono />
              <InfoRow label={t('sessionInfo.cpu')} value={os.cpuCount ? String(os.cpuCount) : null} mono />
              <InfoRow label={t('sessionInfo.memory')} value={formatMemory(os.memoryMb)} mono />
              <InfoRow label={t('sessionInfo.timezone')} value={os.timezone} />
              <InfoRow label={t('sessionInfo.probedAt')} value={formatDateTime(os.probedAt)} mono />
              <InfoRow label={t('sessionInfo.probeChannel')} value={session.probe.channel} mono />
              <InfoRow label={t('sessionInfo.probeError')} value={os.probeError} tone="danger" />
            </InfoGroup>
          ) : probing ? <LoadingSkeleton rows={11} /> : (
            <div className="info-empty">
              {session.probe.lastError || os.probeError ? <p role="alert">{session.probe.lastError ?? os.probeError}</p> : null}
              <p>{t('sessionInfo.empty')}</p>
              <button type="button" className="button" onClick={() => void refresh(session.id)}>
                <IconRefresh size={14} />
                {t('sessionInfo.refresh')}
              </button>
            </div>
          )
        ) : null}

        {section === 'chain' ? (
          <div className="info-chain">
            <h3 className="info-group-title">{t('sessionInfo.chain')}</h3>
            <ol className="chain-list">
              {chain.map((hop, index) => (
                <ChainHop
                  key={`${hop.label}-${hop.at}`}
                  hop={hop}
                  position={hopPosition(index, chain.length)}
                  current={index === chain.length - 1}
                />
              ))}
            </ol>
            {chain.length <= 1 ? (
              <div className="chain-note">
                <p>{t('sessionInfo.chainEmpty')}</p>
                <p>{t('sessionInfo.chainHint')}</p>
              </div>
            ) : null}
            {session.probe.lastError ? <p className="chain-hint" role="status">{session.probe.lastError}</p> : null}
          </div>
        ) : null}

        {section === 'raw' ? (
          <div className="info-raw-wrap">
            <pre className="info-raw">{JSON.stringify(session, null, 2)}</pre>
          </div>
        ) : null}
      </div>

      {/* Two icon buttons: the footer is a toolbar, and the tooltip carries the
          word each one used to spell out. */}
      <footer className="info-footer panel-toolbar">
        <button
          type="button"
          className="icon-button panel-action"
          aria-label={t('sessionInfo.refresh')}
          data-tip={t('sessionInfo.refresh')}
          onClick={() => void refresh(session.id)}
          disabled={refreshing || session.status === 'connecting'}
          aria-busy={probing ? 'true' : undefined}
        >
          {probing ? <Spinner /> : <IconRefresh size={16} />}
        </button>
        <button
          type="button"
          className="icon-button panel-action"
          aria-label={t('sessionInfo.copyJson')}
          data-tip={t('sessionInfo.copyJson')}
          onClick={() => onCopyJson(session)}
        >
          <IconCopy size={16} />
        </button>
      </footer>
    </>
  );
}
