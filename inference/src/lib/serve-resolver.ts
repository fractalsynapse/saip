/**
 * Serve-version resolution (pure). Turns a caller's adapter reference into the
 * concrete `name@version` vLLM should load for one request. Composites resolve
 * to their own compiled artifact version — never to component ids.
 */

import type { AdapterDefinition } from '@saip/shared'
import { parseRef } from '@saip/shared'

import { padAdapterVersion as pad } from '@saip/shared'

export function serveVersionFor(
  ref: string,
  adapters: AdapterDefinition[],
  latestFor: (name: string) => number | undefined,
): string {
  const { name, version } = parseRef(ref)
  // A retired alias whose lineage still exists in storage must not be servable. Membership is
  // decided by the current registry: removing an adapter from config is what retires it.
  const def = adapters.find((a) => a.name === name)
  if (!def) {
    throw new Error(`unknown adapter "${name}": no such adapter is declared in this deployment`)
  }
  // An explicit numeric pin is normalized to the padded form rather than passed through verbatim.
  //
  // It was `return \`${name}@${version}\`` before #233, which meant one adapter had two engine names:
  // `@latest` resolution produced `coding@000012` while a client asking for `coding@12` got `coding@12`,
  // and vLLM — which registers whatever `lora_name` it was handed — treats those as different models. The
  // loader then registered the padded name and the unpadded request 404'd, which surfaces as a missing
  // adapter rather than a naming bug. Padding is the storage convention (`adapters/<name>/v000012/`), so
  // the request name has to agree with it, and `padAdapterVersion` rejects non-numeric pins instead of
  // inventing a name.
  if (version && version !== 'latest') {
    const digits = version.replace(/^@/, '')
    if (!/^\d+$/.test(digits)) {
      throw new Error(`adapter version "${digits}" is not a number; expected "<name>@<version>" or "<name>@latest"`)
    }
    return `${name}@${pad(Number(digits))}`
  }

  const isComposite = !!def?.composite || def?.trainable === false
  const v = latestFor(name)
  if (v == null) {
    throw new Error(isComposite ? `no compiled version for composite "${name}"` : `no promoted version for "${name}"`)
  }
  return `${name}@${pad(v)}`
}
