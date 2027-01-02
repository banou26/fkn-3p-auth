import type { WindowFrame } from '@fkn/lib'

import { isLocatorInvalid, isLocatorUnsupported, isPermissionDenied, LOCATOR_DENIED, LOCATOR_INVALID } from '@fkn/lib'
import { describe, expect, it, vi } from 'vite-plus/test'

import { openAuthWindow, type AuthAdapter, type AuthBackend, type FknClient } from '../src'
import {
  createGoogleAuthAdapter,
  DEFAULT_GOOGLE_DOMAINS,
  DEFAULT_GOOGLE_INTERACTION_REASON,
  GOOGLE_PASSKEY_SELECTORS,
  GOOGLE_REJECTED_BROWSER_SELECTORS,
  googleAuthSteps,
  youtubeAuthAdapter,
} from '../src/google'

const clientWith = (attachFrame: unknown): FknClient =>
  ({ attachFrame, isLocatorInvalid, isLocatorUnsupported, isPermissionDenied }) as unknown as FknClient

type FakePageState = {
  visible: Set<string>
  avatarCount: number
}

const SIGN_IN_LINK = 'ytd-masthead ytd-button-renderer a'

// FKN counts a question by a text, or by a link or a label or a piece of one, as reading the page, which this window never asked for
const assertAsksByPart = (selector: string) => {
  if (!/[*^$~|]=|\[\s*(?:href|src|title|alt|aria-label)|text/i.test(selector)) return
  throw Object.assign(new Error(`${selector}: reads the page`), { name: LOCATOR_DENIED })
}

const fakeGoogleWindow = (backend: AuthBackend | undefined) => {
  const page: FakePageState = {
    visible: new Set([SIGN_IN_LINK]),
    avatarCount: 0,
  }
  const docListeners = new Set<(event: { type: 'document', origin: string }) => void>()
  const popupListeners = new Set<(event: { type: 'popup', popup: WindowFrame }) => void>()
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve })
  const clicks: { selector: string, reason?: string }[] = []
  const styles: { content?: string }[] = []
  const evaluate = vi.fn(async () => undefined)
  let styled = false
  const addStyleTag = vi.fn(async (opts: { content?: string }) => {
    styles.push(opts)
    styled = true
  })
  const close = vi.fn(async () => { resolveClosed() })
  const goto = vi.fn(async () => {})
  const fatalErrorSelectors = new Map<string, Error>()

  const makeLocator = (selector: string) => ({
    first: () => makeLocator(selector),
    // FKN's rule for a page that was styled and typed on: this person is always typing
    isVisible: async () => {
      if (styled) throw Object.assign(new Error('isVisible: not on a styled page someone typed on'), { name: LOCATOR_DENIED })
      return page.visible.has(selector)
    },
    count: async () => {
      assertAsksByPart(selector)
      const fatal = fatalErrorSelectors.get(selector)
      if (fatal) throw fatal
      return selector === '#avatar-btn' ? page.avatarCount : page.visible.has(selector) ? 1 : 0
    },
    click: vi.fn(async (opts?: { reason?: string }) => {
      assertAsksByPart(selector)
      clicks.push({ selector, ...(opts?.reason ? { reason: opts.reason } : {}) })
    }),
  })

  const frame = {
    backend: () => backend,
    goto,
    close,
    closed,
    evaluate,
    addStyleTag,
    locator: (selector: string) => makeLocator(selector),
    on: vi.fn((type: 'document' | 'popup', listener: (event: never) => void, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) return
      const listeners: Set<(event: never) => void> = type === 'document' ? docListeners : popupListeners
      listeners.add(listener)
      opts?.signal?.addEventListener('abort', () => { listeners.delete(listener) }, { once: true })
    }),
  } as unknown as WindowFrame

  return {
    frame,
    goto,
    page,
    clicks,
    styles,
    evaluate,
    addStyleTag,
    fatalErrorSelectors,
    emitDocument: (origin: string) => {
      styled = false
      for (const listener of docListeners) listener({ type: 'document', origin })
    },
    emitPopup: (popup: WindowFrame) => {
      for (const listener of popupListeners) listener({ type: 'popup', popup })
    },
  }
}

