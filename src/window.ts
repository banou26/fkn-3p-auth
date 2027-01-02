import type { AttachCookies, AttachWindowOptions, CategoryRequest, WindowFrame } from '@fkn/lib'

import {
  assertPermissionReasons,
  frameWindowRefusalOf,
  isAttachWindowUnsupportedError,
  isExtensionUnsupportedError,
  isFrameWindowBlockedError,
  isFrameWindowRefusedError,
  isSyncUnsupportedError,
  isWindowGoneError,
  timeoutError,
} from './errors.js'
import { clampDelay } from './timers.js'
import {
  resolveClient,
  type AuthAdapter,
  type AuthBackend,
  type AuthOutcome,
  type AuthStepContext,
  type AuthSteps,
  type ClientSource,
  type CloudCookies,
  type FknClient,
  type SyncSelection,
} from './types.js'

const DEFAULT_POLL_MS = 1_000
const DEFAULT_READ_TIMEOUT_MS = 5_000
const DEFAULT_GOTO_TIMEOUT_MS = 30_000
const MAX_EXTRACT_ATTEMPTS = 3

/** Runtime overrides passed to `openAuthWindow`. */
export type OpenAuthWindowOptions = {
  client: ClientSource
  cookies?: AttachCookies | (() => AttachCookies)
  fallbackCookies?: CloudCookies
  onNotReady?: () => void
  onOpen?: (frame: WindowFrame) => void
  signal?: AbortSignal
  now?: () => number
}

const resolveValue = <T>(value: T | (() => T)): T =>
  typeof value === 'function' ? (value as () => T)() : value

const resolvePermissions = (
  permissions: AuthAdapter['permissions'],
  cookies: AttachCookies,
): CategoryRequest[] | undefined => {
  const list = typeof permissions === 'function' ? permissions({ cookies }) : permissions
  if (!list || list.length === 0) return undefined
  assertPermissionReasons(list)
  return [...list]
}

// The person's own browser keeps a native sign-in, and FKN refuses a selection there.
const selectionFor = (adapter: Pick<AuthAdapter<unknown>, 'sync'>, cookies: AttachCookies): SyncSelection | undefined =>
  cookies === 'native' ? undefined : adapter.sync

const buildAttachOptions = (
  adapter: Pick<AuthAdapter<unknown>, 'entryUrl' | 'domains' | 'window' | 'permissions' | 'sync'>,
  cookies: AttachCookies,
): AttachWindowOptions => {
  const sync = selectionFor(adapter, cookies)
  const window = {
    // a selection is for the site of the page the window opens on, and FKN refuses it on a blank one
    ...(sync === undefined ? {} : { url: adapter.entryUrl }),
    ...(adapter.window?.width === undefined ? {} : { width: adapter.window.width }),
    ...(adapter.window?.height === undefined ? {} : { height: adapter.window.height }),
  }
  const permissions = resolvePermissions(adapter.permissions, cookies)
  return {
    window,
    domains: [...adapter.domains],
    cookies,
    ...(sync === undefined ? {} : { sync }),
    ...(permissions ? { permissions } : {}),
  }
}

const classifyAttachError = <TSession>(error: unknown): AuthOutcome<TSession> => {
  if (isFrameWindowBlockedError(error)) return { status: 'blocked' }
  if (isWindowGoneError(error)) return { status: 'closed', error }
  if (isSyncUnsupportedError(error)) return { status: 'unsupported', reason: 'fkn-outdated', error }
  if (isExtensionUnsupportedError(error)) {
    return { status: 'unsupported', reason: 'extension-unsupported', error }
  }
  if (isFrameWindowRefusedError(error)) {
    return { status: 'unsupported', reason: 'refused', refusalReason: frameWindowRefusalOf(error), error }
  }
  return { status: 'failed', error }
}

const sleepAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, clampDelay(ms))
    signal.addEventListener('abort', onAbort, { once: true })
  })

type Settled<T> = { ok: true, value: T } | { ok: false, error: unknown }

