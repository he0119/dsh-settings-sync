import type { CredentialInfo } from '@deepseek-ai/dsh-credentials/types'
import type { ComponentType } from 'react'
import type { dictionaries } from './locales.ts'
import type { SettingsFieldSource } from '../settings-fields.ts'

interface SyncSettings {
  url?: string
  username?: string
  auto?: boolean
  fields?: string[]
  groupRules?: string[]
  passwordRef?: string
  passwordEnv?: string
  keyEnv?: string
}

interface ConfigSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  writable: boolean
  revision: number | undefined
  value: { sync?: SyncSettings } | undefined
}

export type ConfigChange =
  | { op: 'set'; path: ['sync', 'url' | 'username']; value: string }
  | { op: 'set'; path: ['sync', 'auto']; value: boolean }
  | { op: 'set'; path: ['sync', 'fields' | 'groupRules']; value: string[] }

export interface ConfigForm {
  getSnapshot(): ConfigSnapshot
  subscribe(listener: () => void): () => void
  mutate(changes: readonly ConfigChange[], expectedRevision?: number): Promise<boolean>
}

export interface SettingsMirror {
  getSnapshot(): {
    status: 'idle' | 'loading' | 'ready'
    view: { namespaces: readonly SettingsFieldSource[] } | undefined
    error: string | null
  }
  subscribe(listener: () => void): () => void
  ensure(): Promise<void>
}

export type CredentialStatus = Record<string, CredentialInfo>

type CredentialResult<T> = { ok: true; value: T } | { ok: false }

export interface Credentials {
  describe(refs: string[]): Promise<CredentialResult<CredentialStatus>>
  set(ref: string, value: string): Promise<CredentialResult<unknown>>
}

export interface ClientContext {
  effect(callback: () => () => void): unknown
  inject<T extends object>(
    dependencies: string[],
    callback: (ctx: ClientContext & T) => void | (() => void),
  ): unknown
  locale: {
    register(namespace: string, resources: typeof dictionaries): () => void
  }
  slots: {
    inject(name: string, callback: () => () => void): unknown
    register<Props, Injected extends Partial<Props>>(
      options: { name: string; key: string; locale: string; inject: () => Injected },
      component: ComponentType<Props>,
    ): () => void
  }
}
