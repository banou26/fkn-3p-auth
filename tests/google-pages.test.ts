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
const TRY = 'Try another way'

// Google's screens, cut down from what its public sign-in scripts of 2027-01-02 build: each in an element that names it (the method list
// has no name), with its actions.
const action = (jsname: string, label = '') => label && `<div jsname="${jsname}"><button type="button" jsname="LgbsSe"><span>${label}</span></button></div>`
const screen = (view: string, inside: string, { primary, secondary }: { primary?: string, secondary?: string } = {}) => `<c-wiz jsname="nUpftc"${view && ` data-view-id="${view}"`}><main jsname="bN97Pc">${inside}
  <div jsname="DH6Rkf"><div jsname="DhK0U"><div jsname="k77Iif">${action('Njthtb', primary)}</div><div jsname="QkNstf">${action('eBSUOb', secondary)}</div></div></div>
</main></c-wiz>`
const row = (type: string, label: string, does = 'selectchallenge') =>
  `<li><div role="link" tabindex="0" data-action="${does}" data-challengetype="${type}">${label}</div></li>`

const LIST = screen('', `<ul>
  ${row('53', 'Use your passkey')}
  ${row('1', 'Enter your password')}
  ${row('2', 'Use your Security Key')}
  ${row('32', 'Confirm your screen lock')}
  ${row('37', 'Get a one-time security code')}
  ${row('9', 'Get a verification code by text message')}
  ${row('39', 'Tap Yes on your phone')}
  ${row('53', TRY, 'accountrecovery')}
</ul>`)
const PASSWORD = screen('b5STy', '<input type="password">', { primary: 'Next', secondary: 'Forgot password?' })
const TRUST = '<div jsname="mFUPlc"><input type="checkbox" checked>Don’t ask again on this device</div>'
const PICTURE = '<figure data-illustration="passkey"></figure>'
// Google's own button after too many tries
const inText = (label: string) => `<button type="button" id="assistiveActionOutOfQuota">${label}</button>`
const PASSKEY = screen('qBGn2c', PICTURE + TRUST, { primary: 'Continue', secondary: TRY })

type Help = { backend?: AuthBackend | undefined, origin?: string, options?: GoogleAuthAdapterOptions, asked?: () => Promise<void> }

