import { createDefaultRemoteProxy, normalizeRemoteProxy } from '@shared/proxy';
import type { RemoteProxySettings, RemoteShell } from '@shared/types';
import { useT } from '../i18n';
import { Field, NumberInput, Select, Switch, TextInput } from './Fields';

/**
 * Lending this machine's network to a host that has none.
 *
 * The form is deliberately short: one switch, and the two ports that make the
 * tunnel observable. Everything else — starting the proxy, asking the server to
 * listen, typing the variables into the shell — happens on connect, because a
 * user who has to remember three commands has not been spared the original
 * problem.
 *
 * It is the same mechanism on every desktop platform: the proxy and the tunnel
 * are plain TCP and SSH, so a Windows machine lends its network exactly the way
 * a Mac does. Only the syntax of the injected line depends on the far side, and
 * that is the shell selector's job.
 */
export function RemoteProxyEditor({
  value,
  onChange,
}: {
  value?: RemoteProxySettings;
  onChange: (next: RemoteProxySettings) => void;
}) {
  const t = useT();
  const current = value ?? createDefaultRemoteProxy();
  const patch = (next: Partial<RemoteProxySettings>) =>
    onChange({ ...current, ...next, enabled: true });

  return (
    <section className="conn-group proxy-group" aria-labelledby="cm-proxy-title">
      <h3 className="conn-group-label" id="cm-proxy-title">
        <span className="conn-group-mark" aria-hidden="true" />
        {t('connections.proxy.title')}
      </h3>
      <p className="conn-group-hint">{t('connections.proxy.hint')}</p>

      <Field label={t('connections.proxy.enabled')} inline>
        <Switch
          checked={current.enabled}
          label={t('connections.proxy.enabled')}
          onChange={(checked) =>
            // Switching off keeps the numbers: the next connect is one click
            // away, not a form to fill again.
            onChange({ ...current, enabled: checked })
          }
        />
      </Field>

      {current.enabled ? (
        <>
          <div className="conn-group-grid">
            <Field
              label={t('connections.proxy.localPort')}
              htmlFor="cm-proxy-local-port"
              hint={t('connections.proxy.localPortHint')}
            >
              <NumberInput
                id="cm-proxy-local-port"
                testId="proxy-local-port"
                value={current.localPort}
                min={0}
                max={65535}
                onCommit={(next) => patch({ localPort: next })}
              />
            </Field>
            <Field
              label={t('connections.proxy.remotePort')}
              htmlFor="cm-proxy-remote-port"
              hint={t('connections.proxy.remotePortHint')}
            >
              <NumberInput
                id="cm-proxy-remote-port"
                testId="proxy-remote-port"
                value={current.remotePort}
                min={0}
                max={65535}
                onCommit={(next) => patch({ remotePort: next })}
              />
            </Field>
          </div>

          <Field
            label={t('connections.proxy.upstream')}
            htmlFor="cm-proxy-upstream"
            hint={t('connections.proxy.upstreamHint')}
          >
            <TextInput
              id="cm-proxy-upstream"
              testId="proxy-upstream"
              value={current.upstream ?? ''}
              mono
              placeholder="127.0.0.1:7890"
              onValueChange={(next) =>
                onChange({ ...current, upstream: next.trim() || undefined, enabled: true })
              }
            />
          </Field>

          <Field
            label={t('connections.proxy.shell')}
            htmlFor="cm-proxy-shell"
            hint={t('connections.proxy.shellHint')}
          >
            <Select
              id="cm-proxy-shell"
              value={current.shell}
              onChange={(next) => patch({ shell: next as RemoteShell })}
              options={[
                { value: 'auto', label: t('connections.proxy.shell.auto') },
                { value: 'posix', label: 'POSIX (bash/zsh)' },
                { value: 'powershell', label: 'PowerShell' },
                { value: 'cmd', label: 'cmd' },
              ]}
            />
          </Field>

          <Field label={t('connections.proxy.injectEnv')} inline>
            <Switch
              checked={current.injectEnv}
              label={t('connections.proxy.injectEnv')}
              onChange={(checked) => patch({ injectEnv: checked })}
            />
          </Field>

          <p className="conn-group-hint">{t('connections.proxy.envHint')}</p>
        </>
      ) : null}
    </section>
  );
}

/**
 * The value the form writes back: repaired, with the numbers kept even when the
 * switch is off — turning the tunnel back on should not cost a second fill-in.
 * An off block never opens a tunnel; the session reads `enabled` first.
 */
export function resolveRemoteProxy(value: RemoteProxySettings | undefined): RemoteProxySettings | undefined {
  return normalizeRemoteProxy(value);
}
