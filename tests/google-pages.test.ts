// @vitest-environment happy-dom
// What the helper presses on pages as YouTube and Google send them (seen signed out on 2026-12-24), cut down to what is around their links,
// and on Google's method lists and the screens that ask for a passkey or a security key.
import type { AuthBackend, AuthStepContext } from '../src'
import type { GoogleAuthAdapterOptions } from '../src/google'

import { expect, it } from 'vite-plus/test'

import { createGoogleAuthAdapter, youtubeAuthAdapter } from '../src/google'

const pressedOn = async (origin: string, html: string): Promise<string[]> => {
  document.body.innerHTML = html
  const pressed: string[] = []
  const locator = (selector: string) => ({
    first: () => locator(selector),
    count: async () => document.querySelectorAll(selector).length,
    click: async () => { pressed.push(document.querySelector(selector)?.getAttribute('href') ?? 'no link') },
  })
  const run = async (action: () => Promise<void>) => {
    await action()
    return true
  }
  await youtubeAuthAdapter().onTick?.({
    frame: { locator, addStyleTag: async () => {} },
    backend: 'cloud',
    origin,
    once: (_key: string, action: () => Promise<void>) => run(action),
    cooldown: (_key: string, _ms: number, action: () => Promise<void>) => run(action),
  } as unknown as AuthStepContext)
  return pressed
}

it('presses Sign in at the top of YouTube, and no other link there or below', async () => {
  const youtube = (buttons: string) => `<ytd-app>
    <ytd-masthead><a id="logo" href="/"></a><div id="buttons">${buttons}</div></ytd-masthead>
    <ytd-browse><ytd-button-renderer><yt-button-shape><a href="/feed/trending"></a></yt-button-shape></ytd-button-renderer></ytd-browse>
  </ytd-app>`
  // the top fills in last, and not at all while the window is in the background
  expect(await pressedOn('https://www.youtube.com', youtube(''))).toEqual([])
  expect(await pressedOn('https://www.youtube.com', youtube(`
    <ytd-topbar-menu-button-renderer><a tabindex="-1"><button aria-label="Settings"></button></a></ytd-topbar-menu-button-renderer>
    <ytd-button-renderer><yt-button-shape><a href="https://accounts.google.com/ServiceLogin" aria-label="Sign in"></a></yt-button-shape></ytd-button-renderer>
  `))).toEqual(['https://accounts.google.com/ServiceLogin'])
})

// Google has two builds of the page that refuses a sign-in, both with the same names
const BUILDS = {
  plain: (paragraphs: string[]) => `<form>
    <section><div jsname="MZArnb"><div jsname="x2WF9">${paragraphs.map((text) => `<p>${text}</p>`).join('')}</div><input type="hidden" id="identifierId"></div></section>
    <a href="/restart" jsname="Njthtb" id="next">Try again</a>
  </form>`,
  material: (paragraphs: string[]) => `<main>
    <section><header></header><div jsname="MZArnb"><div><div jsname="x2WF9">${paragraphs.map((text) => `<div>${text}</div>`).join('')}</div><input type="hidden" id="identifierId"></div></div></section>
    <div jsname="Njthtb" id="next"><div jsname="LgbsSe"><span>Try again</span><a href="/restart" jsname="hSRGPd"></a></div></div>
  </main>`,
}
const HELP = '<a href="https://support.google.com/accounts/answer/1" jsname="ngKiOe" target="_blank">Learn more</a>'

it.for([
  ['this browser may not be secure', ['/restart'], [`This browser or app may not be secure. ${HELP}`, 'Try using a different browser.']],
  ['cookies are disabled', [], [`Your browser has cookies disabled. ${HELP}`]],
  ['a security key is needed', [], [
    'You can’t sign in without a registered security key. <a href="https://support.google.com/accounts/answer/1" target="_blank">Learn more</a>',
    `You can either:<ul><li>Register a security key, or</li><li>Turn on 2-Step Verification instead. ${HELP}</li></ul>`,
  ]],
  ['an account is being recovered', [], ['Reply to your Google support email.', `Follow the steps to ${HELP}.`, '']],
  ['Google could not tell whose account it is', [], ['Google couldn’t verify this account belongs to you.']],
] as const)('presses Try again only where it helps: %s', async ([, pressed, paragraphs]) => {
  expect(await pressedOn('https://accounts.google.com', BUILDS.plain([...paragraphs]))).toEqual(pressed)
  expect(await pressedOn('https://accounts.google.com', BUILDS.material([...paragraphs]))).toEqual(pressed)
})

