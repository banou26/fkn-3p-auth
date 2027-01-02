export { openAuthWindow, type OpenAuthWindowOptions } from './window.js'
export {
  clearThirdPartyCookies,
  type ClearThirdPartyCookiesOptions,
  type ClearThirdPartyCookiesResult,
} from './third-party-cookies.js'
export { verifyHiddenSession, type VerifyHiddenSessionOptions } from './hidden-session.js'
export {
  assertPermissionReasons,
  frameWindowRefusalOf,
  isAttachWindowUnsupportedError,
  isExtensionUnsupportedError,
  isFrameWindowBlockedError,
  isFrameWindowRefusedError,
  isSyncUnsupportedError,
  MAX_PERMISSION_REASON_LENGTH,
} from './errors.js'
export {
  createSessionSync,
  type ChannelLike,
  type SessionSync,
  type SessionSyncOptions,
  type StorageChange,
  type StorageEventTarget,
} from './session-sync.js'
export type {
  AuthAdapter,
  AuthBackend,
  AuthOutcome,
  AuthStepContext,
  AuthSteps,
  ClientSource,
  CloudCookies,
  FknClient,
  HiddenFrameHandle,
  MountHiddenFrame,
  SyncSelection,
} from './types.js'
