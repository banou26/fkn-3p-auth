import type { AttachCookies, CategoryRequest, Frame, WindowFrame } from '@fkn/lib'

import { assertPermissionReasons } from './errors.js'
import type { AuthAdapter, AuthStepContext, AuthSteps, CloudCookies, SyncSelection } from './types.js'

/** Default hosts covered by Google / YouTube authentication flows. */
export const DEFAULT_GOOGLE_DOMAINS: readonly string[] = ['www.youtube.com', 'accounts.google.com']

/** Default concise `'interaction'` reason shown inside the FKN permission prompt. */
export const DEFAULT_GOOGLE_INTERACTION_REASON = 'Help navigate Google sign-in steps'

// FKN counts a question by a text, or by a piece of a link or a label, as reading the page, and these windows never ask the person
// for that. So the defaults here name parts of a page, as seen signed out on 2026-12-24. This one is "Sign in" at YouTube's top.
const YOUTUBE_LOGIN_LINK = 'ytd-masthead ytd-button-renderer a'

/** Passkey assistance requires a confirmed cloud document. The legacy 'always' mode has the same scope as 'cloud-only'. */
export type GooglePasskeyAssistMode = 'cloud-only' | 'always' | 'off'

/** Controls when rejected-browser ("may not be secure") assists run during Google sign-in. */
export type GoogleRejectedBrowserAssistMode = 'cloud-only' | 'always' | 'off'

/**
 * DOM selectors and severity-0 CSS used by Google passkey fallback assists. Each selector may match only while its
 * screen is open: the assists ask whether it is in the document, not whether it is visible.
 */
export type GooglePasskeySelectors = {
  /** The screens that ask for a passkey, security key or screen lock: the element around each, or a mark only they hold, without `:has()`, `:is()` or `:where()`. */
  passkeyPrompt: string
  /** Nothing is pressed while one of these is there: a method list, a second screen while Google slides, its sign that it is busy. */
  selectionList: string
  /** Looked for inside `passkeyPrompt` when left out: every screen of Google has a button of the same name. */
  tryAnotherWay: string
  /** Hides the rows for these on method lists, and the primary action inside `passkeyPrompt`. */
  passkeyChoiceCss: string
}

/**
 * DOM selectors and severity-0 CSS used to hide and recover from Google's rejected-browser screen, which counts as open
 * while `marker` and `retry` are in the document. Name parts of the page: FKN refuses a text, or a piece of a link or a label.
 * Override `hideCss` and `revealCss` together so the reveal fallback undoes custom hide rules.
 */
export type GoogleRejectedBrowserSelectors = {
  marker: string
  retry: string
  hideCss: string
  revealCss: string
}

// Google names the screens of its sign-in in `data-view-id`, alike in every language (the method list has no name). These ask for a
// passkey, a security key or the screen lock, from its public sign-in scripts of 2027-01-02, without those that only Android's own
// account setup opens (`sk/mm`). Pictures do not tell them: the screens that ask the browser at once have none.
const PASSKEY_VIEWS = [
  'qBGn2c', // challenge/pk/presend
  'gcew1d', // challenge/pk
  'cmjrAf', // challenge/pk/error
  'sm58p', // challenge/sk/presend
  'gm7v4', // challenge/sk/webauthn
  'oFSV3d', // challenge/sk/ioswebauthn
  'fYqIHe', // challenge/sk/iossmartlock
  'eKcTaf', // challenge/sk/error
  'W6QCib', // challenge/sdsl, the screen lock: Google asks the browser for it as for a passkey
  'a0pUnb', // challenge/sdsl/error
]

// On a method list 53 is the passkey, 2 the security key and 32 the screen lock. "Try another way" is a row there too, which carries the
// type of the screen before it and another action (seen live on 2026-12-30).
const PASSKEY_ROWS = ['2', '32', '53'].map(type => `[data-challengetype="${type}"][data-action="selectchallenge"]`)