const G = 'https://accounts.google.com'

// Google's screens, cut down from what its public sign-in scripts of 2027-01-02 build: each in an element that names it (the method list
// has no name), with its actions.
const action = (jsname: string, label: string) => `<div jsname="${jsname}"><button type="button" jsname="LgbsSe"><span>${label}</span></button></div>`
const screen = (view: string, inside: string, { primary, secondary }: { primary?: string, secondary?: string } = {}) => `<c-wiz${view && ` data-view-id="${view}"`}><main jsname="bN97Pc">${inside}
  <div jsname="DH6Rkf">${secondary ? `<div jsname="QkNstf">${action('eBSUOb', secondary)}</div>` : ''}${primary ? `<div jsname="DhK0U">${action('Njthtb', primary)}</div>` : ''}</div>
</main></c-wiz>`
const row = (type: string, label: string, does = 'selectchallenge') =>
  `<li><div role="link" tabindex="0" data-action="${does}" data-challengetype="${type}">${label}</div></li>`

const LIST = screen('', `<ul>
  ${row('53', 'Use your passkey')}
  ${row('1', 'Enter your password')}
  ${row('2', 'Use your Security Key')}
  ${row('37', 'Get a one-time security code')}
  ${row('9', 'Get a verification code by text message')}
  ${row('39', 'Tap Yes on your phone')}
  ${row('53', 'Try another way', 'accountrecovery')}
</ul>`)
const PASSWORD = screen('b5STy', '<input type="password">', { primary: 'Next', secondary: 'Forgot password?' })
const TRUST = '<div jsname="mFUPlc"><input type="checkbox" checked>Don’t ask again on this device</div>'
const PASSKEY = screen('qBGn2c', `<figure data-illustration="passkey"></figure>${TRUST}`, { primary: 'Continue', secondary: 'Try another way' })

type Help = { backend?: AuthBackend | undefined, origin?: string, options?: GoogleAuthAdapterOptions, press?: () => Promise<void> }

// The help on a page as it stands: what a person sees of its rows and buttons, and what was pressed for them.
const helpOn = async (html: string, { origin = G, options = {}, press = async () => {}, ...rest }: Help = {}) => {
  const backend = 'backend' in rest ? rest.backend : 'cloud'
  document.head.innerHTML = ''
  document.body.innerHTML = html
  const pressed: (string | undefined)[] = []
  const locator = (selector: string) => ({
    first: () => locator(selector),
    count: async () => document.querySelectorAll(selector).length,
    click: async () => {
      pressed.push(document.querySelector(selector)?.textContent)
      await press()
    },
  })
  const addStyleTag = async ({ content }: { content: string }) => {
    document.head.append(Object.assign(document.createElement('style'), { textContent: content }))
  }
  const run = async (work: () => Promise<void>) => {
    await work()
    return true
  }
  const contextOf = (signal: AbortSignal, at = origin) => ({
    frame, backend, cookies: 'persistent', origin: at, signal,
    once: (_key: string, work: () => Promise<void>) => run(work),
    cooldown: (_key: string, _ms: number, work: () => Promise<void>) => run(work),
  }) as unknown as AuthStepContext
  const frame = { backend: () => backend, locator, addStyleTag }
  const adapter = createGoogleAuthAdapter({ loginLinkSelector: '', assistRejectedBrowser: 'off', ...options })
  const context = contextOf(new AbortController().signal)
  await adapter.onDocument?.(context, origin)
  const tick = async () => { await adapter.onTick?.(context) }
  await tick()
  const shown = () => [...document.querySelectorAll<HTMLElement>('li > div, button, [jsname="mFUPlc"]')].filter((element) => {
    for (let at: HTMLElement | null = element; at; at = at.parentElement) if (getComputedStyle(at).display === 'none') return false
    return true
  }).map(element => element.textContent)
  return { pressed, shown, tick, adapter, contextOf }
}

it('hides the passkey and the security key from a list of methods, and leaves the choice to the person', async () => {
  const { pressed, shown } = await helpOn(LIST)
  expect(shown()).toEqual([
    'Enter your password', 'Get a one-time security code', 'Get a verification code by text message', 'Tap Yes on your phone', 'Try another way',
  ])
  expect(pressed).toEqual([])
})

