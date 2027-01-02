# @banou/fkn-3p-auth

Shared third-party authentication helpers built on `@fkn/lib`: window sign-in orchestration (`openAuthWindow`), clearing a site's cookies in the cloud jar (`clearThirdPartyCookies`), hidden-frame session checks (`verifyHiddenSession`), cross-tab session coordination (`createSessionSync`), and Google / YouTube sign-in helpers (`@banou/fkn-3p-auth/google`).

## Install

```sh
npm install @banou/fkn-3p-auth
```

`@fkn/lib` (`>= 0.9.86`) is an optional peer dependency so callers can load `@fkn/lib` either statically (`stub`) or dynamically after broker startup (`yt-client`) by passing a synchronous client object or getter.

## Core API (`@banou/fkn-3p-auth`)

### `openAuthWindow(adapter, options)`

Call `openAuthWindow` directly inside a user click or key handler so `client.attachFrame({ window })` runs synchronously before any `await`:

```ts
import { openAuthWindow } from '@banou/fkn-3p-auth'
import { attachFrame, isLocatorInvalid, isLocatorUnsupported, isPermissionDenied } from '@fkn/lib'

const outcome = await openAuthWindow(
  {
    id: 'anilist',
    entryUrl: 'https://anilist.co/login',
    domains: ['anilist.co'],
    permissions: [{ category: 'evaluation', reason: 'Read your AniList session' }],
    isSignedIn: (frame) => frame.evaluate(() => Boolean(document.querySelector('a[href^="/user/"]'))),
  },
  {
    client: { attachFrame, isLocatorInvalid, isLocatorUnsupported, isPermissionDenied },
  },
)
```

The outcome is `authed` (with `session` when `extractSession` returns one), `closed` when the window ended (with FKN's `error` when that was before FKN had it: the person closed it early, or the app's own Cross-Origin-Opener-Policy cut it off), `blocked`, `unsupported`, `not-ready`, or `failed` with the `error` that stopped the flow: an attach or `goto` failure, a throwing `onOpen`, a step error that cannot recover (a refused consent, an invalid locator, or an operation the open window cannot run), or an `extractSession` that still fails after three tries. A step error that can recover, such as a read while the window is on a host outside `domains`, keeps the flow polling. A window that closes is `closed` whatever error its last call raised, and a `close()` that fails after sign-in still resolves `authed`.

For deferred `@fkn/lib` loaders, pass a getter and `onNotReady`:

```ts
import { openAuthWindow } from '@banou/fkn-3p-auth'
import { youtubeAuthAdapter } from '@banou/fkn-3p-auth/google'

const outcome = await openAuthWindow(youtubeAuthAdapter(), {
  client: () => loadedLib(),
  onNotReady: () => {
    void startPlatform()
  },
})
```

#### `sync`: what the account may keep