// Settles with the step's own result or error, a timeout error past `ms`, or the abort reason.
const bounded = <T>(ms: number, signal: AbortSignal, step: string, read: () => Promise<T>): Promise<Settled<T>> => {
  if (signal.aborted) return Promise.resolve({ ok: false, error: signal.reason })
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  return Promise.race([
    Promise.resolve().then(read).then(
      (value): Settled<T> => ({ ok: true, value }),
      (error: unknown): Settled<T> => ({ ok: false, error }),
    ),
    new Promise<Settled<T>>((resolve) => {
      onAbort = () => resolve({ ok: false, error: signal.reason })
      timer = setTimeout(() => resolve({ ok: false, error: timeoutError(`openAuthWindow: ${step} did not settle within ${ms}ms`) }), clampDelay(ms))
      signal.addEventListener('abort', onAbort, { once: true })
    }),
  ]).finally(() => {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  })
}

// `attachFrame` takes no signal, so an abort is answered at once, and a window that is still opening closes as soon as it is handed over.
const unlessAborted = (attaching: Promise<WindowFrame>, signal: AbortSignal | undefined): Promise<WindowFrame | undefined> =>
  new Promise((resolve, reject) => {
    const onAbort = () => {
      resolve(undefined)
      attaching.then((frame) => frame.close()).catch(() => {})
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    attaching.then(resolve, reject).finally(() => signal?.removeEventListener('abort', onAbort))
  })

/** Tells `onDocument` of each document of one window until `ended`, and gives every step there the origin it shows, `once` and `cooldown`. */
const followWindow = (frame: WindowFrame, { onDocument }: AuthSteps, cookies: AttachCookies, now: () => number, ended: AbortSignal) => {
  const backend: AuthBackend | undefined = frame.backend()
  const onceKeys = new Set<string>()
  const onceInFlight = new Set<string>()
  const cooldownAt = new Map<string, number>()
  const cooldownInFlight = new Set<string>()
  let origin = ''
  let documentController: AbortController | undefined

  const createContext = (signal: AbortSignal): AuthStepContext => ({
    frame,
    backend,
    cookies,
    origin,
    signal,
    once: async (stepKey, action) => {
      if (signal.aborted || onceKeys.has(stepKey) || onceInFlight.has(stepKey)) return false
      onceInFlight.add(stepKey)
      try {
        await action()
        onceKeys.add(stepKey)
        return true
      } finally {
        onceInFlight.delete(stepKey)
      }
    },
    cooldown: async (stepKey, cooldownMs, action) => {
      if (signal.aborted || cooldownInFlight.has(stepKey)) return false
      const at = now()
      const last = cooldownAt.get(stepKey)
      if (last !== undefined && at - last < cooldownMs) return false
      cooldownInFlight.add(stepKey)
      cooldownAt.set(stepKey, at)
      try {
        await action()
        return true
      } finally {
        cooldownInFlight.delete(stepKey)
      }
    },
  })

  const documentArrived = (at: string) => {
    if (ended.aborted) return
    origin = at
    if (!onDocument) return
    documentController?.abort()
    const controller = new AbortController()
    documentController = controller
    const ctx = createContext(controller.signal)
    void Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) return
        return onDocument(ctx, at)
      })
      .catch(() => {})
  }
  ended.addEventListener('abort', () => documentController?.abort(), { once: true })
  frame.on('document', (event) => documentArrived(event.origin), { signal: ended })

  return { createContext, documentArrived }
}

