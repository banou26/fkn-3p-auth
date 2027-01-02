import type { AttachCookies, CategoryRequest, WindowFrame } from '@fkn/lib'

import {
  ExtensionOperationUnsupportedError,
  ExtensionOutdatedError,
  FrameWindowBlockedError,
  FrameWindowRefusedError,
  isLocatorInvalid,
  isLocatorUnsupported,
  isPermissionDenied,
  LOCATOR_DENIED,
  LOCATOR_INVALID,
  LOCATOR_UNSUPPORTED,
  PERMISSION_DENIED,
} from '@fkn/lib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { openAuthWindow, type AuthAdapter, type AuthStepContext, type FknClient } from '../src'

const clientWith = (attachFrame: unknown): FknClient =>
  ({ attachFrame, isLocatorInvalid, isLocatorUnsupported, isPermissionDenied }) as unknown as FknClient

// @fkn/lib's locator and consent errors are plain Errors told apart by name, which is all its guards read
const libError = (name: string, message = name) => Object.assign(new Error(message), { name })

const hung = <T>(run: Promise<T>) => Promise.race([run, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 500))])

type FakeWindowControl = {
  frame: WindowFrame
  close: ReturnType<typeof vi.fn>
  goto: ReturnType<typeof vi.fn>
  on: ReturnType<typeof vi.fn>
  end: () => void
  emitDocument: (origin: string) => void
  documentListenerCount: () => number
  emitPopup: (popup: WindowFrame) => void
  popupListenerCount: () => number
  events: string[]
}

const fakeWindow = ({
  backend = 'cloud',
  commitMs = 0,
  tellsOfPopups = true,
  gotoImpl,
}: {
  backend?: 'cloud' | 'extension' | undefined
  commitMs?: number
  tellsOfPopups?: boolean
  gotoImpl?: (url: string, options?: unknown) => Promise<void>
} = {}): FakeWindowControl => {
  const events: string[] = []
  const docListeners = new Set<(event: { type: 'document', origin: string }) => void>()
  const popupListeners = new Set<(event: { type: 'popup', popup: WindowFrame }) => void>()
  let resolveClosed!: () => void
  let isClosed = false
  const closed = new Promise<void>((resolve) => {
    resolveClosed = () => {
      if (isClosed) return
      isClosed = true
      resolve()
    }
  })

  const close = vi.fn(async () => {
    if (commitMs > 0) await new Promise((resolve) => setTimeout(resolve, commitMs))
    events.push('closed-after-commit')
    resolveClosed()
  })

  const goto = vi.fn(async (url: string, options?: unknown) => {
    events.push(`goto:${url}`)
    if (gotoImpl) await gotoImpl(url, options)
  })

  const on = vi.fn((type: string, listener: (event: never) => void, opts?: { signal?: AbortSignal }) => {
    if (type === 'popup' && !tellsOfPopups) throw new TypeError("frame.on: the event type must be 'message' or 'document', not \"popup\"")
    if ((type !== 'document' && type !== 'popup') || opts?.signal?.aborted) return
    const listeners: Set<(event: never) => void> = type === 'document' ? docListeners : popupListeners
    listeners.add(listener)
    opts?.signal?.addEventListener('abort', () => {
      listeners.delete(listener)
    }, { once: true })
  })

  const frame = {
    backend: () => backend,
    goto,
    close,
    closed,
    on,
  } as unknown as WindowFrame

  return {
    frame,
    close,
    goto,
    on,
    end: resolveClosed,
    emitDocument: (origin: string) => {
      for (const listener of docListeners) listener({ type: 'document', origin })
    },
    documentListenerCount: () => docListeners.size,
    emitPopup: (popup: WindowFrame) => {
      for (const listener of popupListeners) listener({ type: 'popup', popup })
    },
    popupListenerCount: () => popupListeners.size,
    events,
  }
}

const baseAdapter = <TSession = void>(
  overrides: Partial<AuthAdapter<TSession>> = {},
): AuthAdapter<TSession> => ({
  id: 'site',
  entryUrl: 'https://example.test/login',
  domains: ['example.test'],
  pollMs: 1,
  readTimeoutMs: 50,
  isSignedIn: async () => false,
  ...overrides,
})

