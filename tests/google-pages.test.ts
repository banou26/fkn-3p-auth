// @vitest-environment happy-dom
// What the helper presses on pages as YouTube and Google send them (seen signed out on 2026-12-24), cut down to what is around their links.
import type { AuthStepContext } from '../src'

import { expect, it } from 'vite-plus/test'

import { youtubeAuthAdapter } from '../src/google'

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