// Google slides from one screen (`nUpftc`) to the next, behind it, and keeps both in the document for 0.3 s, longer in a window in the
// background. For that time the text of the old one stands in the new one, so nothing is pressed until one is left. Nor while Google works
// on a press, which it marks as busy around the screens (`rZHESd`): it drops every other one. All screens name their actions alike
// (`Njthtb` the primary, `eBSUOb` the secondary one), so they are looked for inside the prompt alone: a press can wait for the person's
// answer to FKN's question while the page goes on. After too many tries Google turns the actions of a prompt off and puts a button of its
// own into the text, `assistiveActionOutOfQuota`.
const passkeySelectorsFor = (screens: string): GooglePasskeySelectors => ({
  passkeyPrompt: screens,
  selectionList: '[data-challengetype], [jsname="nUpftc"] ~ [jsname="nUpftc"], [jsname="rZHESd"][aria-busy="true"]',
  tryAnotherWay: `:is(${screens}) [jsname="eBSUOb"] button, :is(${screens}) #assistiveActionOutOfQuota`,
  passkeyChoiceCss: `${[
    ...PASSKEY_ROWS.flatMap(row => [`li:has(${row})`, row]),
    `:is(${screens}) [jsname="Njthtb"]`,
  ].join(', ')} { display: none !important; }`,
})

/** Default passkey selectors for Google's method lists and the screens that ask for a passkey, a security key or the screen lock. */
export const GOOGLE_PASSKEY_SELECTORS: GooglePasskeySelectors =
  passkeySelectorsFor(PASSKEY_VIEWS.map(view => `[data-view-id="${view}"]`).join(', '))

const buildRejectedHideCss = (marker: string, retry: string): string =>
  `body:has(${marker}):has(${retry}) > * { opacity: 0 !important; pointer-events: none !important; }`

const buildRejectedRevealCss = (marker: string, retry: string): string =>
  `html body:has(${marker}):has(${retry}) > * { opacity: 1 !important; pointer-events: auto !important; }`

// `/v3/signin/rejected` has some 70 refusals, each in two builds: "Try again" is `a#next` in one and a link inside `#next` in the
// other, and `ngKiOe` is the help link in both. That link stands in the first of several paragraphs, with "Try again" below, only
// here and for an account of a company whose domain nobody verified (all of them opened on 2026-12-24).
const DEFAULT_REJECTED_MARKER = ':first-child:not(:only-child) > a[jsname="ngKiOe"]'
const DEFAULT_REJECTED_RETRY = 'a#next, #next a'

/**
 * Default locale-independent selectors and severity-0 CSS for Google's `/v3/signin/rejected`
 * ("This browser or app may not be secure") screen.
 */
export const GOOGLE_REJECTED_BROWSER_SELECTORS: GoogleRejectedBrowserSelectors = {
  marker: DEFAULT_REJECTED_MARKER,
  retry: DEFAULT_REJECTED_RETRY,
  hideCss: buildRejectedHideCss(DEFAULT_REJECTED_MARKER, DEFAULT_REJECTED_RETRY),
  revealCss: buildRejectedRevealCss(DEFAULT_REJECTED_MARKER, DEFAULT_REJECTED_RETRY),
}

/** Options for `googleAuthSteps`. */
export type GoogleAuthStepsOptions = {
  interactionReason?: string
  assistPasskey?: GooglePasskeyAssistMode
  hidePasskeyChoices?: boolean
  maxTryAnotherWayClicks?: number
  assistRejectedBrowser?: GoogleRejectedBrowserAssistMode
  hideRejectedBrowser?: boolean
  maxRejectedBrowserRetries?: number
  stepCooldownMs?: number
  selectors?: Partial<GooglePasskeySelectors>
  rejectedBrowserSelectors?: Partial<GoogleRejectedBrowserSelectors>
}

/** Options for `createGoogleAuthAdapter` and `youtubeAuthAdapter`. */
export type GoogleAuthAdapterOptions<TSession = void> = GoogleAuthStepsOptions & {
  id?: string
  entryUrl?: string
  domains?: string[]
  cookies?: AttachCookies | (() => AttachCookies)
  fallbackCookies?: CloudCookies
  sync?: SyncSelection
  window?: { width?: number, height?: number }
  loginLinkSelector?: string
  signedInSelector?: string
  permissions?: CategoryRequest[] | ((ctx: { cookies: AttachCookies }) => CategoryRequest[])
  pollMs?: number
  readTimeoutMs?: number
  gotoTimeoutMs?: number
  isSignedIn?: (frame: Frame, ctx: AuthStepContext) => Promise<boolean>
  extractSession?: (frame: Frame) => Promise<TSession>
}