describe('Google auth adapter', () => {
  it('uses interaction-only permissions, includes accounts.google.com, clicks ServiceLogin without evaluate, and finishes on avatar', async () => {
    const win = fakeGoogleWindow('cloud')
    const attachFrame = vi.fn(async () => win.frame)
    const onTickSpy = vi.fn()
    const base = youtubeAuthAdapter({ pollMs: 1, readTimeoutMs: 50 })
    const adapter = {
      ...base,
      onTick: async (ctx: Parameters<NonNullable<typeof base.onTick>>[0]) => {
        onTickSpy()
        await base.onTick?.(ctx)
      },
    }

    const run = openAuthWindow(adapter, { client: clientWith(attachFrame) })

    expect(attachFrame).toHaveBeenCalledWith({
      window: {},
      domains: [...DEFAULT_GOOGLE_DOMAINS],
      cookies: 'persistent',
      permissions: [{ category: 'interaction', reason: DEFAULT_GOOGLE_INTERACTION_REASON }],
    })

    await vi.waitFor(() => expect(win.clicks.length).toBe(1))
    expect(win.clicks).toEqual([{ selector: SIGN_IN_LINK, reason: DEFAULT_GOOGLE_INTERACTION_REASON }])
    expect(win.evaluate).not.toHaveBeenCalled()

    // Ensure another tick on Google login does not re-click or require evaluation.
    win.page.visible.clear()
    await vi.waitFor(() => expect(onTickSpy.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(win.clicks).toHaveLength(1)

    win.page.avatarCount = 1
    expect(await run).toEqual({ status: 'authed', backend: 'cloud' })
    expect(win.styles).toEqual([])
  })

  it('takes what the account may keep of the sign-in along', () => {
    const sync = { cookies: ['session'] }
    expect(createGoogleAuthAdapter({ cookies: 'synced', sync }).sync).toBe(sync)
    expect(youtubeAuthAdapter()).not.toHaveProperty('sync')
  })

  it('refuses an interactionReason that is too long', () => {
    expect(() => createGoogleAuthAdapter({ interactionReason: 'r'.repeat(101) })).toThrow(TypeError)
  })

  it('guards against clicking Try another way on the selection screen, honors cooldown/cap, and isolates per-window counts', async () => {
    const passkeyCss = '[data-challengetype="39"] { display: none; }'
    const adapter = createGoogleAuthAdapter({
      pollMs: 1,
      stepCooldownMs: 100,
      maxTryAnotherWayClicks: 2,
      selectors: {
        passkeyPrompt: '.passkey-prompt',
        selectionList: '.challenge-selection',
        tryAnotherWay: 'button.try-another',
        passkeyChoiceCss: passkeyCss,
      },
    })

    const win = fakeGoogleWindow('cloud')
    let clock = 1_000
    const run = openAuthWindow(adapter, {
      client: clientWith(vi.fn(async () => win.frame)),
      now: () => clock,
    })

    // ServiceLogin is clicked on the entry page; the passkey CSS waits for an accounts.google.com document.
    await vi.waitFor(() => expect(win.clicks).toHaveLength(1))
    expect(win.addStyleTag).not.toHaveBeenCalled()

    // Arrival on /challenge/selection applies CSS via onDocument; selectionList must block Try another way click.
    win.page.visible.clear()
    win.page.visible.add('.passkey-prompt')
    win.page.visible.add('.challenge-selection')
    win.page.visible.add('button.try-another')
    win.emitDocument('https://accounts.google.com')
    await vi.waitFor(() => expect(win.addStyleTag).toHaveBeenCalledTimes(1))
    expect(win.addStyleTag).toHaveBeenCalledWith({
      content: `${passkeyCss}\n${GOOGLE_REJECTED_BROWSER_SELECTORS.hideCss}`,
    })
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(win.clicks).toHaveLength(1)

    // Leave selection screen -> clicks Try another way once, respects cooldown, then allows second click up to cap 2.
    win.page.visible.delete('.challenge-selection')
    await vi.waitFor(() => expect(win.clicks).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(win.clicks).toHaveLength(2)

    clock += 150
    await vi.waitFor(() => expect(win.clicks).toHaveLength(3))

    clock += 500
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(win.clicks).toHaveLength(3)

    win.page.avatarCount = 1
    expect(await run).toEqual({ status: 'authed', backend: 'cloud' })

    // Reusing the same adapter for a second window starts a fresh click budget via WeakMap.
    const win2 = fakeGoogleWindow('cloud')
    win2.page.visible.clear()
    win2.page.visible.add('.passkey-prompt')
    win2.page.visible.add('button.try-another')
    win2.goto.mockImplementation(async () => { win2.emitDocument('https://accounts.google.com') })
    const run2 = openAuthWindow(adapter, {
      client: clientWith(vi.fn(async () => win2.frame)),
      now: () => 5_000,
    })
    await vi.waitFor(() => expect(win2.clicks).toHaveLength(1))
    win2.page.avatarCount = 1
    expect(await run2).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it.for([
    ['extension', '', undefined],
    ['extension', '', 'cloud-only'],
    ['extension', '', 'always'],
    ['extension', 'https://accounts.google.com', 'always'],
    [undefined, 'https://accounts.google.com', undefined],
    [undefined, 'https://accounts.google.com', 'cloud-only'],
    [undefined, 'https://accounts.google.com', 'always'],
    ['cloud', '', 'cloud-only'],
    ['cloud', '', 'always'],
    ['cloud', 'https://www.youtube.com', 'always'],
    ['cloud', 'https://accounts.google.com', 'off'],
  ] as const)('leaves passkeys alone on backend %s, origin "%s", mode %s', async ([backend, origin, assistPasskey]) => {
    const win = fakeGoogleWindow(backend)
    win.goto.mockImplementation(async () => { win.emitDocument(origin) })
    const locate = vi.spyOn(win.frame, 'locator')
    win.page.visible.add('.passkey-prompt')
    win.page.visible.add('button.try-another')
    let checks = 0
    const adapter = createGoogleAuthAdapter({
      pollMs: 1,
      cookies: backend === 'extension' ? 'native' : 'persistent',
      loginLinkSelector: '',
      assistRejectedBrowser: 'off',
      assistPasskey,
      selectors: {
        passkeyPrompt: '.passkey-prompt',
        selectionList: '.challenge-selection',
        tryAnotherWay: 'button.try-another',
        passkeyChoiceCss: '.passkey-choice { display: none; }',
      },
      isSignedIn: async () => ++checks === 2,
    })
    const outcome = await openAuthWindow(adapter, { client: clientWith(vi.fn(async () => win.frame)) })
    expect(outcome.status).toBe('authed')
    expect(checks).toBe(2)
    expect.soft(win.addStyleTag).not.toHaveBeenCalled()
    expect.soft(locate).not.toHaveBeenCalled()
    expect(win.clicks).toEqual([])
  })

  it.for(['.list', '.prompt', '.alternative'])('stops at %s when the sign-in document changes', async (at) => {
    const win = fakeGoogleWindow('cloud')
    win.goto.mockImplementation(async () => { win.emitDocument('https://accounts.google.com') })
    win.page.visible.clear()
    win.page.visible.add('.prompt')
    win.page.visible.add('.alternative')
    const original = win.frame.locator.bind(win.frame)
    let navigated = false
    const afterNavigation: unknown[] = []
    vi.spyOn(win.frame, 'locator').mockImplementation(selector => {
      if (navigated) afterNavigation.push(selector)
      const locator = original(selector)
      if (selector === at && !navigated) {
        navigated = true
        win.emitDocument('')
      }
      return locator
    })
    let checks = 0
    const adapter = createGoogleAuthAdapter({
      pollMs: 1,
      loginLinkSelector: '',
      assistRejectedBrowser: 'off',
      selectors: { passkeyPrompt: '.prompt', selectionList: '.list', tryAnotherWay: '.alternative' },
      isSignedIn: async () => ++checks === 2,
    })
    const outcome = await openAuthWindow(adapter, { client: clientWith(vi.fn(async () => win.frame)) })
    expect(outcome.status).toBe('authed')
    expect(navigated).toBe(true)
    expect(afterNavigation).toEqual([])
    expect(win.clicks).toEqual([])
  })

  it('clicks ServiceLogin only on the entry origin and applies passkey CSS only on accounts.google.com', async () => {
    const passkeyCss = '.passkey-choice { display: none; }'
    const adapter = youtubeAuthAdapter({ pollMs: 1, selectors: { passkeyChoiceCss: passkeyCss } })

    const onAccounts = fakeGoogleWindow('cloud')
    // the entry page redirects straight to accounts.google.com, as for a signed-out session
    onAccounts.goto.mockImplementation(async () => {
      onAccounts.emitDocument('https://accounts.google.com')
    })
    const run = openAuthWindow(adapter, { client: clientWith(vi.fn(async () => onAccounts.frame)) })
    await vi.waitFor(() => expect(onAccounts.addStyleTag).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(onAccounts.clicks).toHaveLength(0)

    onAccounts.emitDocument('https://www.youtube.com')
    await vi.waitFor(() => expect(onAccounts.clicks).toHaveLength(1))
    expect(onAccounts.addStyleTag).toHaveBeenCalledTimes(1)
    onAccounts.page.avatarCount = 1
    expect(await run).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('does not click Try another way while the sign-in method list is present', async () => {
    const win = fakeGoogleWindow('cloud')
    win.page.visible.clear()
    win.page.visible.add(GOOGLE_PASSKEY_SELECTORS.passkeyPrompt)
    win.page.visible.add(GOOGLE_PASSKEY_SELECTORS.tryAnotherWay)
    win.page.visible.add(GOOGLE_PASSKEY_SELECTORS.selectionList)

    win.goto.mockImplementation(async () => { win.emitDocument('https://accounts.google.com') })
    const listAdapter = createGoogleAuthAdapter({ pollMs: 1 })
    const run = openAuthWindow(listAdapter, {
      client: clientWith(vi.fn(async () => win.frame)),
    })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(win.clicks).toHaveLength(0)
    win.page.avatarCount = 1
    expect(await run).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('honors rejected-browser retry cap, reveals after cooldown, and isolates per-window fallback state', async () => {
    const adapter = youtubeAuthAdapter({
      pollMs: 1,
      stepCooldownMs: 100,
      maxRejectedBrowserRetries: 2,
      assistPasskey: 'off',
    })

    const win = fakeGoogleWindow('cloud')
    let clock = 1_000
    win.goto.mockImplementation(async () => {
      win.emitDocument('https://accounts.google.com')
    })
    const run = openAuthWindow(adapter, {
      client: clientWith(vi.fn(async () => win.frame)),
      now: () => clock,
    })

    // Already hidden on initial accounts.google.com document (gen 1); simulate rejected screen.
    win.page.visible.clear()
    win.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
    win.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.retry)

    // Retry 1
    await vi.waitFor(() => expect(win.clicks).toHaveLength(1))
    expect(win.addStyleTag).toHaveBeenCalledTimes(1)

    // Within cooldown: no second click yet.
    clock += 50
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(win.clicks).toHaveLength(1)

    // Retry 2 after cooldown.
    clock += 60
    await vi.waitFor(() => expect(win.clicks).toHaveLength(2))

    // Immediately after retry 2 (still within cooldown): must NOT reveal yet while restart navigation settles.
    clock += 20
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(win.styles.filter((s) => s.content === GOOGLE_REJECTED_BROWSER_SELECTORS.revealCss)).toHaveLength(0)

    // Past cooldown on the same hidden document: reveals ONCE and never re-adds revealCss or clicks again.
    clock += 100
    await vi.waitFor(() => expect(win.styles.at(-1)?.content).toBe(GOOGLE_REJECTED_BROWSER_SELECTORS.revealCss))
    expect(win.addStyleTag).toHaveBeenCalledTimes(2)
    clock += 500
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(win.addStyleTag).toHaveBeenCalledTimes(2)
    expect(win.clicks).toHaveLength(2)

    // A new accounts.google.com document after retry budget exhaustion skips hideCss.
    win.emitDocument('https://accounts.google.com')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(win.addStyleTag).toHaveBeenCalledTimes(2)

    win.page.avatarCount = 1
    expect(await run).toEqual({ status: 'authed', backend: 'cloud' })

    // Second window reusing the same adapter receives a fresh retry budget and hides via tick fallback if onDocument didn't precede.
    const win2 = fakeGoogleWindow('cloud')
    win2.page.visible.clear()
    win2.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
    win2.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.retry)
    const run2 = openAuthWindow(adapter, {
      client: clientWith(vi.fn(async () => win2.frame)),
      now: () => 5_000,
    })
    await vi.waitFor(() => expect(win2.clicks).toHaveLength(1))
    expect(win2.styles).toEqual([{ content: GOOGLE_REJECTED_BROWSER_SELECTORS.hideCss }])
    win2.page.avatarCount = 1
    expect(await run2).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('respects dead-end guards, assistRejectedBrowser modes, hideRejectedBrowser, normalized retry caps, and custom selectors', async () => {
    // Marker visible without retry link: dead-end rejected screen keeps hiding off via :has(retry) and does not click.
    const deadEnd = fakeGoogleWindow('cloud')
    deadEnd.goto.mockImplementation(async () => {
      deadEnd.emitDocument('https://accounts.google.com')
    })
    deadEnd.page.visible.clear()
    deadEnd.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
    const deadEndRun = openAuthWindow(youtubeAuthAdapter({ pollMs: 1 }), {
      client: clientWith(vi.fn(async () => deadEnd.frame)),
    })
    await vi.waitFor(() => expect(deadEnd.addStyleTag).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(deadEnd.clicks).toHaveLength(0)
    deadEnd.page.avatarCount = 1
    expect(await deadEndRun).toEqual({ status: 'authed', backend: 'cloud' })

    // hideRejectedBrowser: false retries without injecting hideCss or revealCss.
    const noHide = fakeGoogleWindow('cloud')
    let noHideClock = 1_000
    noHide.page.visible.clear()
    noHide.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
    noHide.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.retry)
    const noHideRun = openAuthWindow(
      createGoogleAuthAdapter({ pollMs: 1, stepCooldownMs: 50, maxRejectedBrowserRetries: 1, hideRejectedBrowser: false, assistPasskey: 'off' }),
      { client: clientWith(vi.fn(async () => noHide.frame)), now: () => noHideClock },
    )
    await vi.waitFor(() => expect(noHide.clicks).toHaveLength(1))
    noHideClock += 100
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(noHide.addStyleTag).not.toHaveBeenCalled()
    noHide.page.avatarCount = 1
    expect(await noHideRun).toEqual({ status: 'authed', backend: 'cloud' })

    // Default assistRejectedBrowser ('cloud-only') and 'off' skip extension/cloud, while 'always' runs on extension.
    for (const [backend, assistRejectedBrowser, origin, expectActive] of [
      ['extension', undefined, '', false],
      ['cloud', 'off', 'https://accounts.google.com', false],
      ['extension', 'always', '', true],
    ] as const) {
      const modeWin = fakeGoogleWindow(backend)
      modeWin.goto.mockImplementation(async () => {
        modeWin.emitDocument(origin)
      })
      modeWin.page.visible.clear()
      modeWin.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
      modeWin.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.retry)
      const modeRun = openAuthWindow(
        createGoogleAuthAdapter({
          pollMs: 1,
          assistPasskey: 'off',
          ...(assistRejectedBrowser === undefined ? {} : { assistRejectedBrowser }),
        }),
        { client: clientWith(vi.fn(async () => modeWin.frame)), now: () => 1_000 },
      )
      await new Promise((resolve) => setTimeout(resolve, 20))
      if (expectActive) {
        await vi.waitFor(() => expect(modeWin.clicks).toHaveLength(1))
        expect(modeWin.addStyleTag).toHaveBeenCalledTimes(1)
      } else {
        expect(modeWin.addStyleTag).not.toHaveBeenCalled()
        expect(modeWin.clicks).toHaveLength(0)
      }
      modeWin.page.avatarCount = 1
      expect(await modeRun).toEqual({ status: 'authed', backend })
    }

    // Retry caps 0, -1, NaN, and Infinity disable rejected-browser hiding and retries; 1.5 floors to 1 retry.
    for (const badCap of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const capWin = fakeGoogleWindow('cloud')
      capWin.goto.mockImplementation(async () => {
        capWin.emitDocument('https://accounts.google.com')
      })
      capWin.page.visible.clear()
      capWin.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
      capWin.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.retry)
      const capRun = openAuthWindow(
        createGoogleAuthAdapter({ pollMs: 1, maxRejectedBrowserRetries: badCap, assistPasskey: 'off' }),
        { client: clientWith(vi.fn(async () => capWin.frame)) },
      )
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(capWin.addStyleTag).not.toHaveBeenCalled()
      expect(capWin.clicks).toHaveLength(0)
      capWin.page.avatarCount = 1
      expect(await capRun).toEqual({ status: 'authed', backend: 'cloud' })
    }

    const flooredWin = fakeGoogleWindow('cloud')
    let flooredClock = 1_000
    flooredWin.goto.mockImplementation(async () => {
      flooredWin.emitDocument('https://accounts.google.com')
    })
    flooredWin.page.visible.clear()
    flooredWin.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
    flooredWin.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.retry)
    const flooredRun = openAuthWindow(
      createGoogleAuthAdapter({ pollMs: 1, stepCooldownMs: 50, maxRejectedBrowserRetries: 1.5 }),
      { client: clientWith(vi.fn(async () => flooredWin.frame)), now: () => flooredClock },
    )
    await vi.waitFor(() => expect(flooredWin.clicks).toHaveLength(1))
    flooredClock += 100
    await vi.waitFor(() => expect(flooredWin.styles.at(-1)?.content).toBe(GOOGLE_REJECTED_BROWSER_SELECTORS.revealCss))
    expect(flooredWin.clicks).toHaveLength(1)
    flooredWin.page.avatarCount = 1
    expect(await flooredRun).toEqual({ status: 'authed', backend: 'cloud' })

    // Custom marker + retry derive matching hideCss/revealCss; explicit '' override disables CSS.
    const custom = fakeGoogleWindow('cloud')
    let customClock = 1_000
    custom.goto.mockImplementation(async () => {
      custom.emitDocument('https://accounts.google.com')
    })
    custom.page.visible.clear()
    custom.page.visible.add('a.help-custom')
    custom.page.visible.add('a.retry-custom')
    const customRun = openAuthWindow(
      createGoogleAuthAdapter({
        pollMs: 1,
        stepCooldownMs: 50,
        maxRejectedBrowserRetries: 1,
        assistPasskey: 'off',
        rejectedBrowserSelectors: { marker: 'a.help-custom', retry: 'a.retry-custom' },
      }),
      { client: clientWith(vi.fn(async () => custom.frame)), now: () => customClock },
    )
    await vi.waitFor(() => expect(custom.clicks).toEqual([{
      selector: 'a.retry-custom',
      reason: DEFAULT_GOOGLE_INTERACTION_REASON,
    }]))
    expect(custom.styles[0]?.content).toBe(
      'body:has(a.help-custom):has(a.retry-custom) > * { opacity: 0 !important; pointer-events: none !important; }',
    )
    customClock += 100
    await vi.waitFor(() => expect(custom.styles[1]?.content).toBe(
      'html body:has(a.help-custom):has(a.retry-custom) > * { opacity: 1 !important; pointer-events: auto !important; }',
    ))
    custom.page.avatarCount = 1
    expect(await customRun).toEqual({ status: 'authed', backend: 'cloud' })

    // Explicit empty hideCss / revealCss disables CSS injection while keeping retries active.
    const blankCss = fakeGoogleWindow('cloud')
    blankCss.goto.mockImplementation(async () => {
      blankCss.emitDocument('https://accounts.google.com')
    })
    blankCss.page.visible.clear()
    blankCss.page.visible.add('a.help-custom')
    blankCss.page.visible.add('a.retry-custom')
    const blankCssRun = openAuthWindow(
      createGoogleAuthAdapter({
        pollMs: 1,
        maxRejectedBrowserRetries: 1,
        assistPasskey: 'off',
        rejectedBrowserSelectors: { marker: 'a.help-custom', retry: 'a.retry-custom', hideCss: '', revealCss: '' },
      }),
      { client: clientWith(vi.fn(async () => blankCss.frame)) },
    )
    await vi.waitFor(() => expect(blankCss.clicks).toEqual([{
      selector: 'a.retry-custom',
      reason: DEFAULT_GOOGLE_INTERACTION_REASON,
    }]))
    expect(blankCss.addStyleTag).not.toHaveBeenCalled()
    blankCss.page.avatarCount = 1
    expect(await blankCssRun).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('presses Try again and Try another way on a page it styled, where FKN refuses to say what is visible', async () => {
    const win = fakeGoogleWindow('cloud')
    win.page.visible.clear()
    win.goto.mockImplementation(async () => { win.emitDocument('https://accounts.google.com') })
    const run = openAuthWindow(createGoogleAuthAdapter({
      pollMs: 1,
      selectors: {
        passkeyPrompt: '.passkey-prompt',
        selectionList: '.challenge-selection',
        tryAnotherWay: 'button.try-another',
      },
    }), { client: clientWith(vi.fn(async () => win.frame)), now: () => 1_000 })
    await vi.waitFor(() => expect(win.addStyleTag).toHaveBeenCalledTimes(1))
    await expect(win.frame.locator('body').isVisible()).rejects.toThrow('styled page')

    win.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
    win.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.retry)
    await vi.waitFor(() => expect(win.clicks.map(click => click.selector)).toEqual([GOOGLE_REJECTED_BROWSER_SELECTORS.retry]))

    win.page.visible.clear()
    win.page.visible.add('.passkey-prompt')
    win.page.visible.add('button.try-another')
    await vi.waitFor(() => expect(win.clicks.map(click => click.selector)).toEqual([
      GOOGLE_REJECTED_BROWSER_SELECTORS.retry,
      'button.try-another',
    ]))

    win.page.avatarCount = 1
    expect(await run).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('fails the window at once on an error that no later tick gets past', async () => {
    const fatalLocatorErr = Object.assign(new Error('invalid selector'), { name: LOCATOR_INVALID })
    const fatalLocatorWin = fakeGoogleWindow('cloud')
    fatalLocatorWin.page.visible.clear()
    fatalLocatorWin.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
    fatalLocatorWin.fatalErrorSelectors.set(GOOGLE_REJECTED_BROWSER_SELECTORS.marker, fatalLocatorErr)
    expect(await openAuthWindow(youtubeAuthAdapter({ pollMs: 1 }), {
      client: clientWith(vi.fn(async () => fatalLocatorWin.frame)),
    })).toEqual({ status: 'failed', backend: 'cloud', error: fatalLocatorErr })

    const fatalStyleErr = Object.assign(new Error('invalid style'), { name: LOCATOR_INVALID })
    const fatalStyleWin = fakeGoogleWindow('cloud')
    fatalStyleWin.page.visible.clear()
    fatalStyleWin.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.marker)
    fatalStyleWin.page.visible.add(GOOGLE_REJECTED_BROWSER_SELECTORS.retry)
    fatalStyleWin.addStyleTag.mockRejectedValueOnce(fatalStyleErr)
    expect(await openAuthWindow(youtubeAuthAdapter({ pollMs: 1 }), {
      client: clientWith(vi.fn(async () => fatalStyleWin.frame)),
    })).toEqual({ status: 'failed', backend: 'cloud', error: fatalStyleErr })
    expect(fatalStyleWin.clicks).toHaveLength(0)
  })
})

describe('Google in a second window that a website opens', () => {
  const { passkeyPrompt, tryAnotherWay, passkeyChoiceCss } = GOOGLE_PASSKEY_SELECTORS
  const { marker, retry, hideCss, revealCss } = GOOGLE_REJECTED_BROWSER_SELECTORS
  const STORE = 'https://store.test'
  const store = { entryUrl: `${STORE}/login`, domains: ['store.test', 'accounts.google.com'], pollMs: 1, readTimeoutMs: 50 }
  const press = (selector: string) => ({ selector, reason: DEFAULT_GOOGLE_INTERACTION_REASON })
  // time for a press too many
  const ticks = () => new Promise((resolve) => setTimeout(resolve, 30))
  const pressed = async (one: { clicks: unknown[] }, times: number) => {
    await vi.waitFor(() => expect(one.clicks.length).toBeGreaterThanOrEqual(times))
    await ticks()
  }

  // the window of a store with the adapter's steps, and the second one that its "Sign in with Google" opens
  const open = async (adapter: AuthAdapter) => {
    const win = fakeGoogleWindow('cloud')
    const popup = fakeGoogleWindow('cloud')
    const outcome = openAuthWindow(adapter, { client: clientWith(vi.fn(async () => win.frame)) })
    await vi.waitFor(() => expect(win.goto).toHaveBeenCalled())
    win.emitDocument(STORE)
    win.emitPopup(popup.frame)
    return { win, popup, finish: () => { win.page.avatarCount = 1; return outcome } }
  }

  it('gets the help of the adapter with a cap of its own, and no press on a sign-in link', async () => {
    const adapter = createGoogleAuthAdapter({ ...store, loginLinkSelector: SIGN_IN_LINK, stepCooldownMs: 0, maxTryAnotherWayClicks: 2 })
    const { win, popup, finish } = await open(adapter)
    // it shows a page of the store first, with the same link and the marks of Google's refusal, and the page is there before FKN tells whose it is
    popup.page.visible.add(marker).add(retry)
    await ticks()
    popup.emitDocument(STORE)
    await ticks()
    expect([popup.clicks, popup.styles]).toEqual([[], []])
    popup.page.visible.clear()

    for (const one of [win, popup]) {
      one.page.visible.add(passkeyPrompt).add(tryAnotherWay)
      one.emitDocument('https://accounts.google.com')
    }
    await pressed(win, 3)
    await pressed(popup, 2)
    expect(popup.clicks).toEqual([press(tryAnotherWay), press(tryAnotherWay)])
    expect(popup.styles).toEqual([{ content: `${passkeyChoiceCss}\n${hideCss}` }])
    // CONTROL: the app's own window, where the link is pressed once and the count is another one
    expect(win.clicks).toEqual([press(SIGN_IN_LINK), press(tryAnotherWay), press(tryAnotherWay)])
    expect(await finish()).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('gets the same from `googleAuthSteps` in the adapter of another site, where it is given as `popup`', async () => {
    const isSignedIn: AuthAdapter['isSignedIn'] = async (frame) => await frame.locator('#avatar-btn').count() > 0
    const steps = googleAuthSteps({ stepCooldownMs: 0, maxTryAnotherWayClicks: 1, maxRejectedBrowserRetries: 1 })
    const { win, popup, finish } = await open({ id: 'store', ...store, isSignedIn, popup: steps })
    for (const one of [win, popup]) {
      one.page.visible.add(passkeyPrompt).add(tryAnotherWay)
      one.emitDocument('https://accounts.google.com')
    }
    await pressed(popup, 1)
    expect(popup.clicks).toEqual([press(tryAnotherWay)])
    expect([win.clicks, win.styles]).toEqual([[], []])

    // "This browser or app may not be secure": tried again once, and then shown
    popup.page.visible = new Set([marker, retry])
    popup.emitDocument('https://accounts.google.com')
    await vi.waitFor(() => expect(popup.styles).toHaveLength(3))
    await ticks()
    expect(popup.clicks).toEqual([press(tryAnotherWay), press(retry)])
    expect(popup.styles.map(({ content }) => content)).toEqual([`${passkeyChoiceCss}\n${hideCss}`, `${passkeyChoiceCss}\n${hideCss}`, revealCss])
    expect(await finish()).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('gets nothing from steps that an adapter takes for the app\'s own window alone', async () => {
    const isSignedIn: AuthAdapter['isSignedIn'] = async (frame) => await frame.locator('#avatar-btn').count() > 0
    const { win, popup, finish } = await open({ id: 'store', ...store, isSignedIn, ...googleAuthSteps({ stepCooldownMs: 0, maxTryAnotherWayClicks: 1 }) })
    for (const one of [win, popup]) {
      one.page.visible.add(passkeyPrompt).add(tryAnotherWay)
      one.emitDocument('https://accounts.google.com')
    }
    await pressed(win, 1)
    expect(win.clicks).toEqual([press(tryAnotherWay)])
    expect([popup.clicks, popup.styles]).toEqual([[], []])
    expect(await finish()).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('keeps what it knows of one window apart from another that is open at the same time', async () => {
    const isSignedIn: AuthAdapter['isSignedIn'] = async (frame) => await frame.locator('#avatar-btn').count() > 0
    const steps = googleAuthSteps({ stepCooldownMs: 200, maxTryAnotherWayClicks: 1, maxRejectedBrowserRetries: 1 })
    const { win, popup, finish } = await open({ id: 'store', ...store, isSignedIn, popup: steps })
    const other = fakeGoogleWindow('cloud')
    win.emitPopup(other.frame)
    for (const one of [popup, other]) one.emitDocument('https://accounts.google.com')
    await ticks()

    // the other one goes on to the store, and the prompt in this one is still Google's
    other.emitDocument(STORE)
    await ticks()
    popup.page.visible.add(passkeyPrompt).add(tryAnotherWay)
    await pressed(popup, 1)

    // a new page in the other one while this one hides a refusal, which has to be shown again all the same
    popup.page.visible = new Set([marker, retry])
    popup.emitDocument('https://accounts.google.com')
    await pressed(popup, 2)
    other.emitDocument('https://accounts.google.com')
    await vi.waitFor(() => expect(popup.styles.at(-1)).toEqual({ content: revealCss }))
    expect([popup.clicks, other.clicks]).toEqual([[press(tryAnotherWay), press(retry)], []])
    expect(await finish()).toEqual({ status: 'authed', backend: 'cloud' })
  })

  it('refuses a reason that is too long, like the adapter', () => {
    expect(() => googleAuthSteps({ interactionReason: 'x'.repeat(201) })).toThrow(TypeError)
  })
})
