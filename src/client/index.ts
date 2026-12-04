import type { ClientContext, ConfigForm, Credentials, SettingsMirror } from './host.ts'
import { dictionaries, namespace } from './locales.ts'
import { SyncPanel } from './SyncPanel.ts'

const slot = 'plugins.bundle.config'

export const inject = ['slots', 'locale']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(namespace, dictionaries))

  let credentials: Credentials | undefined
  const listeners = new Set<() => void>()
  const getCredentials = () => credentials
  const subscribeCredentials = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const setCredentials = (value: Credentials | undefined) => {
    credentials = value
    for (const listener of listeners) listener()
  }
  ctx.inject<{ remote: { credentials: Credentials } }>(['remote', 'remote.credentials'], scoped => {
    setCredentials(scoped.remote.credentials)
    return () => setCredentials(undefined)
  })
  ctx.inject<{ configForms: { get(id: string): ConfigForm | undefined; describe(): SettingsMirror } }>(['configForms'], scoped => {
    scoped.slots.inject(slot, () => scoped.slots.register({
      name: slot, key: '@he0119/dsh-settings-sync', locale: namespace,
      inject: () => ({
        configForm: scoped.configForms.get('settings-sync'), settingsMirror: scoped.configForms.describe(),
        getCredentials, subscribeCredentials,
      }),
    }, SyncPanel))
  })
}
