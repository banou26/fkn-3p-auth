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

The outcome is `authed` (with `session` when `extractSession` returns one), `closed` when the window ended, `blocked`, `unsupported`, `not-ready`, or `failed` with the `error` that stopped the flow: an attach or `goto` failure, a throwing `onOpen`, a step error that cannot recover (a refused consent, an invalid locator, or an operation the open window cannot run), or an `extractSession` that still fails after three tries. A step error that can recover, such as a read while the window is on a host outside `domains`, keeps the flow polling. A window that closes is `closed` whatever error its last call raised, and a `close()` that fails after sign-in still resolves `authed`.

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

### `clearThirdPartyCookies(options)`

Signs out of a site by clearing its cookies (`domains`) in one of FKN's cloud jars (`cookies`, `'persistent'` by default), through an off-screen hidden iframe that is removed in `finally`. With `cookies: 'synced'` that is the app's own jar on this device: a sign-in saved in the person's FKN account stays there for their other devices. A session the viewer's own browser keeps, which the extension uses, stays: the result is then `{ cleared: false, reason: 'extension-unsupported' }`.

```ts
import { clearThirdPartyCookies } from '@banou/fkn-3p-auth'

await clearThirdPartyCookies({
  client,
  domains: ['www.youtube.com', 'accounts.google.com'],
  throwOnError: true,
})
```

### `verifyHiddenSession(options)`

Mounts a hidden `blank` cloud frame at `url` on the `cookies` jar (`'persistent'` by default), executes `probe(frame)`, optionally awaits `settle` or `postProbeSettleMs` before removing the iframe so jar cookie writes commit, and returns the probe result without holding persistent state.

The whole check runs under `timeoutMs` (30,000 ms by default) and an optional `signal`. Past the deadline it rejects with an error named `TimeoutError`, on abort with the signal's reason; either way it stops after the step that was running and removes the iframe.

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
- Re-applies severity-0 `addStyleTag` CSS and bounded `"Try another way"` clicks (`'cloud-only'` by default) when configured with verified passkey challenge selectors, only while the window shows `https://accounts.google.com`.
- Where the backend does not report the window's origin (the extension, whose `document` events carry `''`), origin-scoped steps run without the origin check.