// Google can ask before and after the password, and each answer can take longer than the cooldown.
const DEFAULT_MAX_TRY_ANOTHER_WAY_CLICKS = 4
const DEFAULT_MAX_REJECTED_BROWSER_RETRIES = 2
const DEFAULT_STEP_COOLDOWN_MS = 3_000
const GOOGLE_ACCOUNTS_ORIGIN = 'https://accounts.google.com'

// An empty origin is unknown (the extension does not report it), so the step runs as it would unscoped.
const isOn = (origin: string, expected: string): boolean => origin === '' || origin === expected

const canAssistRejectedBrowser = (mode: GoogleRejectedBrowserAssistMode, ctx: AuthStepContext): boolean =>
  mode === 'always' || (mode === 'cloud-only' && ctx.backend !== 'extension')

const normalizeRetryCap = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

// Not `isVisible()`: FKN refuses that on a page an app styled and someone typed on, as Google's is from the email on. Google
// takes a screen out of the document once the next one has slid in (seen 2026-12-23, also with Back and Forward).
const isThere = async (frame: WindowFrame, selector: string): Promise<boolean> =>
  await frame.locator(selector).count() > 0

/**
 * The part of `createGoogleAuthAdapter` for Google's own pages, for an app that signs people in at another site: as the `popup` of its
 * adapter where that site opens Google in a second window, or spread into the adapter where Google comes in the same one. Needs
 * `accounts.google.com` in the adapter's `domains`, and asks for `'interaction'` at the first press unless the adapter's `permissions` did.
 * - On `accounts.google.com` only, hides Google's rejected-browser screen via severity-0
 *   `addStyleTag`, clicks `"Try again"` with cooldown and retry cap, and reveals the screen after
 *   cooldown if still rejected past the retry budget.
 * - On cloud documents of `accounts.google.com` only, hides the rows for a passkey, a security key and
 *   the screen lock on Google's method lists, and on every screen that asks for one of them hides the
 *   primary action and clicks the secondary one ("Try another way") with cooldown and a per-window cap.
 *   It leaves native windows and documents without a confirmed Google origin or cloud backend alone,
 *   and never changes the remembered-device checkbox or completes a verification step.
 * - The rejected-browser checks still support windows that report no origin.
 */
