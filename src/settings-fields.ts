import { SyncError } from './error.ts'

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const MAX_DEPTH = 8
const MAX_TEXT_BYTES = 4096
const textEncoder = new TextEncoder()

export type SnapshotValue = boolean | number | string

export interface SettingsFieldSource {
  ns: string
  value: unknown
  secrets?: readonly { path: readonly string[] }[]
}

function validIdentifier(key: string) {
  return IDENTIFIER.test(key) && !BLOCKED_KEYS.has(key)
}

export function fieldSelector(selector: string) {
  const [namespace, field, ...rest] = selector.split(':')
  const path = field?.split('.') ?? []
  if (rest.length || !path.length || path.length > MAX_DEPTH || ![namespace, ...path].every(validIdentifier)) {
    throw new SyncError('同步字段格式无效。请使用「插件条目 ID:字段名」，嵌套字段用点分隔。')
  }
  return { selector, namespace, path }
}

export function scalar(value: unknown): value is SnapshotValue {
  return typeof value === 'boolean' || Number.isFinite(value) ||
    (typeof value === 'string' && value.length <= MAX_TEXT_BYTES && textEncoder.encode(value).byteLength <= MAX_TEXT_BYTES)
}

export function isSecretField(form: SettingsFieldSource, path: readonly string[]) {
  return form.secrets?.some(secret => secret.path.every((part, i) => path[i] === part)) ?? false
}

export function listSettingEntries(forms: readonly SettingsFieldSource[]): string[] {
  const entries = new Set<string>()
  for (const form of forms) {
    if (form.ns === 'settings-sync' || !validIdentifier(form.ns)) continue
    function visit(value: unknown, path: string[]) {
      if (isSecretField(form, path)) return
      if (path.length && scalar(value)) {
        entries.add(`${form.ns}:${path.join('.')}`)
      } else if (path.length < MAX_DEPTH && value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [key, child] of Object.entries(value)) {
          if (validIdentifier(key)) visit(child, [...path, key])
        }
      }
    }
    visit(form.value, [])
  }
  return [...entries].sort()
}
