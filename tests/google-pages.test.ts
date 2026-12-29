// @vitest-environment happy-dom
// What the helper presses on pages as YouTube and Google send them (seen signed out on 2026-12-24), cut down to what is around their links,
// and on Google's method lists and passkey prompts as its 2026-12-30 sign-in templates build them.
import type { AuthBackend, AuthStepContext } from '../src'

import { expect, it } from 'vite-plus/test'

import { createGoogleAuthAdapter, GOOGLE_PASSKEY_SELECTORS, youtubeAuthAdapter } from '../src/google'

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

const challengeRow = (type: string | null, label: string): string => {
  const typeAttribute = type === null ? '' : ` data-challengetype="${type}"`
  return `<li class="aZvCDf"><div class="VV3oRb" role="link" tabindex="0" jsname="EBHGs" data-challengeid="0" data-action="selectchallenge" data-challengeunavailable="false" data-accountrecovery="false"${typeAttribute}>${label}</div></li>`
}

const METHOD_LIST_PAGE = `<div id="yDmH0d"><c-wiz jsrenderer="challenge"><main class="Svhjgc" jsname="bN97Pc">
  <ul class="Dl08I">
    ${challengeRow('53', 'Use your passkey')}
    ${challengeRow('1', 'Enter your password')}
    ${challengeRow('2', 'Use your Security Key')}
    ${challengeRow('37', 'Get a one-time security code <span>Sign in on another device with your passkey or security key to get a code</span>')}
    <li class="aZvCDf"><div class="VV3oRb" role="link" tabindex="0" jsname="ZPoTod" data-action="accountrecovery" data-accountrecovery="true" data-challengetype="53">Try another way</div></li>
  </ul>
</main></c-wiz></div>`

const PASSKEY_PROMPT_PAGE = (illustration: string): string => `<div id="yDmH0d"><c-wiz jsrenderer="challenge"><main class="Svhjgc" jsname="bN97Pc">
  <h1 class="vAV9bf" id="headingText" jsname="r4nke">Use your passkey to confirm it&#8217;s really you</h1>
  <figure class="LwQQGe" jsname="Ayj0Lb" aria-hidden="true" data-illustration="${illustration}"></figure>
  <div class="JYXaTc lUWEgd" jsname="DH6Rkf" data-is-consent="false" data-is-primary-action-disabled="false" data-is-secondary-action-disabled="false" data-primary-action-label="Continue" data-secondary-action-label="Try another way">
    <div class="FO2vFd" jsname="QkNstf"><div jscontroller="f8Gu1e" jsaction="click:cOuCgd;JIbuQc:JIbuQc;" jsname="eBSUOb" class="XjS9D TrZEUc mWv92d"><button type="button" jsname="LgbsSe"><span jsname="V67aGc">Try another way</span></button></div></div>
    <div class="O1Slxf" jsname="DhK0U"><div class="TNTaPb" jsname="k77Iif"><div jscontroller="f8Gu1e" jsaction="click:cOuCgd;JIbuQc:JIbuQc;" jsname="Njthtb" class="XjS9D TrZEUc"><button type="button" jsname="LgbsSe"><span jsname="V67aGc">Continue</span></button></div></div></div>
  </div>
  <div class="myYH1 g9Mx" jscontroller="clOb9b" jsname="mFUPlc">Don&#8217;t ask again on this device</div>
</main></c-wiz></div>`

const runGoogleAssist = async (
  html: string,
  options: { backend?: AuthBackend | undefined, origin?: string } = {},
) => {
  const backend = 'backend' in options ? options.backend : 'cloud'
  const origin = options.origin ?? G
  document.body.innerHTML = html
  const clicked: string[] = []
  const styles: string[] = []
  const locator = (selector: string) => ({
    first: () => locator(selector),
    count: async () => document.querySelectorAll(selector).length,
    click: async () => { clicked.push(selector) },
  })
  const frame = {
    backend: () => backend,
    locator,
    addStyleTag: async ({ content }: { content?: string } = {}) => { styles.push(content ?? '') },
  }
  const action = async (work: () => Promise<void>) => {
    await work()
    return true
  }
  const ctx = {
    frame,
    backend,
    cookies: 'persistent',
    origin,
    signal: new AbortController().signal,
    once: (_key: string, work: () => Promise<void>) => action(work),
    cooldown: (_key: string, _ms: number, work: () => Promise<void>) => action(work),
  } as unknown as AuthStepContext
  const adapter = createGoogleAuthAdapter({ pollMs: 1, loginLinkSelector: '', assistRejectedBrowser: 'off' })
  await adapter.onDocument?.(ctx, origin)
  await adapter.onTick?.(ctx)
  return { clicked, styles }
}

it('hides unavailable choices on the method list and leaves the person to choose', async () => {
  const { clicked, styles } = await runGoogleAssist(METHOD_LIST_PAGE)
  expect(clicked).toEqual([])
  expect(styles).toEqual([GOOGLE_PASSKEY_SELECTORS.passkeyChoiceCss])
  expect(document.querySelectorAll('[data-challengetype="53"]')).toHaveLength(2)
  expect(document.querySelectorAll('[data-challengetype="53"][data-action="selectchallenge"]')).toHaveLength(1)
  expect(document.querySelector('[data-challengetype="2"][data-action="selectchallenge"]')).not.toBeNull()
  expect(document.querySelector('[data-challengetype="1"]')).not.toBeNull()
  expect(document.querySelector('[data-challengetype="37"]')).not.toBeNull()
  expect(document.querySelector('[data-action="accountrecovery"]')?.textContent).toBe('Try another way')
  expect(styles[0]).toContain('li:has([data-challengetype="2"][data-action="selectchallenge"])')
  expect(styles[0]).toContain('li:has([data-challengetype="53"][data-action="selectchallenge"])')
  expect(styles[0]).not.toContain('data-challengetype="1"')
  expect(styles[0]).not.toContain('data-challengetype="37"')
})

it.for([
  'passkey',
  'webauthn',
  'securityKeyLaptopAnim',
] as const)('hides Continue and presses Try another way on a passkey prompt: %s', async (illustration) => {
  const { clicked, styles } = await runGoogleAssist(PASSKEY_PROMPT_PAGE(illustration))
  expect(clicked).toEqual([GOOGLE_PASSKEY_SELECTORS.tryAnotherWay])
  expect(styles).toEqual([GOOGLE_PASSKEY_SELECTORS.passkeyChoiceCss])
  expect(styles[0]).toContain(`body:has([data-illustration="${illustration}"]) [jsname="Njthtb"]`)
  expect(styles[0]).not.toContain('mFUPlc')
  expect(document.querySelector('[jsname="mFUPlc"]')).not.toBeNull()
})

it.for([
  ['extension', G],
  [undefined, G],
  ['cloud', 'https://www.youtube.com'],
  ['cloud', ''],
] as const)('leaves native and unconfirmed windows alone on backend %s and origin "%s"', async ([backend, origin]) => {
  const { clicked, styles } = await runGoogleAssist(PASSKEY_PROMPT_PAGE('passkey'), { backend, origin })
  expect(clicked).toEqual([])
  expect(styles).toEqual([])
})
