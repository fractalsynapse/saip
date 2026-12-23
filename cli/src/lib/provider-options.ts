/**
 * Parse arbitrary provider-declared CLI flags without a JSON blob (#489).
 * Non-option tokens are returned as positionals; provider options are validated and coerced.
 */
const toCamel = (value: string) => value.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())

/** Parse arbitrary provider flags from commander's unparsed args using the provider's descriptors. */
export function parseProviderArgs(tokens: string[], provider: any): { options: Record<string, unknown>; positionals: string[] } {
  const descriptors = provider.options ?? []
  const byName = new Map<string, any>()
  const byFlag = new Map<string, any>()
  for (const descriptor of descriptors) {
    byName.set(descriptor.name, descriptor)
    byFlag.set(descriptor.flag ?? String(descriptor.name).replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`), descriptor)
  }
  const out: Record<string, unknown> = {}
  const positionals: string[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token.startsWith('--')) { positionals.push(token); continue }
    let name = token.slice(2)
    let inline: string | undefined
    const eq = name.indexOf('=')
    if (eq >= 0) { inline = name.slice(eq + 1); name = name.slice(0, eq) }
    let negated = false
    if (name.startsWith('no-')) { negated = true; name = name.slice(3) }
    const descriptor = byFlag.get(name) ?? byName.get(toCamel(name))
    if (!descriptor) {
      const supported = descriptors.map((d: any) => `--${d.flag ?? String(d.name).replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`)}`).join(', ')
      throw new Error(`unknown option --${name} for provider "${provider.name}"${supported ? `; supported: ${supported}` : ''}`)
    }
    let value: unknown
    if (negated) value = false
    else if (inline !== undefined) value = inline
    else if (tokens[i + 1] !== undefined && !tokens[i + 1].startsWith('--')) { value = tokens[i + 1]; i += 1 }
    else value = true
    if (descriptor.type === 'boolean') {
      if (typeof value === 'string') {
        if (value !== 'true' && value !== 'false') throw new Error(`--${name} expects true or false`)
        value = value === 'true'
      }
      value = Boolean(value)
    } else if (descriptor.type === 'number') {
      const n = Number(value)
      if (!Number.isFinite(n)) throw new Error(`--${name} expects a number`)
      value = n
    } else {
      if (typeof value !== 'string') throw new Error(`--${name} expects a value`)
    }
    out[descriptor.name] = value
  }
  return { options: out, positionals }
}

export function parseProviderOptions(rawArgs: string[], provider: any): Record<string, unknown> {
  return parseProviderArgs(rawArgs.slice(1), provider).options
}