const runAttachedWindow = async <TSession>(
  adapter: AuthAdapter<TSession>,
  options: OpenAuthWindowOptions,
  client: FknClient,
  initialCookies: AttachCookies,
  fallbackCookies: CloudCookies | undefined,
  attaching: Promise<WindowFrame>,
): Promise<AuthOutcome<TSession>> => {
  let activeCookies = initialCookies
  let attached: WindowFrame | undefined
  try {
    attached = await unlessAborted(attaching, options.signal)
  } catch (error) {
    if (initialCookies === 'native' && fallbackCookies && isAttachWindowUnsupportedError(error)) {
      activeCookies = fallbackCookies
      try {
        attached = await unlessAborted(client.attachFrame(buildAttachOptions(adapter, fallbackCookies)), options.signal)
      } catch (fallbackError) {
        return classifyAttachError(fallbackError)
      }
    } else {
      return classifyAttachError(error)
    }
  }

  if (!attached) return { status: 'closed' }
  const frame = attached
  const backend: AuthBackend | undefined = frame.backend()
  const outcomeTag = backend === undefined ? {} : { backend }

  if (options.signal?.aborted) {
    await frame.close().catch(() => {})
    return { status: 'closed', ...outcomeTag }
  }

  const controller = new AbortController()
  let resolvedEnd = false
  let resolveEnded!: () => void
  const ended = new Promise<'closed'>((resolve) => {
    resolveEnded = () => {
      if (resolvedEnd) return
      resolvedEnd = true
      controller.abort()
      resolve('closed')
    }
  })

  const onExternalAbort = () => {
    resolveEnded()
    void frame.close().catch(() => {})
  }
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  void frame.closed.then(resolveEnded, resolveEnded)

  const now = options.now ?? Date.now

  const failed = async (error: unknown): Promise<AuthOutcome<TSession>> => {
    await frame.close().catch(() => {})
    return { status: 'failed', ...outcomeTag, error }
  }

  // Signed in already: a close that fails does not undo that, so it never turns into a rejection.
  const authed = async (session: TSession | undefined): Promise<AuthOutcome<TSession>> => {
    await frame.close().catch(() => {})
    return session !== undefined ? { status: 'authed', ...outcomeTag, session } : { status: 'authed', ...outcomeTag }
  }

  // The window closing settles `closed` before its calls reject, so a closed window is seen here.
  const closedNow = (): Promise<boolean> => Promise.race([
    frame.closed.then(() => true, () => true),
    Promise.resolve().then(() => false),
  ])

  // A refused consent, a malformed step, or an operation this window cannot run never succeeds on a later tick;
  // anything else (a read on a host outside `domains`, a timeout, a page mid-navigation) may.
  const isFatalStepError = (error: unknown): boolean =>
    client.isPermissionDenied(error) || client.isLocatorInvalid(error) || client.isLocatorUnsupported(error)

  try {
    try {
      options.onOpen?.(frame)
    } catch (error) {
      return await failed(error)
    }
    if (controller.signal.aborted) {
      return { status: 'closed', ...outcomeTag }
    }

    const readTimeoutMs = adapter.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS
    const pollMs = adapter.pollMs ?? DEFAULT_POLL_MS

    const { createContext, documentArrived } = followWindow(frame, adapter, activeCookies, now, controller.signal)

    // A window that the website opens is the person's: what a step cannot do there is theirs to get past, so its errors go nowhere.
    const followPopups = (opener: WindowFrame, steps: AuthSteps, openerEnded: AbortSignal) => {
      const follow = async (popup: WindowFrame) => {
        const gone = new AbortController()
        const end = () => gone.abort()
        // not with the window that opened it: FKN serves it on once that one is gone, and tells of it no second time
        controller.signal.addEventListener('abort', end, { once: true, signal: gone.signal })
        void popup.closed.then(end, end)
        const followed = followWindow(popup, steps, activeCookies, now, gone.signal)
        followPopups(popup, steps, gone.signal)
        const { onTick } = steps
        while (onTick && !gone.signal.aborted) {
          await sleepAbortable(pollMs, gone.signal)
          const ctx = followed.createContext(gone.signal)
          // FKN tells of a window before its first page is there, and a step has to know whose page it is on
          if (ctx.origin) await bounded(readTimeoutMs, gone.signal, 'onTick', () => onTick(ctx))
        }
      }
      try {
        opener.on('popup', ({ popup }) => void follow(popup), { signal: openerEnded })
      } catch {
        // `@fkn/lib` knows the event from 0.9.125 on, and throws at one that it does not know
      }
    }
    if (adapter.popup) followPopups(frame, adapter.popup, controller.signal)

    if (selectionFor(adapter, activeCookies)) {
      // Its first page arrived before anyone could listen, and may have sent the window on to another site since.
      documentArrived('')
    } else {
      const gotoTimeoutMs = adapter.gotoTimeoutMs ?? DEFAULT_GOTO_TIMEOUT_MS
      try {
        const nav = await Promise.race([
          frame.goto(adapter.entryUrl, { waitUntil: 'commit', timeout: gotoTimeoutMs }).then(() => 'navigated' as const),
          ended,
        ])
        if (nav === 'closed' || controller.signal.aborted) {
          return { status: 'closed', ...outcomeTag }
        }
      } catch (error) {
        if (await closedNow() || controller.signal.aborted) {
          return { status: 'closed', ...outcomeTag }
        }
        return await failed(error)
      }
    }

    // Runs one adapter step under the read timeout: 'closed' once the window ended (checked before any error is
    // judged, since a closed window's calls reject too), `fatal` with an error no later tick can get past, or the
    // settled result, whose `ok: false` is a failure the next tick may recover from.
    const runStep = async <T>(step: string, read: () => Promise<T>): Promise<'closed' | { fatal: unknown } | Settled<T>> => {
      const settled = await Promise.race([bounded(readTimeoutMs, controller.signal, step, read), ended])
      if (settled === 'closed' || controller.signal.aborted) return 'closed'
      if (settled.ok) return settled
      if (await closedNow() || controller.signal.aborted) return 'closed'
      return isFatalStepError(settled.error) ? { fatal: settled.error } : settled
    }

    if (adapter.prepare) {
      const prepare = adapter.prepare
      const prep = await runStep('prepare', () => prepare(createContext(controller.signal)))
      if (prep === 'closed') return { status: 'closed', ...outcomeTag }
      if ('fatal' in prep) return await failed(prep.fatal)
    }

    let extractAttempts = 0
    for (;;) {
      await sleepAbortable(pollMs, controller.signal)
      if (controller.signal.aborted) return { status: 'closed', ...outcomeTag }

      const ctx = createContext(controller.signal)
      const signedIn = await runStep('isSignedIn', () => adapter.isSignedIn(frame, ctx))
      if (signedIn === 'closed') return { status: 'closed', ...outcomeTag }
      if ('fatal' in signedIn) return await failed(signedIn.fatal)

      if (signedIn.ok && signedIn.value === true) {
        if (!adapter.extractSession) return await authed(undefined)
        const extractSession = adapter.extractSession
        const extracted = await runStep('extractSession', () => extractSession(frame))
        if (extracted === 'closed') return { status: 'closed', ...outcomeTag }
        if ('fatal' in extracted) return await failed(extracted.fatal)
        if (extracted.ok) return await authed(extracted.value)
        // a recoverable failure (the page still settling after sign-in) gets the next ticks, a bounded few
        extractAttempts += 1
        if (extractAttempts >= MAX_EXTRACT_ATTEMPTS) return await failed(extracted.error)
        continue
      }

      if (adapter.onTick) {
        const onTick = adapter.onTick
        const tick = await runStep('onTick', () => onTick(ctx))
        if (tick === 'closed') return { status: 'closed', ...outcomeTag }
        if ('fatal' in tick) return await failed(tick.fatal)
      }
    }
  } finally {
    controller.abort()
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}

/**
 * Opens an authentication window on `@fkn/lib` synchronously inside the caller's activation turn,
 * navigates to `adapter.entryUrl` at `'commit'` (or opens on it, with `adapter.sync`), drives optional
 * document/tick assists there and, with `adapter.popup`, in the windows that its website opens, and closes
 * the window once `adapter.isSignedIn` returns `true` so cloud jar cookies commit before resolving.
 */
export const openAuthWindow = <TSession = void>(
  adapter: AuthAdapter<TSession>,
  options: OpenAuthWindowOptions,
): Promise<AuthOutcome<TSession>> => {
  const client = resolveClient(options.client)
  if (!client) {
    options.onNotReady?.()
    return Promise.resolve({ status: 'not-ready' })
  }
  if (options.signal?.aborted) {
    return Promise.resolve({ status: 'closed' })
  }
  const cookies = resolveValue(options.cookies ?? adapter.cookies ?? 'persistent')
  const fallbackCookies = options.fallbackCookies ?? adapter.fallbackCookies
  let attachOptions: AttachWindowOptions
  try {
    attachOptions = buildAttachOptions(adapter, cookies)
  } catch (error) {
    return Promise.reject(error)
  }
  // Call attachFrame before any await so browser user activation is preserved for window.open.
  const attaching = client.attachFrame(attachOptions)
  return runAttachedWindow(adapter, options, client, cookies, fallbackCookies, attaching)
}
