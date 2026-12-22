import { isExtensionUnsupportedError } from './errors.js'
import { createHiddenFrame } from './hidden-frame.js'
import { resolveClient, type ClientSource, type CloudCookies, type MountHiddenFrame } from './types.js'

/** Base options shared across `clearThirdPartyCookies` overloads. */
export type ClearThirdPartyCookiesOptions = {
  client: ClientSource
  domains: string[]
  cookies?: CloudCookies
  mountHiddenFrame?: MountHiddenFrame
  title?: string
}

/** Structured outcome returned when `throwOnError` is omitted or `false`. */
export type ClearThirdPartyCookiesResult =
  | { cleared: true }
  | { cleared: false, reason: 'not-ready' | 'extension-unsupported' | 'failed', error?: unknown }

/**
 * Signs out of a site by removing its cookies (`domains`) from FKN's cloud jar, through a temporary off-screen iframe.
 * A session the viewer's own browser keeps, which the extension uses, stays: that reports `extension-unsupported`.
 * Rejects on error when `throwOnError: true`, or returns a structured outcome otherwise.
 */
export async function clearThirdPartyCookies(options: ClearThirdPartyCookiesOptions & { throwOnError: true }): Promise<void>
export async function clearThirdPartyCookies(options: ClearThirdPartyCookiesOptions & { throwOnError?: false }): Promise<ClearThirdPartyCookiesResult>
export async function clearThirdPartyCookies(options: ClearThirdPartyCookiesOptions & { throwOnError?: boolean }): Promise<ClearThirdPartyCookiesResult | void>
export async function clearThirdPartyCookies(
  {
    client: clientSource,
    domains,
    cookies = 'persistent',
    mountHiddenFrame = createHiddenFrame,
    title = 'Sign out',
    throwOnError = false,
  }: ClearThirdPartyCookiesOptions & { throwOnError?: boolean },
): Promise<ClearThirdPartyCookiesResult | void> {
  const client = resolveClient(clientSource)
  if (!client) {
    if (throwOnError) throw new Error('clearThirdPartyCookies: @fkn/lib client is not loaded')
    return { cleared: false, reason: 'not-ready' }
  }
  let remove: (() => void) | undefined
  try {
    const mounted = mountHiddenFrame(title)
    remove = mounted.remove
    const frame = await client.attachFrame({ iframe: mounted.iframe, domains: [...domains], cookies })
    await frame.clearCookies()
    if (!throwOnError) return { cleared: true }
  } catch (error) {
    if (throwOnError) throw error
    if (isExtensionUnsupportedError(error)) {
      return { cleared: false, reason: 'extension-unsupported', error }
    }
    return { cleared: false, reason: 'failed', error }
  } finally {
    remove?.()
  }
}