export const googleAuthSteps = (options: GoogleAuthStepsOptions = {}): Required<AuthSteps> => {
  const interactionReason = options.interactionReason ?? DEFAULT_GOOGLE_INTERACTION_REASON
  assertPermissionReasons([{ category: 'interaction', reason: interactionReason }])

  const assistPasskey = options.assistPasskey ?? 'cloud-only'
  const passkeyAssistEnabled = assistPasskey === 'cloud-only' || assistPasskey === 'always'
  const maxTryAnotherWayClicks = options.maxTryAnotherWayClicks ?? DEFAULT_MAX_TRY_ANOTHER_WAY_CLICKS
  const assistRejectedBrowser = options.assistRejectedBrowser ?? 'cloud-only'
  const hideRejectedBrowser = options.hideRejectedBrowser ?? true
  const maxRejectedBrowserRetries = normalizeRetryCap(
    options.maxRejectedBrowserRetries,
    DEFAULT_MAX_REJECTED_BROWSER_RETRIES,
  )
  const stepCooldownMs = options.stepCooldownMs ?? DEFAULT_STEP_COOLDOWN_MS
  const ownPrompt = options.selectors?.passkeyPrompt
  // A mark inside a screen stands for that screen. `:has()` alone looks no further up than the screen, and takes no other `:has()`. Firefox
  // (153) does not look again once a mark inside `:is()` is gone, and hid "Next" on the screen after it, so the plain form is there as well.
  // It stands last: in front, WebKit (26.5) no longer finds a mark that names its screen.
  const selectors: GooglePasskeySelectors = {
    ...(ownPrompt ? passkeySelectorsFor(`${ownPrompt}, [data-view-id]:has(:is(${ownPrompt})), [data-view-id]:has(${ownPrompt})`) : GOOGLE_PASSKEY_SELECTORS),
    ...options.selectors,
  }
  const passkeyCss = options.hidePasskeyChoices === false ? '' : selectors.passkeyChoiceCss?.trim()
  const rejectedSelectors: GoogleRejectedBrowserSelectors = {
    ...GOOGLE_REJECTED_BROWSER_SELECTORS,
    ...options.rejectedBrowserSelectors,
  }
  const hasRejectedPair = Boolean(rejectedSelectors.marker && rejectedSelectors.retry)
  const rejectedHideCss = options.rejectedBrowserSelectors?.hideCss !== undefined
    ? options.rejectedBrowserSelectors.hideCss.trim()
    : (hasRejectedPair ? buildRejectedHideCss(rejectedSelectors.marker, rejectedSelectors.retry) : '')
  const rejectedRevealCss = options.rejectedBrowserSelectors?.revealCss !== undefined
    ? options.rejectedBrowserSelectors.revealCss.trim()
    : (hasRejectedPair ? buildRejectedRevealCss(rejectedSelectors.marker, rejectedSelectors.retry) : '')

  const passkeyDocument = new WeakMap<WindowFrame, AbortSignal>()
  const tryAnotherWayClicks = new WeakMap<WindowFrame, number>()
  const rejectedBrowserClicks = new WeakMap<WindowFrame, number>()
  const currentDocGen = new WeakMap<WindowFrame, number>()
  const hiddenDocGen = new WeakMap<WindowFrame, number>()

  return {
    onDocument: async (ctx, origin) => {
      // An app that waits for something of its own first hands a document on after the next one has come.
      if (ctx.signal.aborted) return
      const gen = (currentDocGen.get(ctx.frame) ?? 0) + 1
      currentDocGen.set(ctx.frame, gen)
      if (!isOn(origin, GOOGLE_ACCOUNTS_ORIGIN)) return

      const styles: string[] = []
      if (passkeyAssistEnabled && ctx.backend === 'cloud' && origin === GOOGLE_ACCOUNTS_ORIGIN) {
        passkeyDocument.set(ctx.frame, ctx.signal)
        if (passkeyCss) styles.push(passkeyCss)
      }

      const shouldHideRejected = canAssistRejectedBrowser(assistRejectedBrowser, ctx)
        && hideRejectedBrowser
        && Boolean(rejectedHideCss)
        && maxRejectedBrowserRetries > 0
        && (rejectedBrowserClicks.get(ctx.frame) ?? 0) < maxRejectedBrowserRetries
      if (shouldHideRejected) styles.push(rejectedHideCss)

      if (styles.length === 0) return
      if (shouldHideRejected) hiddenDocGen.set(ctx.frame, gen)
      try {
        await ctx.frame.addStyleTag({ content: styles.join('\n') })
      } catch (error) {
        if (hiddenDocGen.get(ctx.frame) === gen) hiddenDocGen.delete(ctx.frame)
        throw error
      }
    },
    onTick: async (ctx) => {
      const documentSignal = passkeyDocument.get(ctx.frame)
      if (
        isOn(ctx.origin, GOOGLE_ACCOUNTS_ORIGIN) &&
        canAssistRejectedBrowser(assistRejectedBrowser, ctx) &&
        maxRejectedBrowserRetries > 0 &&
        rejectedSelectors.marker &&
        rejectedSelectors.retry
      ) {
        if (
          await isThere(ctx.frame, rejectedSelectors.marker) &&
          await isThere(ctx.frame, rejectedSelectors.retry)
        ) {
          const clicks = rejectedBrowserClicks.get(ctx.frame) ?? 0
          const gen = currentDocGen.get(ctx.frame) ?? 0
          if (clicks < maxRejectedBrowserRetries) {
            if (hideRejectedBrowser && rejectedHideCss && hiddenDocGen.get(ctx.frame) !== gen) {
              hiddenDocGen.set(ctx.frame, gen)
              try {
                await ctx.frame.addStyleTag({ content: rejectedHideCss })
              } catch (error) {
                if (hiddenDocGen.get(ctx.frame) === gen) hiddenDocGen.delete(ctx.frame)
                throw error
              }
            }
            await ctx.cooldown('google-rejected-browser-retry', stepCooldownMs, async () => {
              const current = rejectedBrowserClicks.get(ctx.frame) ?? 0
              if (current >= maxRejectedBrowserRetries) return
              // Count before clicking so a navigation triggered mid-click still consumes the attempt safely.
              rejectedBrowserClicks.set(ctx.frame, current + 1)
              await ctx.frame.locator(rejectedSelectors.retry).first().click({ reason: interactionReason })
            })
            return
          }
          if (hideRejectedBrowser && rejectedRevealCss && hiddenDocGen.get(ctx.frame) === gen) {
            await ctx.cooldown('google-rejected-browser-retry', stepCooldownMs, async () => {
              if (hiddenDocGen.get(ctx.frame) !== gen) return
              await ctx.frame.addStyleTag({ content: rejectedRevealCss })
              if (hiddenDocGen.get(ctx.frame) === gen) hiddenDocGen.delete(ctx.frame)
            })
          }
          return
        }
      }

      if (
        !documentSignal ||
        !selectors.passkeyPrompt ||
        !selectors.selectionList ||
        !selectors.tryAnotherWay
      ) {
        return
      }
      const clicks = tryAnotherWayClicks.get(ctx.frame) ?? 0
      if (clicks >= maxTryAnotherWayClicks) return

      // A tick belongs to the window, the signal ends with the document: so a tick stops once that is replaced, even between two reads.
      if (documentSignal.aborted || await isThere(ctx.frame, selectors.selectionList)) return
      if (documentSignal.aborted || !(await isThere(ctx.frame, selectors.passkeyPrompt))) return
      if (documentSignal.aborted || !(await isThere(ctx.frame, selectors.tryAnotherWay))) return

      await ctx.cooldown('google-try-another-way', stepCooldownMs, async () => {
        if (documentSignal.aborted) return
        const current = tryAnotherWayClicks.get(ctx.frame) ?? 0
        if (current >= maxTryAnotherWayClicks) return
        tryAnotherWayClicks.set(ctx.frame, current + 1)
        await ctx.frame.locator(selectors.tryAnotherWay).first().click({ reason: interactionReason })
      })
    },
  }
}

