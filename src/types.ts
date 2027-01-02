import type {
  AttachCookies,
  AttachWindowOptions,
  CategoryRequest,
  Frame,
  FrameWindowRefusal,
  WindowFrame,
} from '@fkn/lib'

/** The backend serving an FKN frame attachment. */
export type AuthBackend = 'cloud' | 'extension'

/** The cookie jars on the cloud, as the app's own version of `@fkn/lib` names them: `'synced'` came with 0.9.110. */
export type CloudCookies = Exclude<AttachCookies, 'native'>

/** What of a site the person's FKN account may keep, by exact name: the `AttachSync` of the app's own `@fkn/lib`, from 0.9.115. */
export type SyncSelection = AttachWindowOptions extends { sync?: infer Selection } ? NonNullable<Selection> : never

/** The `@fkn/lib` members auth helpers call, passed in so the package never imports `@fkn/lib` at runtime. */
export type FknClient = Pick<typeof import('@fkn/lib'), 'attachFrame' | 'isLocatorInvalid' | 'isLocatorUnsupported' | 'isPermissionDenied'>

/** Static client object or synchronous getter returning the client once loaded. */
export type ClientSource = FknClient | (() => FknClient | undefined)

/** Mounted hidden iframe handle returned by `MountHiddenFrame`. */
export type HiddenFrameHandle = {
  iframe: HTMLIFrameElement
  remove: () => void
}

/** Factory creating a hidden off-screen iframe for cloud cookie/session calls. */
export type MountHiddenFrame = (title?: string) => HiddenFrameHandle

/** Result of an interactive authentication popup flow driven by `openAuthWindow`. */
export type AuthOutcome<TSession = void> =
  | { status: 'authed', backend?: AuthBackend, session?: TSession }
  /** `error` for a window that was gone before FKN connected to it: closed early, or cut off by the app's own Cross-Origin-Opener-Policy. */
  | { status: 'closed', backend?: AuthBackend, error?: unknown }
  | { status: 'blocked' }
  | { status: 'not-ready' }
  | { status: 'failed', backend?: AuthBackend, error: unknown }
  | {
      status: 'unsupported'
      /** `'fkn-outdated'`: FKN's page in this tab cannot keep what `sync` names, so nothing was saved. Reloading the app loads the current one. */
      reason: 'extension-unsupported' | 'refused' | 'fkn-outdated'
      refusalReason?: FrameWindowRefusal
      error: unknown
    }

/** Step helpers passed to adapter lifecycle callbacks (`prepare`, `onDocument`, `onTick`, `isSignedIn`). */
export type AuthStepContext = {
  frame: WindowFrame
  backend: AuthBackend | undefined
  cookies: AttachCookies
  /** Origin of the window's current document from its latest `document` event; `''` until one arrives, and always on the extension, which does not report it. */
  origin: string
  /** Ends with the window, and in `onDocument` with that document. */
  signal: AbortSignal
  once: (stepKey: string, action: () => Promise<void>) => Promise<boolean>
  cooldown: (stepKey: string, cooldownMs: number, action: () => Promise<void>) => Promise<boolean>
}

/** Site-specific configuration and lifecycle hooks for `openAuthWindow`. */
export type AuthAdapter<TSession = void> = {
  id: string
  entryUrl: string
  domains: string[]
  cookies?: AttachCookies | (() => AttachCookies)
  fallbackCookies?: CloudCookies
  /**
   * With `cookies: 'synced'`, all that the person's account may keep of the site of `entryUrl`, where it keeps every cookie of it without.
   * Pass the same on the app's frames of that site. FKN needs the page as the window opens, so it opens on `entryUrl` instead of blank:
   * `onOpen` and the first `onDocument`, with origin `''`, come once that page has loaded, within FKN's own 30 seconds in place of
   * `gotoTimeoutMs`. A `'native'` window saves nothing in the account and goes without.
   */
  sync?: SyncSelection
  window?: { width?: number, height?: number }
  permissions?: CategoryRequest[] | ((ctx: { cookies: AttachCookies }) => CategoryRequest[])
  pollMs?: number
  readTimeoutMs?: number
  gotoTimeoutMs?: number
  prepare?: (ctx: AuthStepContext) => Promise<void>
  onDocument?: (ctx: AuthStepContext, origin: string) => Promise<void>
  onTick?: (ctx: AuthStepContext) => Promise<void>
  /**
   * The same two steps for each window that the website opens itself, as its "Sign in with Google" can, and for those that such a window opens.
   * `ctx.frame` is that window, its `once` and `cooldown` are its own, and `onTick` waits for its first page, so `ctx.origin` is known. What fails there
   * never ends the sign-in. Cloud windows only, from `@fkn/lib` 0.9.125, and none with `cookies: 'ephemeral'` or without an opener (`target="_blank"`).
   */
  popup?: AuthSteps
  isSignedIn: (frame: Frame, ctx: AuthStepContext) => Promise<boolean>
  extractSession?: (frame: Frame) => Promise<TSession>
}

/** What is done in a window of a sign-in, as each document arrives and every `pollMs`. */
export type AuthSteps = Pick<AuthAdapter, 'onDocument' | 'onTick'>

/** Resolves a synchronous `FknClient` instance or returns `undefined` when not ready. */
export const resolveClient = (source: ClientSource): FknClient | undefined =>
  typeof source === 'function' ? source() : source