// The help on a page as it stands: what a person sees of its rows and buttons, and what was pressed for them once they had been `asked`.
const helpOn = async (html: string, { origin = G, options = {}, asked = async () => {}, ...rest }: Help = {}) => {
  const backend = 'backend' in rest ? rest.backend : 'cloud'
  const pressed: (string | undefined)[] = []
  const locator = (selector: string) => ({
    first: () => locator(selector),
    count: async () => document.querySelectorAll(selector).length,
    click: async ({ reason }: { reason?: string } = {}) => {
      await asked()
      const element = document.querySelector(selector)
      pressed.push(!reason ? 'no reason' : element?.matches('button:not([disabled])') ? element.textContent : 'no button')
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
  let ofDocument = new AbortController()
  const open = async (page: string) => {
    ofDocument.abort()
    ofDocument = new AbortController()
    document.head.innerHTML = ''
    document.body.innerHTML = page
    await adapter.onDocument?.(contextOf(ofDocument.signal), origin)
  }
  const context = contextOf(new AbortController().signal)
  const tick = async () => { await adapter.onTick?.(context) }
  await open(html)
  await tick()
  const shown = () => [...document.querySelectorAll<HTMLElement>('li > div, button, [jsname="mFUPlc"]')].filter((element) => {
    for (let at: HTMLElement | null = element; at; at = at.parentElement) if (getComputedStyle(at).display === 'none') return false
    return true
  }).map(element => element.textContent)
  return { pressed, shown, open, tick, adapter, contextOf }
}

it('hides the passkey, the security key and the screen lock from a list of methods, and leaves the choice to the person', async () => {
  const { pressed, shown } = await helpOn(LIST)
  expect(shown()).toEqual(['Enter your password', 'Get a one-time security code', 'Get a verification code by text message', 'Tap Yes on your phone', TRY])
  expect(pressed).toEqual([])
})

it.for([
  ['the passkey prompt', PASSKEY],
  ['the passkey prompt that lists the passkeys', screen('qBGn2c', TRUST, { secondary: TRY })],
  ['the screen that asks for the passkey at once', screen('gcew1d', TRUST, { secondary: TRY })],
  ['its error', screen('cmjrAf', TRUST, { primary: 'Try again', secondary: TRY })],
  ['the security key prompt', screen('sm58p', TRUST, { primary: 'Yes', secondary: TRY })],
  ['the screen that asks for the security key at once', screen('gm7v4', TRUST, { secondary: TRY })],
  ['the same on an iPhone', screen('oFSV3d', TRUST, { primary: 'Next', secondary: TRY })],
  ['the same in an iPhone app', screen('fYqIHe', TRUST, { secondary: TRY })],
  ['the error of the security key', screen('eKcTaf', TRUST, { primary: 'Try again', secondary: TRY })],
  ['the prompt for the screen lock', screen('W6QCib', TRUST, { primary: 'Continue', secondary: TRY })],
  ['its error too', screen('a0pUnb', TRUST, { primary: 'Try again', secondary: TRY })],
] as const)('goes on from %s', async ([, html]) => {
  const { pressed, shown } = await helpOn(html)
  expect(pressed).toEqual([TRY])
  expect(shown()).toEqual(['Don’t ask again on this device', TRY])
  expect(document.querySelector<HTMLInputElement>('input')?.checked).toBe(true)
})

it('waits while the password slides away, and leaves its actions', async () => {
  const { pressed, shown, tick } = await helpOn(PASSWORD + PASSKEY)
  expect(pressed).toEqual([])
  expect(shown()).toEqual(['Next', 'Forgot password?', 'Don’t ask again on this device', TRY])
  document.querySelector('[data-view-id="b5STy"]')?.remove()
  await tick()
  expect(pressed).toEqual([TRY])
})

it.for([
  ['the prompt slides away before the list', PASSKEY + LIST],
  ['the list slides away before the prompt', LIST + PASSKEY],
  ['the prompt slides away before another way', PASSKEY + PASSWORD],
  ['the methods stand on the prompt itself', screen('qBGn2c', LIST, { primary: 'Continue', secondary: TRY })],
] as const)('presses nothing while %s', async ([, html]) => {
  expect((await helpOn(html)).pressed).toEqual([])
})

it('takes only the button of a prompt when the page goes on while FKN asks the person', async () => {
  const password = screen('b5STy', inText('Forgot password?'), { primary: 'Next', secondary: 'Forgot password?' })
  const { pressed } = await helpOn(PASSKEY, { asked: async () => { document.body.innerHTML = password + PASSKEY } })
  expect(pressed).toEqual([TRY])
})

it('waits while Google works on a press', async () => {
  const { pressed, tick } = await helpOn(`<div jsname="rZHESd" aria-busy="true">${PASSKEY}</div>`)
  expect(pressed).toEqual([])
  document.querySelector('[jsname="rZHESd"]')?.removeAttribute('aria-busy')
  await tick()
  expect(pressed).toEqual([TRY])
})

it('takes the button in the text once Google has turned the others off', async () => {
  const locked = screen('qBGn2c', inText(TRY), { primary: 'Continue', secondary: TRY })
  expect((await helpOn(locked.replaceAll('jsname="LgbsSe"', 'disabled'))).pressed).toEqual([TRY])
})

it.for([
  ['the password', PASSWORD, ['Next', 'Forgot password?']],
  ['a one-time security code', screen('Ojhzv', '<figure data-illustration="securityKeyOtpInputId"></figure>', { primary: 'Next', secondary: TRY }), ['Next', TRY]],
] as const)('leaves the screen for %s as it is', async ([, html, actions]) => {
  const { pressed, shown } = await helpOn(html)
  expect(pressed).toEqual([])
  expect(shown()).toEqual(actions)
})

it.for([
  ['extension', G],
  [undefined, G],
  ['cloud', 'https://www.youtube.com'],
  ['cloud', 'http://accounts.google.com'],
  ['cloud', ''],
] as const)('leaves native and unconfirmed windows alone on backend %s and origin "%s"', async ([backend, origin]) => {
  for (const html of [PASSKEY, LIST]) {
    const { pressed } = await helpOn(html, { backend, origin })
    expect(pressed).toEqual([])
    expect(document.querySelector('style')).toBeNull()
  }
})

it.for(['passkeyPrompt', 'selectionList', 'tryAnotherWay'] as const)('presses nothing once an app has emptied %s', async (name) => {
  expect((await helpOn(PASSKEY, { options: { selectors: { [name]: '' } } })).pressed).toEqual([])
})

it("keeps the choices with hidePasskeyChoices: false and still goes on, and takes 'always' as 'cloud-only'", async () => {
  const kept = await helpOn(PASSKEY, { options: { hidePasskeyChoices: false } })
  expect(kept.shown()).toContain('Continue')
  expect(kept.pressed).toEqual([TRY])
  const always = await helpOn(PASSKEY, { options: { assistPasskey: 'always' } })
  expect(always.shown()).not.toContain('Continue')
  expect(always.pressed).toEqual([TRY])
})

it.for([
  ['the element around it', '[data-view-id="mine"]'],
  ['a mark inside it', '[data-illustration="passkey"]'],
] as const)('takes only the actions of a prompt that the app names itself, by %s', async ([, passkeyPrompt]) => {
  const mine = screen('mine', PICTURE, { primary: 'Continue', secondary: TRY })
  const asked = async () => { document.body.innerHTML = PASSWORD + mine }
  const { pressed, shown } = await helpOn(mine, { options: { selectors: { passkeyPrompt } }, asked })
  expect(pressed).toEqual([TRY])
  expect(shown()).toEqual(['Next', 'Forgot password?', TRY])
})

// happy-dom cannot tell the two apart. Browsers find a mark named from above its screen only by the first, and with the first alone Firefox
// kept "Next" hidden on the screen after the prompt
it('looks for a mark of the app in both ways that a browser needs', async () => {
  await helpOn(PASSKEY, { options: { selectors: { passkeyPrompt: 'body .mine' } } })
  const css = document.querySelector('style')?.textContent
  expect(css).toContain('[data-view-id]:has(:is(body .mine)), [data-view-id]:has(body .mine)')
})

it('presses nothing on the password while the text of a prompt slides away in there', async () => {
  const html = screen('mine', '', { primary: 'Continue', secondary: TRY }) + PASSWORD.replace('<input', `${PICTURE}<input`)
  const { pressed } = await helpOn(html, { options: { selectors: { passkeyPrompt: '[data-illustration="passkey"]' } } })
  expect(pressed).toEqual([])
})

it('presses four times at most, and counts a press that fails', async () => {
  let presses = 0
  const { tick } = await helpOn(PASSKEY, { asked: async () => { if (++presses > 1) throw new Error('the page moved on') } })
  for (let i = 0; i < 6; i += 1) await tick().catch(() => {})
  expect(presses).toBe(4)
})

it('helps on the next document of Google as well', async () => {
  const { pressed, shown, open, tick } = await helpOn(PASSWORD)
  await open(PASSKEY)
  await tick()
  expect(pressed).toEqual([TRY])
  expect(shown()).not.toContain('Continue')
})

it.for([G, 'https://www.youtube.com'])('keeps helping when an app hands on a document of %s that has already gone', async (late) => {
  const { pressed, tick, adapter, contextOf } = await helpOn(PASSWORD)
  await adapter.onDocument?.(contextOf(AbortSignal.abort(), late), late)
  document.body.innerHTML = PASSKEY
  await tick()
  expect(pressed).toEqual([TRY])
})