With `cookies: 'synced'` a sign-in can follow the person's FKN account to their other devices, and FKN then keeps every cookie of the site. From `@fkn/lib` 0.9.115 an adapter's `sync` [names the ones that the sign-in needs](https://docs.fkn.dev/guides/frames/#saving-only-the-cookies-your-app-needs), and no other cookie of the site of `entryUrl` leaves the device:

```ts
import type { AuthAdapter } from '@banou/fkn-3p-auth'

const adapter: AuthAdapter = {
  id: 'example',
  entryUrl: 'https://example.org/login',
  domains: ['example.org'],
  cookies: 'synced',
  sync: { cookies: ['example_session'] },
  isSignedIn: (frame) => frame.locator('#account-menu').exists(),
}
```

- Pass the same list on the app's own frames of that site and to `verifyHiddenSession`. The window itself saves nothing: call `flushCookies({ signedIn: true })` on one of those once it is signed in.
- FKN needs to know the page as the window opens, so it opens on `entryUrl` instead of blank. `onOpen` and the first `onDocument`, with `''` as its origin, come once that page has loaded. FKN gives it 30 seconds, whatever `gotoTimeoutMs` says. A page that is open by then counts as loaded, and for one that is not FKN closes the window: `failed`.
- An FKN page that cannot keep the list is refused and saves nothing: `unsupported` with the reason `'fkn-outdated'`. Reloading the app loads the current one. It is never tried again without the list. No FKN page keeps `localStorage` or `sessionStorage` keys yet, so a list with those ends the same way.
- A `'native'` window saves nothing in the account and goes without the list. Its `fallbackCookies: 'synced'` window takes it.
- Without `sync` nothing changes.

#### `popup`: a second window that the website opens

A site's own "Sign in with Google" often opens a window of its own. An adapter's `popup` names the two steps `onDocument` and `onTick` for each of those, and for the windows that they open, from `@fkn/lib` 0.9.125:

```ts
import type { AuthAdapter } from '@banou/fkn-3p-auth'
import { googleAuthSteps } from '@banou/fkn-3p-auth/google'

const adapter: AuthAdapter = {
  id: 'example',
  entryUrl: 'https://example.org/login',
  domains: ['example.org', 'accounts.google.com'],
  permissions: [{ category: 'interaction', reason: 'Help navigate Google sign-in steps' }],
  popup: googleAuthSteps(),
  isSignedIn: (frame) => frame.locator('#account-menu').exists(),
}
```

- `ctx.frame` is that window there, and `once` and `cooldown` are its own. `onTick` waits for its first page, so `ctx.origin` is known. `isSignedIn` still looks at the app's window.
- What fails in such a window never ends the sign-in: the person goes on there by themselves.
- It reaches the same `domains` with the same permissions, so a host that it only passes through can be left out. A press that nobody allowed yet asks in that window.
- Cloud windows only. With `cookies: 'ephemeral'` FKN stops a second window, and it does not tell of one without an opener, as a link with `target="_blank"` opens it. The extension and an older `@fkn/lib` tell of none.

### `clearThirdPartyCookies(options)`

Signs out of a site by clearing its cookies (`domains`) in one of FKN's cloud jars (`cookies`, `'persistent'` by default), through an off-screen hidden iframe that is removed in `finally`. With `cookies: 'synced'` that is the app's own jar on this device, the whole site in it whatever a `sync` named: a sign-in saved in the person's FKN account stays there for their other devices. A session the viewer's own browser keeps, which the extension uses, stays: the result is then `{ cleared: false, reason: 'extension-unsupported' }`.

```ts
import { clearThirdPartyCookies } from '@banou/fkn-3p-auth'

await clearThirdPartyCookies({
  client,
  domains: ['www.youtube.com', 'accounts.google.com'],
  throwOnError: true,
})
```

### `verifyHiddenSession(options)`

Mounts a hidden `blank` cloud frame at `url` on the `cookies` jar (`'persistent'` by default, and on `'synced'` with the same `sync` as the sign-in window), executes `probe(frame)`, optionally awaits `settle` or `postProbeSettleMs` before removing the iframe so jar cookie writes commit, and returns the probe result without holding persistent state.

The whole check runs under `timeoutMs` (30,000 ms by default) and an optional `signal`. Past the deadline it rejects with an error named `TimeoutError`, on abort with the signal's reason; either way it stops after the step that was running and removes the iframe. An FKN page that cannot keep what `sync` names rejects it too (`isSyncUnsupportedError`).

### `createSessionSync(options)`

Wraps `BroadcastChannel`, filtered `storage` events (preserving `oldValue` / `newValue`), and active auth popup window tracking (`registerWindow`, `closeOnMessage`, `closeWindows`). Safe in Node/SSR environments where browser globals are absent.

Another tab's `localStorage.clear()` arrives as one change with `key: null` and both values `null`, whatever `storageKeys` lists.

## Google / YouTube (`@banou/fkn-3p-auth/google`)

Provides `createGoogleAuthAdapter` and `youtubeAuthAdapter`:

- Lists `['www.youtube.com', 'accounts.google.com']` in `domains` by default.
- Requests `'interaction'` only (never `'evaluation'` on `accounts.google.com`).
- Clicks YouTube's "Sign in" (`loginLinkSelector`) once via locator `.click()` instead of `evaluate`, only while the window shows the exact origin of `entryUrl`.
- Asks a page only whether a part of it is there (`count()`), never what is visible, nor for a text or a piece of a link. FKN refuses the one after it styled a page and the person typed there, and counts the other as reading the page. Selectors of your own have to do the same.
- Hides Google's `/v3/signin/rejected` ("browser or app may not be secure") screen via severity-0 `addStyleTag` and clicks `"Try again"` up to `maxRejectedBrowserRetries` (`2` by default) with cooldown (`stepCooldownMs`, `3,000` ms) while `assistRejectedBrowser` (`'cloud-only'` by default) applies, then reveals the page if still rejected after the retry budget is exhausted.
- On cloud documents of `accounts.google.com` only, where a passkey, a security key or the screen lock cannot work: hides their rows on Google's method lists, and on every screen that asks for one, before or after the password, hides the primary action and presses **Try another way**, up to `maxTryAnotherWayClicks` times per window (`4` by default) with cooldown (`stepCooldownMs`). The remembered-device checkbox and every other way to sign in stay as they are, and the person chooses among them.
- Passkey assistance applies only when the window reports the cloud backend and the current document reports `https://accounts.google.com`, even with custom `selectors`. Native extension windows, unknown backends, and documents on another origin keep Google's normal passkey behavior. With `sync`, the first page reports no address, so open the window on a page before Google's. The legacy `assistPasskey: 'always'` option has the same scope as `'cloud-only'`. Set `assistPasskey: 'off'` to disable passkey assistance, or `hidePasskeyChoices: false` to keep the choices and primary action visible while keeping the bounded **Try another way** presses. Of `selectors`, a `passkeyPrompt` of your own is enough (the element around Google's screen, or a mark that only this screen holds, without `:has()`, `:is()` or `:where()`): the other selectors follow from it.
- Does the same for Google's pages in a second window that the website opens, counted for each window. `googleAuthSteps(options)` is that part alone, for [an adapter of your own](#popup-a-second-window-that-the-website-opens).
- The sign-in link and rejected-browser checks continue to work when the extension reports an empty origin. Their settings are independent of passkey assistance.