/**
 * Builds an `AuthAdapter` for Google-backed sign-in flows across `@fkn/lib`:
 * - Includes `accounts.google.com` in `domains` by default so popup assists stay inside scope.
 * - Requests `'interaction'` only by default (never `'evaluation'` on `accounts.google.com`).
 * - Clicks `loginLinkSelector` once it is there, only while the window shows the `entryUrl` origin. This
 *   still supports windows that report no origin.
 * - Runs `googleAuthSteps` in the window, and in those that its website opens.
 */
export const createGoogleAuthAdapter = <TSession = void>(
  options: GoogleAuthAdapterOptions<TSession> = {},
): AuthAdapter<TSession> => {
  const steps = googleAuthSteps(options)
  const interactionReason = options.interactionReason ?? DEFAULT_GOOGLE_INTERACTION_REASON
  const loginLinkSelector = options.loginLinkSelector ?? YOUTUBE_LOGIN_LINK
  const signedInSelector = options.signedInSelector ?? '#avatar-btn'
  const entryUrl = options.entryUrl ?? 'https://www.youtube.com/'
  const entryOrigin = new URL(entryUrl).origin

  return {
    id: options.id ?? 'google',
    entryUrl,
    domains: [...(options.domains ?? DEFAULT_GOOGLE_DOMAINS)],
    cookies: options.cookies ?? 'persistent',
    ...(options.fallbackCookies === undefined ? {} : { fallbackCookies: options.fallbackCookies }),
    ...(options.sync === undefined ? {} : { sync: options.sync }),
    ...(options.window === undefined ? {} : { window: options.window }),
    permissions: options.permissions ?? [{ category: 'interaction', reason: interactionReason }],
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.readTimeoutMs === undefined ? {} : { readTimeoutMs: options.readTimeoutMs }),
    ...(options.gotoTimeoutMs === undefined ? {} : { gotoTimeoutMs: options.gotoTimeoutMs }),
    onDocument: steps.onDocument,
    onTick: async (ctx) => {
      if (loginLinkSelector && isOn(ctx.origin, entryOrigin)) {
        if (await isThere(ctx.frame, loginLinkSelector)) {
          await ctx.once('click-service-login', async () => {
            await ctx.frame.locator(loginLinkSelector).first().click({ reason: interactionReason })
          })
        }
      }

      await steps.onTick(ctx)
    },
    popup: steps,
    isSignedIn: options.isSignedIn
      ?? (async (frame) => await frame.locator(signedInSelector).first().count() > 0),
    ...(options.extractSession === undefined ? {} : { extractSession: options.extractSession }),
  }
}

/** YouTube preset built over `createGoogleAuthAdapter` (`youtube.com` -> `accounts.google.com`). */
export const youtubeAuthAdapter = <TSession = void>(
  options: GoogleAuthAdapterOptions<TSession> = {},
): AuthAdapter<TSession> =>
  createGoogleAuthAdapter({ id: 'youtube', ...options })
