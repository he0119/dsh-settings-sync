import { fieldSelector } from './settings-fields.ts'

export interface SettingsSelection {
  fields: readonly string[]
  groupRules: readonly string[]
}

export function groupId([namespace, ...path]: readonly string[]) {
  return `${namespace}:${path.length ? `${path.join('.')}.*` : '*'}`
}

function isGroup(id: string) {
  return id.endsWith(':*') || id.endsWith('.*')
}

function isValidTarget(id: string) {
  try {
    fieldSelector(isGroup(id) ? `${id.slice(0, -1)}_` : id)
    return true
  } catch {
    return false
  }
}

function parentGroup(id: string) {
  const name = isGroup(id) ? id.slice(0, -2) : id
  const separator = Math.max(name.lastIndexOf(':'), name.lastIndexOf('.'))
  return separator < 0 ? undefined : `${name.slice(0, separator + 1)}*`
}

export function selectionState({ fields, groupRules }: SettingsSelection) {
  const direct = new Set(fields)
  const included = new Set<string>()
  const excluded = new Set<string>()
  const invalidRules: string[] = []

  for (const rule of groupRules) {
    const exclude = rule.startsWith('!')
    const target = exclude ? rule.slice(1) : rule
    if ((!exclude && !isGroup(target)) || !isValidTarget(target)) {
      invalidRules.push(rule)
    } else if (exclude) {
      excluded.add(target)
    } else {
      included.add(target)
    }
  }

  function includesGroup(id: string | undefined) {
    for (let group = id; group !== undefined; group = parentGroup(group)) {
      if (excluded.has(group)) return false
      if (included.has(group)) return true
    }
    return false
  }

  return {
    invalidRules,
    includesGroup,
    includesField: (id: string) => !excluded.has(id) && (direct.has(id) || includesGroup(parentGroup(id))),
  }
}

export function updateSelection(selection: SettingsSelection, target: string, checked: boolean): SettingsSelection {
  const group = isGroup(target) && isValidTarget(target)
  // Selecting a group replaces the earlier choices inside it. Individual choices keep their siblings.
  const contains = group ? (id: string) => id.startsWith(target.slice(0, -1)) : (id: string) => id === target
  const fields = selection.fields.filter(id => !contains(id))
  const groupRules = selection.groupRules.filter(rule => !contains(rule.startsWith('!') ? rule.slice(1) : rule))
  const inherited = selectionState({ fields, groupRules }).includesGroup(parentGroup(target))
  if (group) {
    if (checked !== inherited) groupRules.push(checked ? target : `!${target}`)
  } else if (checked && !inherited) {
    fields.push(target)
  } else if (!checked && inherited && isValidTarget(target)) {
    groupRules.push(`!${target}`)
  }
  return { fields, groupRules }
}