describe('openAuthWindow', () => {
  beforeEach(() => {
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('calls attachFrame synchronously before returning or awaiting anything', () => {
    const attachFrame = vi.fn(() => new Promise<WindowFrame>(() => {}))
    const client = clientWith(attachFrame)

    void openAuthWindow(baseAdapter({ domains: ['www.youtube.com', 'accounts.google.com'] }), { client })

    expect(attachFrame).toHaveBeenCalledTimes(1)
    expect(attachFrame).toHaveBeenCalledWith({
      window: {},
      domains: ['www.youtube.com', 'accounts.google.com'],
      cookies: 'persistent',
    })
  })

  it('returns not-ready and invokes onNotReady when client getter yields undefined', async () => {
    const onNotReady = vi.fn()
    const outcome = await openAuthWindow(baseAdapter(), {
      client: () => undefined,
      onNotReady,
    })

    expect(outcome).toEqual({ status: 'not-ready' })
    expect(onNotReady).toHaveBeenCalledTimes(1)
  })

  it('returns closed immediately without attaching when signal is already aborted', async () => {
    const attachFrame = vi.fn()
    const controller = new AbortController()
    controller.abort()

    const outcome = await openAuthWindow(baseAdapter(), {
      client: clientWith(attachFrame),
      signal: controller.signal,
    })

    expect(outcome).toEqual({ status: 'closed' })
    expect(attachFrame).not.toHaveBeenCalled()
  })

  it('forwards partial window dimensions and rejects permission reasons over 100 chars up front', async () => {
    const attachFrame = vi.fn(() => new Promise<WindowFrame>(() => {}))
    const client = clientWith(attachFrame)

    void openAuthWindow(baseAdapter({ window: { width: 1080 } }), { client })
    expect(attachFrame).toHaveBeenLastCalledWith({
      window: { width: 1080 },
      domains: ['example.test'],
      cookies: 'persistent',
    })

    const tooLong: CategoryRequest[] = [{ category: 'interaction', reason: 'x'.repeat(101) }]
    await expect(openAuthWindow(baseAdapter({ permissions: tooLong }), { client })).rejects.toThrow(TypeError)
    expect(attachFrame).toHaveBeenCalledTimes(1)
  })

  it('maps attach errors, and tells a window that was gone before FKN had it from one that was refused', async () => {
    const mkClient = (err: Error) => clientWith(vi.fn(async () => { throw err }))

    expect(await openAuthWindow(baseAdapter(), { client: mkClient(new FrameWindowBlockedError()) })).toEqual({ status: 'blocked' })

    const refusedKnown = new FrameWindowRefusedError('jar-unreachable')
    expect(await openAuthWindow(baseAdapter(), { client: mkClient(refusedKnown) })).toEqual({
      status: 'unsupported',
      reason: 'refused',
      refusalReason: 'jar-unreachable',
      error: refusedKnown,
    })

    const refusedUnknown = new FrameWindowRefusedError('future-code')
    expect(await openAuthWindow(baseAdapter(), { client: mkClient(refusedUnknown) })).toEqual({
      status: 'unsupported',
      reason: 'refused',
      refusalReason: 'unknown',
      error: refusedUnknown,
    })

    const unsupported = new ExtensionOperationUnsupportedError('attachWindow', 4)
    expect(await openAuthWindow(baseAdapter(), { client: mkClient(unsupported) })).toEqual({
      status: 'unsupported',
      reason: 'extension-unsupported',
      error: unsupported,
    })

    const outdated = new ExtensionOutdatedError(3, 5)
    expect(await openAuthWindow(baseAdapter(), { client: mkClient(outdated) })).toEqual({
      status: 'unsupported',
      reason: 'extension-unsupported',
      error: outdated,
    })

    const gone = libError(LOCATOR_UNSUPPORTED, 'cloud.attachFrame: the window closed before it connected')
    expect(await openAuthWindow(baseAdapter(), { client: mkClient(gone) })).toEqual({ status: 'closed', error: gone })

    const otherOperation = Object.assign(libError(LOCATOR_UNSUPPORTED), { operation: 'storageState' })
    for (const error of [libError(LOCATOR_DENIED), otherOperation, libError(LOCATOR_INVALID), libError(PERMISSION_DENIED)]) {
      expect(await openAuthWindow(baseAdapter(), { client: mkClient(error) })).toEqual({ status: 'failed', error })
    }

    const unexpected = new Error('unexpected failure')
    expect(await openAuthWindow(baseAdapter(), { client: mkClient(unexpected) })).toEqual({ status: 'failed', error: unexpected })
  })

  it('answers an abort while FKN still opens the window at once, and closes the window once it is there', async () => {
    let handOver!: (frame: WindowFrame) => void
    const attachFrame = vi.fn(() => new Promise<WindowFrame>((resolve) => { handOver = resolve }))
    const onOpen = vi.fn()
    const controller = new AbortController()
    const run = openAuthWindow(baseAdapter(), { client: clientWith(attachFrame), signal: controller.signal, onOpen })
    controller.abort()
    expect(await hung(run)).toEqual({ status: 'closed' })

    const win = fakeWindow()
    handOver(win.frame)
    await vi.waitFor(() => expect(win.close).toHaveBeenCalledTimes(1))
    expect(onOpen).not.toHaveBeenCalled()
    expect(win.goto).not.toHaveBeenCalled()
  })

  it('reports a goto a gate refused as failed while the window is still open', async () => {
    const denied = libError(LOCATOR_DENIED, 'goto: this host is not allowed')
    const win = fakeWindow({ gotoImpl: async () => { throw denied } })
    expect(await openAuthWindow(baseAdapter(), { client: clientWith(vi.fn(async () => win.frame)) })).toEqual({
      status: 'failed',
      backend: 'cloud',
      error: denied,
    })
    expect(win.close).toHaveBeenCalledTimes(1)
  })

  it('reports a failed or stalled extractSession as failed, never authed', async () => {
    const extractError = new Error('token missing')
    const rejecting = fakeWindow()
    expect(await openAuthWindow(
      baseAdapter<string>({ isSignedIn: async () => true, extractSession: async () => { throw extractError } }),
      { client: clientWith(vi.fn(async () => rejecting.frame)) },
    )).toEqual({ status: 'failed', backend: 'cloud', error: extractError })
    expect(rejecting.close).toHaveBeenCalledTimes(1)

    const stalled = fakeWindow()
    const outcome = await openAuthWindow(
      baseAdapter<string>({ readTimeoutMs: 20, isSignedIn: async () => true, extractSession: () => new Promise<string>(() => {}) }),
      { client: clientWith(vi.fn(async () => stalled.frame)) },
    )
    expect(outcome.status).toBe('failed')
    expect((outcome as { error: Error }).error.name).toBe('TimeoutError')
    expect(stalled.close).toHaveBeenCalledTimes(1)
  })

  it('latches once only after its action succeeds', async () => {
    const win = fakeWindow()
    let attempts = 0
    let ticks = 0
    const outcome = await openAuthWindow(
      baseAdapter({
        onTick: async (ctx) => {
          ticks += 1
          await ctx.once('click', async () => {
            attempts += 1
            if (attempts === 1) throw new Error('element detached')
          })
        },
        isSignedIn: async () => ticks >= 4,
      }),
      { client: clientWith(vi.fn(async () => win.frame)) },
    )
    expect(outcome).toEqual({ status: 'authed', backend: 'cloud' })
    expect(attempts).toBe(2)
  })

  it('ends as failed on a step error that cannot recover, and keeps polling through one that can', async () => {
    const refusal = libError(PERMISSION_DENIED, 'Permission denied: interaction on example.test')
    const refused = fakeWindow()
    expect(await openAuthWindow(
      baseAdapter({ isSignedIn: async () => { throw refusal } }),
      { client: clientWith(vi.fn(async () => refused.frame)) },
    )).toEqual({ status: 'failed', backend: 'cloud', error: refusal })

    const invalid = libError(LOCATOR_INVALID, 'click: selector must be a string')
    const broken = fakeWindow()
    expect(await openAuthWindow(
      baseAdapter({ onTick: async () => { throw invalid } }),
      { client: clientWith(vi.fn(async () => broken.frame)) },
    )).toEqual({ status: 'failed', backend: 'cloud', error: invalid })

    let reads = 0
    const offHost = fakeWindow()
    expect(await openAuthWindow(
      baseAdapter({
        isSignedIn: async () => {
          reads += 1
          if (reads < 3) throw libError(LOCATOR_DENIED, 'count: the window is on a host outside domains')
          return true
        },
      }),
      { client: clientWith(vi.fn(async () => offHost.frame)) },
    )).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('fails fast on LocatorUnsupportedError while the window is open, and reports closed once it closed', async () => {
    const unsupported = libError(LOCATOR_UNSUPPORTED, 'frame.addScriptTag: this render proxy predates addScriptTag; reload the app')
    const open = fakeWindow()
    expect(await hung(openAuthWindow(
      baseAdapter({ isSignedIn: async () => { throw unsupported } }),
      { client: clientWith(vi.fn(async () => open.frame)) },
    ))).toEqual({ status: 'failed', backend: 'cloud', error: unsupported })

    const closing = fakeWindow()
    expect(await hung(openAuthWindow(
      baseAdapter({
        isSignedIn: async () => {
          queueMicrotask(() => closing.end())
          throw libError(LOCATOR_UNSUPPORTED, 'cloud.attachFrame: the attached window closed; attach a fresh window')
        },
      }),
      { client: clientWith(vi.fn(async () => closing.frame)) },
    ))).toEqual({ status: 'closed', backend: 'cloud' })
  })

  it('retries a recoverable extractSession failure a bounded few ticks, and a failing close still returns authed', async () => {
    let calls = 0
    const settling = fakeWindow()
    expect(await openAuthWindow(
      baseAdapter<string>({
        isSignedIn: async () => true,
        extractSession: async () => {
          calls += 1
          if (calls === 1) throw libError(LOCATOR_DENIED, 'evaluate: the window is on a host outside domains')
          return 'token'
        },
      }),
      { client: clientWith(vi.fn(async () => settling.frame)) },
    )).toEqual({ status: 'authed', backend: 'cloud', session: 'token' })
    expect(calls).toBe(2)

    let attempts = 0
    const denied = libError(LOCATOR_DENIED, 'evaluate: the window is on a host outside domains')
    const neverSettles = fakeWindow()
    expect(await openAuthWindow(
      baseAdapter<string>({
        isSignedIn: async () => true,
        extractSession: async () => {
          attempts += 1
          throw denied
        },
      }),
      { client: clientWith(vi.fn(async () => neverSettles.frame)) },
    )).toEqual({ status: 'failed', backend: 'cloud', error: denied })
    expect(attempts).toBe(3)

    const closeFails = fakeWindow()
    closeFails.close.mockImplementation(async () => { throw new Error('close failed') })
    expect(await openAuthWindow(
      baseAdapter({ isSignedIn: async () => true }),
      { client: clientWith(vi.fn(async () => closeFails.frame)) },
    )).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('waits on an Infinity read timeout instead of timing out at once', async () => {
    const win = fakeWindow()
    const run = openAuthWindow(
      baseAdapter({
        readTimeoutMs: Number.POSITIVE_INFINITY,
        isSignedIn: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 30)),
      }),
      { client: clientWith(vi.fn(async () => win.frame)) },
    )
    expect(await Promise.race([run, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1_000))]))
      .toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('passes the latest document origin to each step', async () => {
    const win = fakeWindow()
    const seen: string[] = []
    let ticks = 0
    await openAuthWindow(
      baseAdapter({
        onTick: async (ctx) => {
          ticks += 1
          seen.push(ctx.origin)
          if (ticks === 1) win.emitDocument('https://accounts.google.com')
        },
        isSignedIn: async () => ticks >= 2,
      }),
      { client: clientWith(vi.fn(async () => win.frame)) },
    )
    expect(seen).toEqual(['', 'https://accounts.google.com'])
  })

  it('falls back in the same click from native to fallbackCookies only on attachWindow refusal', async () => {
    const win = fakeWindow({ backend: 'cloud' })
    const attachFrame = vi.fn(async (opts: { cookies?: AttachCookies }) => {
      if (opts.cookies === 'native') {
        throw new ExtensionOperationUnsupportedError('attachWindow', 4)
      }
      return win.frame
    })
    const seenPerms: AttachCookies[] = []

    const outcome = await openAuthWindow(
      baseAdapter({
        cookies: 'native',
        fallbackCookies: 'persistent',
        permissions: ({ cookies }) => {
          seenPerms.push(cookies)
          return [{ category: 'interaction', reason: `mode:${cookies}` }]
        },
        isSignedIn: async () => true,
      }),
      { client: clientWith(attachFrame) },
    )

    expect(outcome).toEqual({ status: 'authed', backend: 'cloud' })
    expect(seenPerms).toEqual(['native', 'persistent'])
    expect(attachFrame).toHaveBeenCalledTimes(2)

    // No cross-jar fallback when fallbackCookies is omitted.
    const noFallbackAttach = vi.fn(async () => {
      throw new ExtensionOperationUnsupportedError('attachWindow', 4)
    })
    const noFallbackOutcome = await openAuthWindow(
      baseAdapter({ cookies: 'native' }),
      { client: clientWith(noFallbackAttach) },
    )
    expect(noFallbackOutcome.status).toBe('unsupported')
    expect(noFallbackAttach).toHaveBeenCalledTimes(1)

    // Non-attachWindow operation refusal does not trigger fallbackCookies.
    const otherOpAttach = vi.fn(async () => {
      throw new ExtensionOperationUnsupportedError('cookies', 4)
    })
    const otherOpOutcome = await openAuthWindow(
      baseAdapter({ cookies: 'native', fallbackCookies: 'persistent' }),
      { client: clientWith(otherOpAttach) },
    )
    expect(otherOpOutcome.status).toBe('unsupported')
    expect(otherOpAttach).toHaveBeenCalledTimes(1)
  })

  it('navigates at commit, closes and reports goto failures as failed, and awaits close() commit before authed', async () => {
    const navigationError = new Error('navigation failed')
    const failing = fakeWindow({
      gotoImpl: async () => { throw navigationError },
    })
    expect(
      await openAuthWindow(baseAdapter(), {
        client: clientWith(vi.fn(async () => failing.frame)),
      }),
    ).toEqual({ status: 'failed', backend: 'cloud', error: navigationError })
    expect(failing.close).toHaveBeenCalledTimes(1)

    let polls = 0
    const slowClose = fakeWindow({ commitMs: 25 })
    const outcome = await openAuthWindow<{ tokenPresent: boolean }>(
      baseAdapter<{ tokenPresent: boolean }>({
        gotoTimeoutMs: 12_000,
        isSignedIn: async () => {
          polls += 1
          if (polls === 1) throw new Error('transient redirect reject')
          return polls >= 3
        },
        extractSession: async () => {
          slowClose.events.push('extracted')
          return { tokenPresent: true }
        },
      }),
      { client: clientWith(vi.fn(async () => slowClose.frame)) },
    )

    expect(slowClose.goto).toHaveBeenCalledWith('https://example.test/login', { waitUntil: 'commit', timeout: 12_000 })
    expect(outcome).toEqual({ status: 'authed', backend: 'cloud', session: { tokenPresent: true } })
    expect(slowClose.events).toEqual(['goto:https://example.test/login', 'extracted', 'closed-after-commit'])
  })

  it('bounds stalled isSignedIn checks and ends immediately when the window closes or signal aborts', async () => {
    const win = fakeWindow()
    const neverEndingRead = new Promise<boolean>(() => {})
    const promise = openAuthWindow(
      baseAdapter({
        pollMs: 1,
        readTimeoutMs: 20,
        isSignedIn: () => neverEndingRead,
      }),
      { client: clientWith(vi.fn(async () => win.frame)) },
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    win.end()
    expect(await promise).toEqual({ status: 'closed', backend: 'cloud' })

    const controller = new AbortController()
    const win2 = fakeWindow()
    const abortedPromise = openAuthWindow(
      baseAdapter({ pollMs: 50 }),
      {
        client: clientWith(vi.fn(async () => win2.frame)),
        signal: controller.signal,
      },
    )
    await vi.waitFor(() => expect(win2.goto).toHaveBeenCalled())
    controller.abort()
    expect(await abortedPromise).toEqual({ status: 'closed', backend: 'cloud' })
    expect(win2.close).toHaveBeenCalledTimes(1)
  })

  it('tracks once and cooldown step helpers and aborts superseded onDocument work', async () => {
    const win = fakeWindow()
    let clock = 1_000
    let ticks = 0
    let onceCalls = 0
    let cooldownCalls = 0
    const docSignals: { origin: string, abortedOnNext: boolean }[] = []
    let prevDocCtx: AuthStepContext | undefined

    const outcome = await openAuthWindow(
      baseAdapter({
        pollMs: 1,
        onDocument: async (ctx, origin) => {
          if (prevDocCtx) {
            docSignals.push({ origin, abortedOnNext: prevDocCtx.signal.aborted })
          }
          prevDocCtx = ctx
          if (origin === 'https://accounts.google.com') {
            throw new Error('non-fatal document listener error')
          }
        },
        onTick: async (ctx) => {
          ticks += 1
          await ctx.once('click-login', async () => {
            onceCalls += 1
          })
          if (ticks === 1) {
            win.emitDocument('https://www.youtube.com')
            await Promise.resolve()
          }
          if (ticks === 2) {
            win.emitDocument('https://accounts.google.com')
            await Promise.resolve()
          }
          await ctx.cooldown('step', 100, async () => {
            cooldownCalls += 1
          })
          if (ticks === 1) clock += 50
          if (ticks === 2) clock += 60
        },
        isSignedIn: async () => ticks >= 4,
      }),
      {
        client: clientWith(vi.fn(async () => win.frame)),
        now: () => clock,
      },
    )

    expect(outcome).toEqual({ status: 'authed', backend: 'cloud' })
    expect(onceCalls).toBe(1)
    expect(cooldownCalls).toBe(2)
    expect(docSignals).toEqual([{ origin: 'https://accounts.google.com', abortedOnNext: true }])
    expect(prevDocCtx?.signal.aborted).toBe(true)
    expect(win.documentListenerCount()).toBe(0)
  })

  it('clears bounded read timers immediately when the window closes before timeout', async () => {
    vi.useFakeTimers()
    const win = fakeWindow()
    const run = openAuthWindow(
      baseAdapter({
        pollMs: 10,
        readTimeoutMs: 4_000,
        isSignedIn: () => new Promise<boolean>(() => {}),
      }),
      { client: clientWith(vi.fn(async () => win.frame)) },
    )

    await vi.advanceTimersByTimeAsync(15)
    expect(vi.getTimerCount()).toBe(1)

    win.end()
    expect(await run).toEqual({ status: 'closed', backend: 'cloud' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns closed when goto rejects right as frame.closed settles, and reports a throwing onOpen as failed', async () => {
    const closingWin = fakeWindow({
      gotoImpl: async () => {
        queueMicrotask(() => closingWin.end())
        throw new Error('detached during goto')
      },
    })
    expect(
      await openAuthWindow(baseAdapter(), {
        client: clientWith(vi.fn(async () => closingWin.frame)),
      }),
    ).toEqual({ status: 'closed', backend: 'cloud' })
    expect(closingWin.close).not.toHaveBeenCalled()

    const onOpenWin = fakeWindow()
    const onOpenError = new Error('onOpen blew up')
    expect(
      await openAuthWindow(baseAdapter(), {
        client: clientWith(vi.fn(async () => onOpenWin.frame)),
        onOpen: () => {
          throw onOpenError
        },
      }),
    ).toEqual({ status: 'failed', backend: 'cloud', error: onOpenError })
    expect(onOpenWin.close).toHaveBeenCalledTimes(1)
  })
})

describe('openAuthWindow with a list of what the account may keep', () => {
  const sync = { cookies: ['session'] }
  const synced = (overrides: Partial<AuthAdapter> = {}) => baseAdapter({ cookies: 'synced', sync, ...overrides })
  const onItsPage = { window: { url: 'https://example.test/login' }, domains: ['example.test'], cookies: 'synced', sync }

  it('opens on the page the list is for, in the click, and sends the window nowhere itself', async () => {
    const win = fakeWindow()
    const attachFrame = vi.fn(async (_options: unknown) => win.frame)
    const run = openAuthWindow(synced({ window: { width: 480 }, isSignedIn: async () => true }), { client: clientWith(attachFrame) })

    expect(attachFrame.mock.calls).toStrictEqual([[{ ...onItsPage, window: { url: 'https://example.test/login', width: 480 } }]])
    expect(await run).toEqual({ status: 'authed', backend: 'cloud' })
    expect(win.goto).not.toHaveBeenCalled()
    expect(attachFrame).toHaveBeenCalledTimes(1)
  })

  it('opens blank and navigates as before without one', async () => {
    const win = fakeWindow()
    const attachFrame = vi.fn(async (_options: unknown) => win.frame)
    await openAuthWindow(baseAdapter({ cookies: 'synced', isSignedIn: async () => true }), { client: clientWith(attachFrame) })

    expect(attachFrame.mock.calls).toStrictEqual([[{ window: {}, domains: ['example.test'], cookies: 'synced' }]])
    expect(win.goto).toHaveBeenCalledTimes(1)
  })

  it('hands onDocument the page it opened on once, after onOpen, and then each later one with its origin', async () => {
    const win = fakeWindow()
    const seen: string[] = []
    let polls = 0
    await openAuthWindow(synced({
      onDocument: async (ctx, origin) => { seen.push(`document:${origin}`, `step:${ctx.origin}`) },
      isSignedIn: async () => {
        polls += 1
        if (polls === 1) win.emitDocument('https://id.example.test')
        return polls >= 3
      },
    }), { client: clientWith(vi.fn(async () => win.frame)), onOpen: () => { seen.push('open') } })

    expect(seen).toEqual(['open', 'document:', 'step:', 'document:https://id.example.test', 'step:https://id.example.test'])
  })

  it('says that FKN is outdated where its page cannot keep the list, and never opens a window without it', async () => {
    const error = Object.assign(libError(LOCATOR_UNSUPPORTED, 'cloud.attachFrame: this FKN page predates sync'), { operation: 'sync' })
    const attachFrame = vi.fn(async () => { throw error })

    expect(await openAuthWindow(synced({ fallbackCookies: 'persistent' }), { client: clientWith(attachFrame) }))
      .toEqual({ status: 'unsupported', reason: 'fkn-outdated', error })
    expect(attachFrame).toHaveBeenCalledTimes(1)
  })

  it('leaves the list out of a native window, and gives it to the cloud window that takes its place', async () => {
    const native = { window: {}, domains: ['example.test'], cookies: 'native' }
    const adapter = synced({ cookies: 'native', fallbackCookies: 'synced', isSignedIn: async () => true })

    const extension = fakeWindow({ backend: 'extension' })
    const attachNative = vi.fn(async (_options: unknown) => extension.frame)
    expect(await openAuthWindow(adapter, { client: clientWith(attachNative) })).toEqual({ status: 'authed', backend: 'extension' })
    expect(attachNative.mock.calls).toStrictEqual([[native]])
    expect(extension.goto).toHaveBeenCalledTimes(1)

    const cloud = fakeWindow()
    const attachFrame = vi.fn(async (options: { cookies?: AttachCookies }) => {
      if (options.cookies === 'native') throw new ExtensionOperationUnsupportedError('attachWindow', 4)
      return cloud.frame
    })
    expect(await openAuthWindow(adapter, { client: clientWith(attachFrame) })).toEqual({ status: 'authed', backend: 'cloud' })
    expect(attachFrame.mock.calls).toStrictEqual([[native], [onItsPage]])
    expect(cloud.goto).not.toHaveBeenCalled()
  })
})

describe('the windows that a website opens', () => {
  const signIn = (adapter: Partial<AuthAdapter>, win = fakeWindow()) => {
    let isDone = false
    const attachFrame = vi.fn(async () => win.frame)
    const outcome = openAuthWindow(baseAdapter({ isSignedIn: async () => isDone, ...adapter }), { client: clientWith(attachFrame) })
    return { win, finish: () => { isDone = true; return hung(outcome) } }
  }
  const authed = { status: 'authed', backend: 'cloud' }
  const listening = (win: FakeWindowControl) => vi.waitFor(() => expect(win.popupListenerCount()).toBe(1))

  it('get the steps of `popup`, each with an origin, a `once` and a `cooldown` of its own, and no step of the app\'s own window', async () => {
    const names = new Map<WindowFrame, string>()
    const seen: string[] = []
    const ownSteps: WindowFrame[] = []
    const { win, finish } = signIn({
      onDocument: async ({ frame }) => { ownSteps.push(frame) },
      onTick: async ({ frame }) => { ownSteps.push(frame) },
      popup: {
        onDocument: async ({ frame, origin }, at) => { seen.push(`${names.get(frame)}: document ${origin === at ? at : 'unknown'}`) },
        onTick: async ({ frame, backend, cookies, origin, once, cooldown }) => {
          await once('press', async () => { seen.push(`${names.get(frame)}: once on ${origin}, ${backend}, ${cookies}`) })
          await cooldown('again', 60_000, async () => { seen.push(`${names.get(frame)}: cooldown`) })
        },
      },
    })
    await listening(win)
    const popups = ['first', 'second'].map((name) => {
      const popup = fakeWindow()
      names.set(popup.frame, name)
      win.emitPopup(popup.frame)
      return popup
    })
    // a page can take its time, and until then nobody knows whose it is
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen).toEqual([])
    for (const popup of popups) popup.emitDocument(`https://${names.get(popup.frame)}.test`)

    await vi.waitFor(() => expect(seen).toHaveLength(6))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen.toSorted()).toEqual(['first', 'second'].flatMap(name => [
      `${name}: cooldown`, `${name}: document https://${name}.test`, `${name}: once on https://${name}.test, cloud, persistent`,
    ]))
    expect(await finish()).toEqual(authed)
    expect(new Set(ownSteps)).toEqual(new Set([win.frame]))
    for (const popup of popups) expect(popup.close).not.toHaveBeenCalled()
  })

  it('never end the sign-in with what fails in them, and get their next steps all the same', async () => {
    let ticks = 0
    const { win, finish } = signIn({
      readTimeoutMs: 20,
      popup: {
        onDocument: async () => { throw libError(PERMISSION_DENIED) },
        onTick: async () => {
          ticks += 1
          if (ticks === 1) throw libError(PERMISSION_DENIED)
          if (ticks === 2) throw libError(LOCATOR_INVALID)
          if (ticks === 3) throw libError(LOCATOR_UNSUPPORTED)
          if (ticks === 4) await new Promise(() => {})
        },
      },
    })
    await listening(win)
    const popup = fakeWindow()
    win.emitPopup(popup.frame)
    popup.emitDocument('https://id.test')

    await vi.waitFor(() => expect(ticks).toBeGreaterThan(5))
    expect(await finish()).toEqual(authed)
  })

  it('are left alone once they close, and once the sign-in is over', async () => {
    const ticks = new Map<WindowFrame, number>()
    const signals = new Map<WindowFrame, AbortSignal[]>()
    const ticksOf = ({ frame }: FakeWindowControl) => ticks.get(frame) ?? 0
    const note = async ({ frame, signal }: AuthStepContext) => { signals.set(frame, [...signals.get(frame) ?? [], signal]) }
    const { win, finish } = signIn({
      popup: {
        onDocument: note,
        onTick: async (ctx) => {
          ticks.set(ctx.frame, (ticks.get(ctx.frame) ?? 0) + 1)
          await note(ctx)
        },
      },
    })
    await listening(win)
    const [closing, staying] = [fakeWindow(), fakeWindow()]
    for (const popup of [closing, staying]) {
      win.emitPopup(popup.frame)
      popup.emitDocument('https://id.test')
    }
    await vi.waitFor(() => expect(Math.min(ticksOf(closing), ticksOf(staying))).toBeGreaterThan(1))

    closing.end()
    await vi.waitFor(() => expect(signals.get(closing.frame)!.every(({ aborted }) => aborted)).toBe(true))
    expect([closing.documentListenerCount(), closing.popupListenerCount()]).toEqual([0, 0])
    const [last, before] = [ticksOf(closing), ticksOf(staying)]
    await vi.waitFor(() => expect(ticksOf(staying)).toBeGreaterThan(before + 2))
    expect(ticksOf(closing)).toBe(last)
    expect(signals.get(staying.frame)!.some(({ aborted }) => aborted)).toBe(false)

    expect(await finish()).toEqual(authed)
    expect(signals.get(staying.frame)!.every(({ aborted }) => aborted)).toBe(true)
    expect([staying, win].flatMap((one) => [one.documentListenerCount(), one.popupListenerCount()])).toEqual([0, 0, 0, 0])
    const end = ticksOf(staying)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ticksOf(staying)).toBe(end)
  })

  it('get the steps too where another such window opened them, also once that one is gone', async () => {
    const seen: string[] = []
    const { win, finish } = signIn({ popup: { onDocument: async (_, origin) => { seen.push(origin) } } })
    await listening(win)
    const [second, third] = [fakeWindow(), fakeWindow()]
    win.emitPopup(second.frame)
    second.emitPopup(third.frame)
    third.emitDocument('https://third.test')
    await vi.waitFor(() => expect(seen).toEqual(['https://third.test']))
    second.end()
    await vi.waitFor(() => expect(second.documentListenerCount()).toBe(0))
    third.emitDocument('https://next.test')
    await vi.waitFor(() => expect(seen).toEqual(['https://third.test', 'https://next.test']))
    expect(await finish()).toEqual(authed)
    expect(third.documentListenerCount()).toBe(0)
  })

  it('are asked for only by an adapter that has steps for them, and missed where `@fkn/lib` does not know of them', async () => {
    const without = signIn({ onDocument: async () => {} })
    expect(await without.finish()).toEqual(authed)
    expect(without.win.on.mock.calls.map(([type]) => type)).toEqual(['document'])

    const older = signIn({ popup: { onTick: async () => {} } }, fakeWindow({ tellsOfPopups: false }))
    expect(await older.finish()).toEqual(authed)
    expect(older.win.on.mock.calls.map(([type]) => type)).toEqual(['document', 'popup'])
  })
})