it.for([
  ['the passkey prompt', 'qBGn2c', 'Continue'],
  ['the passkey prompt that lists the passkeys', 'qBGn2c', undefined],
  ['the screen that asks for the passkey at once', 'gcew1d', undefined],
  ['its error', 'cmjrAf', 'Try again'],
  ['the security key prompt', 'sm58p', 'Yes'],
  ['the screen that asks for the security key at once', 'gm7v4', undefined],
  ['the same on an iPhone', 'oFSV3d', undefined],
  ['its error', 'eKcTaf', 'Try again'],
] as const)('goes on from %s (%s)', async ([, view, primary]) => {
  const { pressed, shown } = await helpOn(screen(view, TRUST, { ...(primary ? { primary } : {}), secondary: 'Try another way' }))
  expect(pressed).toEqual(['Try another way'])
  expect(shown()).toEqual(['Don’t ask again on this device', 'Try another way'])
  expect(document.querySelector<HTMLInputElement>('input')?.checked).toBe(true)
})

it.for([
  ['forward', PASSWORD + PASSKEY],
  ['back', PASSKEY + PASSWORD],
] as const)('presses the button of the prompt while Google slides %s between it and the password', async ([, html]) => {
  const { pressed, shown } = await helpOn(html)
  expect(pressed).toEqual(['Try another way'])
  expect(shown()).toEqual(expect.arrayContaining(['Next', 'Forgot password?']))
  expect(shown()).not.toContain('Continue')
})

it.for([
  ['the password', PASSWORD, ['Forgot password?', 'Next']],
  ['a one-time security code', screen('Ojhzv', '<figure data-illustration="securityKeyOtpInputId"></figure>', { primary: 'Next', secondary: 'Try another way' }), ['Try another way', 'Next']],
] as const)('leaves the screen for %s as it is', async ([, html, actions]) => {
  const { pressed, shown } = await helpOn(html)
  expect(pressed).toEqual([])
  expect(shown()).toEqual(actions)
})

it.for([
  ['extension', G],
  [undefined, G],
  ['cloud', 'https://www.youtube.com'],
  ['cloud', ''],
] as const)('leaves native and unconfirmed windows alone on backend %s and origin "%s"', async ([backend, origin]) => {
  for (const html of [PASSKEY, LIST]) {
    const { pressed } = await helpOn(html, { backend, origin })
    expect(pressed).toEqual([])
    expect(document.querySelector('style')).toBeNull()
  }
})

it("keeps the choices with hidePasskeyChoices: false and still goes on, and takes 'always' as 'cloud-only'", async () => {
  const kept = await helpOn(PASSKEY, { options: { hidePasskeyChoices: false } })
  expect(kept.shown()).toContain('Continue')
  expect(kept.pressed).toEqual(['Try another way'])
  const always = await helpOn(PASSKEY, { options: { assistPasskey: 'always' } })
  expect(always.shown()).not.toContain('Continue')
  expect(always.pressed).toEqual(['Try another way'])
})

it('looks for the actions inside a prompt that the app names itself', async () => {
  const html = screen('mine', '', { primary: 'Continue', secondary: 'Try another way' }) + PASSWORD
  const { pressed, shown } = await helpOn(html, { options: { selectors: { passkeyPrompt: '[data-view-id="mine"]' } } })
  expect(pressed).toEqual(['Try another way'])
  expect(shown()).toEqual(['Try another way', 'Forgot password?', 'Next'])
})

it('presses four times at most, and counts a press that fails', async () => {
  let presses = 0
  const { pressed, tick } = await helpOn(PASSKEY, { press: async () => { if (++presses > 1) throw new Error('the page moved on') } })
  for (let i = 0; i < 6; i += 1) await tick().catch(() => {})
  expect(pressed).toHaveLength(4)
})

it.for([G, 'https://www.youtube.com'])('keeps helping when an app hands on a document of %s that has already gone', async (late) => {
  const { pressed, tick, adapter, contextOf } = await helpOn(PASSWORD)
  await adapter.onDocument?.(contextOf(AbortSignal.abort(), late), late)
  document.body.innerHTML = PASSKEY
  await tick()
  expect(pressed).toEqual(['Try another way'])
})
