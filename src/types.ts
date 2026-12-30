/** Storage key prefix used for all user-facing module and core settings. */
export const SETTING_PREFIX = 'ala_setting_';

/** Storage keys holding the active AniList OAuth session and viewer metadata. */
export const ANILIST_SESSION_KEYS = [
  'al_token',
  'al_username',
  'al_user_id',
  'al_score_format',
  'al_token_auth'
] as const;

/** Supported media domains for AniList <-> MAL sync and media queries. */
export const MEDIA_TYPES = ['ANIME', 'MANGA'] as const;
export type SyncMediaType = (typeof MEDIA_TYPES)[number];

/**
 * User-pinned AniList-to-MAL mapping override.
 * `malId: 0` explicitly marks an entry as skipped/unmatched during sync.
 */
export interface ManualOverride {
  malId: number;
  type: SyncMediaType;
  title: string;
  cover?: string;
  updatedAt: number;
}

/** Map of stringified AniList media IDs to manual MAL mapping overrides. */
export type ManualOverrideStore = Record<string, ManualOverride>;

/** Disposes a subscription, DOM mount, listener, or timer registered in a scope. */
export type CleanupFn = () => void;
/** Static CSS string or lazy factory re-evaluated when styles are refreshed. */
export type CssSource = string | (() => string);
/** CSS string or factory receiving the mounted element's generated CSS selector. */
export type MountStyleSource = string | ((selector: string) => string);

/** Trailing-edge debounced function with manual cancellation and immediate flush controls. */
export interface DebouncedFn<T extends (...args: any[]) => void> {
  (...args: Parameters<T>): void;
  cancel: () => void;
  flush: () => void;
}

/** Lazy-loaded persistent JSON cache backed by debounced userscript storage writes. */
export interface PersistentCache<T = Record<string, any>> {
  data: T;
  save: () => void;
  cancel: () => void;
  flush: () => void;
}

/** Handle returned by `mount()`, supporting DOM lookup, manual re-evaluation, and teardown. */
export interface MountHandle<T extends Element = HTMLElement> {
  readonly id: string;
  readonly selector: string;
  /**
   * Looks up the currently mounted element.
   * @returns Connected DOM element, or `null` if detached or unmounted.
   */
  el: () => T | null;
  readonly unmount: CleanupFn;
  /** Re-runs match/anchor checks and mounts or unmounts the element as needed. */
  readonly refresh: () => void;
}

/** Configuration for opening an isolated modal dialog sheet. */
export interface ModalOptions {
  id?: string;
  title: string;
  subtitle?: string;
  maxWidth?: string;
  style?: MountStyleSource;
  bodyHtml?: string;
  footerHtml?: string;
  onClose?: () => void;
}

/** Imperative handle for an open modal dialog, scoped to its `AbortSignal`. */
export interface ModalHandle {
  readonly id: string;
  readonly selector: string;
  /** Aborted when the modal closes or its owning feature/route scope tears down. */
  readonly signal: AbortSignal;
  backdrop: HTMLDivElement;
  sheet: HTMLElement;
  body: HTMLElement;
  footer: HTMLElement;
  close: () => void;
  listen: (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => CleanupFn;
  timeout: (fn: () => void, ms: number) => CleanupFn;
  onCleanup: (fn: CleanupFn) => void;
}

/** Options for the promise-based confirmation modal helper. */
export interface ConfirmOptions {
  id?: string;
  title?: string;
  subtitle?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  /** Styles the confirm action as destructive. */
  danger?: boolean;
  maxWidth?: string;
  signal?: AbortSignal;
}

/** Options for the promise-based informational alert modal helper. */
export interface AlertOptions {
  id?: string;
  title?: string;
  subtitle?: string;
  message: string;
  okText?: string;
  maxWidth?: string;
  signal?: AbortSignal;
}

/** Display options for transient toast notifications. */
export interface ToastOptions {
  type?: 'info' | 'success' | 'error';
  /** Auto-dismiss delay in milliseconds. */
  durationMs?: number;
  /** Closes the current browser tab when the toast is clicked (used for OAuth callback feedback). */
  closeTab?: boolean;
}

/** Scoped toast notification API exposed to feature modules and JSON setting editors. */
export interface ToastApi {
  show: (msg: string, opts?: ToastOptions) => void;
  success: (msg: string, opts?: Omit<ToastOptions, 'type'>) => void;
  error: (msg: string, opts?: Omit<ToastOptions, 'type'>) => void;
}

/** Supported input types for settings panel controls. */
export type SettingType = 'toggle' | 'number' | 'select' | 'list' | 'json';

/**
 * Startup and dependency ordering tier for modules (from earliest to latest):
 * `intercept` -> `preload` -> `service` -> `feature` -> `shell`.
 */
export type ModuleLayer = 'intercept' | 'preload' | 'service' | 'feature' | 'shell';
/** Module layers permitted for feature modules (`shell` is reserved for the settings UI). */
export type FeatureLayer = Exclude<ModuleLayer, 'shell'>;

/** Display metadata and compile-time debug capability flag for a logger instance. */
export interface LoggerMeta {
  readonly label: string;
  readonly title: string;
  readonly help?: string;
  readonly canDebug: boolean;
}

/** Restricts `.debug()` arguments to `never` at compile time when `canDebug` is `false`. */
export type DebugMethod<TCanDebug extends boolean> = [TCanDebug] extends [false]
  ? (msg: never, ...args: never[]) => void
  : (...args: any[]) => void;

/** Prefixed console logger with runtime debug gating. */
export interface Logger<TCanDebug extends boolean = false> extends LoggerMeta {
  readonly canDebug: TCanDebug;
  enabled: () => boolean;
  debug: DebugMethod<TCanDebug>;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
}

/** Sub-channel logger nested under a module's debug scope. */
export interface ChannelLogger<TCanDebug extends boolean = false> extends Logger<TCanDebug> {
  readonly id: string;
}

/** Union of debug-capable and warn/error-only logger instances. */
export type AnyLogger = Logger<true> | Logger<false>;

/**
 * Registers a scoped CSS stylesheet (optionally keyed by a local style ID).
 * @returns Cleanup function that removes the injected stylesheet.
 */
export interface AddStyleFn {
  (css: CssSource): CleanupFn;
  (id: string, css: CssSource): CleanupFn;
}

/** Context passed to custom `type: 'json'` setting editor modal launchers. */
export interface JsonEditorContext {
  value: any;
  onApply: (nextValue: any) => void;
  readonly signal: AbortSignal;
  getId: (name?: string) => string;
  addStyle: AddStyleFn;
  listen: (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => CleanupFn;
  timeout: (fn: () => void, ms: number) => CleanupFn;
  observe: (
    target: Node | null | undefined,
    options: MutationObserverInit,
    cb: MutationCallback
  ) => CleanupFn;
  modal: (opts: ModalOptions) => ModalHandle;
  confirm: (opts: string | ConfirmOptions) => Promise<boolean>;
  alert: (opts: string | AlertOptions) => Promise<void>;
  toast: ToastApi;
  onCleanup: (fn: CleanupFn) => void;
  api?: Omit<AniListClient, 'session'>;
  log?: AnyLogger;
}

/** Schema definition for a single module option or feature toggle in the settings registry. */
export interface SettingOption {
  key: string;
  type: SettingType;
  def: any;
  title: string;
  help: string;
  min?: number;
  max?: number;
  /** `[value, label]` pairs for `type: 'select'`. */
  options?: [string, string][];
  /** Deprecated storage keys migrated into `key`. */
  legacy?: string[];
  validate?: (v: any) => any;
  /** Parent setting key used to nest dependent sub-options in the settings UI. */
  childOf?: string;
  /** Sibling option keys that must all be checked for this option to remain interactive. */
  dependsOn?: string[];
  /** Sibling option keys where at least one must be checked for this option to remain interactive. */
  dependsOnAny?: string[];
  /** Automatically enables the parent toggle when a non-empty `list`/`json` value is saved. */
  autoEnableParentWhenNonEmpty?: boolean;
  /** Custom visual editor handler for `type: 'json'` settings. */
  editor?: (ctx: JsonEditorContext) => void;
}

/** Normalized setting option entry with `legacy` always materialized as an array. */
export interface SettingRow extends SettingOption {
  legacy: string[];
}

/** Persisted debug enablement state for a single scope and its sub-channels. */
export interface DebugScopeState {
  enabled: boolean;
  channels?: Record<string, boolean>;
}

/** Persisted map of debug scope IDs to their toggle states (`ala_setting_debug`). */
export type DebugSettingsMap = Record<string, DebugScopeState>;

/** Debug channel definition with verbose `.debug()` logging enabled. */
export interface ModuleDebugChannelEnabledDef {
  label: string;
  title: string;
  help?: string;
  debug: true;
}

/** Debug channel definition with verbose `.debug()` logging disabled at type level. */
export interface ModuleDebugChannelDisabledDef {
  label: string;
  title?: string;
  help?: string;
  debug: false;
}

export type ModuleDebugChannelDef =
  | ModuleDebugChannelEnabledDef
  | ModuleDebugChannelDisabledDef;

/** Module debug configuration enabling `.log.debug()` and optional sub-channels. */
export interface ModuleDebugEnabledDef<
  TChannels extends Record<string, ModuleDebugChannelDef> = Record<string, ModuleDebugChannelDef>
> {
  debug?: true;
  label?: string;
  title: string;
  help: string;
  channels?: TChannels;
}

/** Module debug configuration explicitly disabling `.log.debug()` while preserving warn/error logging. */
export interface ModuleDebugDisabledDef<
  TChannels extends Record<string, ModuleDebugChannelDisabledDef> = Record<string, ModuleDebugChannelDisabledDef>
> {
  debug: false;
  label?: string;
  channels?: TChannels;
}

/** Module debug metadata union driving both settings UI controls and compile-time `ctx.log` types. */
export type ModuleDebugDef<
  TChannels extends Record<string, ModuleDebugChannelDef> = Record<string, ModuleDebugChannelDef>
> =
  | ModuleDebugEnabledDef<TChannels>
  | ModuleDebugDisabledDef<Record<string, ModuleDebugChannelDisabledDef>>;

/** Type-level predicate resolving whether a module's `debug` definition allows `.debug()` calls. */
export type CanModuleDebug<TDebug> = [TDebug] extends [ModuleDebugEnabledDef<any>] ? true : false;

/** Extracts typed channel definitions from a module's `debug` configuration. */
export type ModuleChannels<TDebug> = TDebug extends {
  readonly channels: infer C extends Record<string, ModuleDebugChannelDef>;
}
  ? C
  : {};

/** Module-scoped logger with strongly typed `.channel(id)` accessors. */
export interface ModuleLog<
  TCanDebug extends boolean = false,
  TChannels extends Record<string, ModuleDebugChannelDef> = {}
> extends Logger<TCanDebug> {
  channel: [keyof TChannels & string] extends [never]
    ? (id: never) => ChannelLogger<false>
    : <K extends keyof TChannels & string>(id: K) => ChannelLogger<TChannels[K]['debug']>;
}

/** Base feature logger surface visible to unparameterized `FeatureContext`. */
export interface FeatureLogView<TCanDebug extends boolean = false> {
  readonly label: string;
  readonly title: string;
  readonly help?: string;
  readonly canDebug: boolean;
  enabled: () => boolean;
  debug: DebugMethod<TCanDebug>;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
  channel: (id: never) => ChannelLogger<false> | ChannelLogger<true>;
}

/** Standalone-userscript conflict probe used to pause built-in modules when an external script is installed. */
export interface ModuleStandaloneDef {
  name: string;
  probe: () => boolean | Promise<boolean>;
  note?: string;
}

/** Migration helper passed to `ModuleMeta.migrate` before settings and modules start. */
export interface MigrateContext {
  readonly id: string;
  storage: StorageScope;
  settings: {
    has: (key: string) => boolean;
    get: <T = any>(key: string) => T;
    set: (key: string, val: any) => void;
  };
  /** Raw un-scoped `GM_*Value` and `localStorage` accessors for reading/cleaning legacy keys. */
  legacy: {
    get: <T = any>(key: string, def?: T) => T;
    set: <T = any>(key: string, val: T) => void;
    del: (key: string) => void;
    getLocal: (key: string) => string | null;
    delLocal: (key: string) => void;
  };
}

/** Declarative metadata describing a feature module for registration and settings rendering. */
export interface FeatureMeta {
  id: string;
  key: string;
  section?: string;
  title: string;
  help: string;
  type?: SettingType;
  def?: any;
  legacy?: string[];
  options?: SettingOption[];
  hosts?: string[];
  layer?: FeatureLayer;
  requiresReload?: boolean;
  /** Hard dependencies: module will not start unless all listed IDs are active. */
  dependsOn?: string[];
  /** Soft ordering hints: module starts after any active listed IDs, without failing if disabled. */
  after?: string[];
  accounts?: readonly string[];
  debug?: ModuleDebugDef;
  standalone?: ModuleStandaloneDef;
}

/** Global module-augmented event map (`declare module '../../types' { interface EventMap { ... } }`). */
export interface EventMap {}
/** Global module-augmented service map keyed as `'<moduleId>:<serviceName>'`. */
export interface ServiceMap {}

/** Derives tuple parameters for `events.emit` from an `EventMap` payload type (`void` takes 0 args). */
export type EventArgs<P> = [P] extends [void] ? [] : undefined extends P ? [payload?: P] : [payload: P];

/** Extracts services belonging to module `TId`, stripping the `${TId}:` prefix for `services.provide`. */
export type LocalServices<TId extends string> = {
  [K in keyof ServiceMap as K extends `${TId}:${infer Local}` ? Local : never]: ServiceMap[K];
};

/** Full definition passed to `defineModule()` to register a feature module. */
export interface ModuleMeta<
  TId extends string = string,
  TDebug extends ModuleDebugDef<any> | undefined = undefined,
  TAccounts extends readonly string[] = readonly []
> {
  id: TId;
  key: string;
  legacy?: string[];
  section?: string;
  title: string;
  help: string;
  options?: SettingOption[];
  hosts?: string[];
  layer?: FeatureLayer;
  requiresReload?: boolean;
  dependsOn?: string[];
  after?: string[];
  accounts?: TAccounts;
  debug?: TDebug;
  standalone?: ModuleStandaloneDef;
  migrate?: (m: MigrateContext) => void;
  setup: (
    ctx: ScopedFeatureContext<TId, CanModuleDebug<TDebug>, ModuleChannels<TDebug>, TAccounts[number]>
  ) => void | Promise<void>;
}

/** Normalized module entry exposed by the settings registry to the settings UI. */
export interface RegisteredFeature {
  id: string;
  section: string;
  title: string;
  help: string;
  toggle: SettingRow;
  options: SettingRow[];
  layer?: ModuleLayer;
  hosts?: string[];
  requiresReload?: boolean;
  dependsOn?: string[];
  after?: string[];
  accounts?: readonly string[];
  debug?: ModuleDebugDef;
  standalone?: ModuleStandaloneDef;
}

/** Diagnostic reason explaining why a module is currently inactive. */
export type ModuleDisableReason =
  | 'disabled'
  | 'dep-off'
  | 'dep-unavailable'
  | 'cycle'
  | 'layer-conflict'
  | 'id-collision'
  | 'invalid-id'
  | 'standalone-paused'
  | 'host-mismatch'
  | 'error';

/** Current activation status and dependency diagnostics for a registered module. */
export interface ModuleStatus {
  active: boolean;
  reason?: ModuleDisableReason;
  error?: string;
  missingDeps?: string[];
  disabledDeps?: string[];
}

/** Control-plane interface passed to shell modules (such as the settings UI) to inspect and reload modules. */
export interface ModuleHost {
  readonly api?: AniListClient;
  reload(ids: string[]): void;
  getStatus(id: string): ModuleStatus;
  resolveStagedStates(stagedEnabled: Record<string, boolean>): Record<string, ModuleStatus>;
  onStatusChange(cb: (id: string, status: ModuleStatus) => void): () => void;
  probeStandalone(id: string): Promise<boolean>;
}

/** External service account provider (e.g., AniList or MyAnimeList OAuth) registered for settings/auth UI. */
export interface AccountProvider {
  id: string;
  name: string;
  secretKeys: readonly string[];
  isConnected: () => boolean;
  connect: () => void;
  disconnect: () => void;
  onAuthCallback?: () => void | Promise<void>;
}

/** Passive observation event emitted for GraphQL requests and responses across `fetch` and Worker RPC. */
export interface GqlFetchEvent {
  phase: 'request' | 'response';
  url: string;
  query: string;
  variables: Record<string, any>;
  operationName?: string;
  status?: number;
  ok?: boolean;
  data?: any;
  errors?: readonly { message?: string; [key: string]: any }[];
}

export type GqlFetchListener = (event: GqlFetchEvent) => void;
/**
 * Predicate controlling whether Fast Load skips caching/serving a Worker RPC call.
 * @param query GraphQL query text.
 * @param variables GraphQL variables object.
 * @returns `true` to bypass Fast Load caching for the call.
 */
export type RpcBlocker = (query: string, variables: Record<string, any>) => boolean;

/** Context provided to response interceptors before GraphQL/RPC data reaches AniList UI code. */
export interface GqlInterceptContext {
  url: string;
  query: string;
  variables: Record<string, any>;
  operationName?: string;
  status: number;
  ok: boolean;
  data: any;
  errors?: readonly { message?: string; [key: string]: any }[];
  signal?: AbortSignal;
}

/** Modified GraphQL response payload returned by a `GqlResponseInterceptor`. */
export interface GqlInterceptResult {
  data?: any;
  errors?: readonly { message?: string; [key: string]: any }[];
}

/**
 * Async/sync transformer for GraphQL responses.
 * @param ctx Intercepted request and response context.
 * @returns Patched payload, or `null`/`undefined`/`void` to leave the response unchanged.
 */
export type GqlResponseInterceptor = (
  ctx: GqlInterceptContext
) => GqlInterceptResult | null | undefined | void | Promise<GqlInterceptResult | null | undefined | void>;

/** Bridge exposed by Fast Load so core hooks can inspect and clear its in-memory GraphQL/RPC caches. */
export interface FastLoadCacheBridge {
  getGqlStore: () => Map<string, any> | undefined;
  getRpcCache: () => Map<string, any> | undefined;
  getRpcInflight: () => Map<string, any> | undefined;
  getUserMap: () => Map<string, number> | undefined;
  getIdMap: () => Map<number, string> | undefined;
  clear: () => void;
  clearAuth: () => void;
}

/**
 * Low-level kernel hook coordinator shared between Fast Load, fallback `fetch`/Worker hooks,
 * and feature modules that observe or rewrite AniList GraphQL traffic.
 */
export interface CoreHooksApi {
  setSessionClearing(active: boolean): void;
  isSessionClearing(): boolean;
  getAuthHeader(): string | null;
  setAuthHeader(header: string | null): void;
  clearAuth(): void;
  registerCacheBridge(bridge: FastLoadCacheBridge): CleanupFn;
  getCacheBridge(): FastLoadCacheBridge | null;
  /**
   * Signals whether Fast Load owns `window.fetch` interception so the core fallback hook stands down.
   * @param active `true` while Fast Load handles `fetch` interception.
   * @returns Cleanup function releasing ownership.
   */
  markFetchOwner(active: boolean): CleanupFn;
  /**
   * Signals whether Fast Load owns `Worker.prototype.postMessage` interception so the fallback Worker hook stands down.
   * @param active `true` while Fast Load handles Worker RPC interception.
   * @returns Cleanup function releasing ownership.
   */
  markWorkerOwner(active: boolean): CleanupFn;
  hasGqlFetchSubscribers(): boolean;
  emitGqlFetch(event: GqlFetchEvent): void;
  onGqlFetch(cb: GqlFetchListener): CleanupFn;
  hasGqlInterceptors(): boolean;
  interceptGql(fn: GqlResponseInterceptor): CleanupFn;
  applyGqlInterceptors(ctx: GqlInterceptContext): Promise<GqlInterceptResult | null>;
  blockRpc(fn: RpcBlocker): CleanupFn;
  isRpcBlocked(query: string, variables: Record<string, any>): boolean;
  setPrefetchPaused(paused: boolean): CleanupFn;
  isPrefetchSuppressed(): boolean;
}

/** Point-in-time snapshot of the authenticated AniList viewer session. */
export interface AniListSessionSnapshot {
  userId: number | null;
  username: string | null;
  scoreFormat: string | null;
}

/** Partial viewer identity hint discovered from page DOM/Vue state or API responses. */
export interface AniListViewerHint {
  userId?: number | null;
  username?: string | null;
}

/** Authenticated AniList viewer session manager backed by userscript storage and page state hints. */
export interface AniListSession {
  hasAuth: (opts?: { reconcile?: boolean }) => boolean;
  clear: () => void;
  syncFromPage?: () => void;
  peek: (opts?: { reconcile?: boolean }) => AniListSessionSnapshot;
  readonly userId: number | null;
  readonly username: string | null;
  readonly scoreFormat: string | null;
  recordHint: (hint: AniListViewerHint) => void;
}

/** Authenticated AniList viewer profile details returned by `api.viewer()`. */
export interface ViewerInfo {
  id: number;
  name: string;
  scoreFormat: string;
}

/** Single AniList media record with optional viewer list entry status. */
export interface MediaEntry {
  id: number;
  idMal: number | null;
  format: string;
  title: {
    userPreferred?: string;
    english?: string;
    romaji?: string;
    native?: string;
  };
  episodes: number | null;
  chapters: number | null;
  status: string;
  season?: string;
  seasonYear?: number;
  nextAiringEpisode?: {
    episode: number;
  };
  mediaListEntry?: {
    score: number;
    progress: number;
    status: string;
    completedAt?: {
      year?: number | null;
      month?: number | null;
      day?: number | null;
    } | null;
  };
}

/** Individual list entry inside an AniList `MediaListCollection` group. */
export interface MediaListEntryItem {
  id: number;
  mediaId: number;
  status: string;
  score: number;
  progress: number;
  progressVolumes?: number;
  repeat?: number;
  priority?: number;
  notes?: string;
  customLists?: Record<string, boolean>;
  startedAt?: { year?: number; month?: number; day?: number };
  completedAt?: { year?: number; month?: number; day?: number };
  media?: {
    id: number;
    idMal: number | null;
    format?: string;
    episodes?: number | null;
    chapters?: number | null;
    status?: string;
    title?: {
      userPreferred?: string;
      english?: string;
      romaji?: string;
      native?: string;
    };
    coverImage?: {
      medium?: string;
      large?: string;
      extraLarge?: string;
    };
    [extraField: string]: any;
  };
}

/** Status or custom list bucket in an AniList `MediaListCollection`. */
export interface MediaListGroup {
  name: string;
  isCustomList: boolean;
  status: string | null;
  entries: MediaListEntryItem[];
}

/** Raw GraphQL `MediaListCollection` payload shape. */
export interface MediaListCollectionData {
  hasNextChunk?: boolean;
  user?: {
    id: number;
    name: string;
  };
  lists: MediaListGroup[];
}

/** Normalized wrapper returned by `AniListClient.getMediaList`, including flattened `allEntries`. */
export interface MediaListResult {
  collection: MediaListCollectionData;
  lists: MediaListGroup[];
  allEntries: MediaListEntryItem[];
  user?: { id: number; name: string };
}

/** Per-request cache and retry controls for `AniListClient.query`. */
export interface QueryOptions {
  retries?: number;
  forceFresh?: boolean;
  signal?: AbortSignal;
}

/** High-level AniList GraphQL client with subset caching, rate limiting, and mutation helpers. */
export interface AniListClient {
  query: <T = any>(
    q: string,
    variables?: Record<string, any>,
    optionsOrRetries?: number | QueryOptions
  ) => Promise<T>;
  getMediaList: (
    target: number | string,
    type?: 'ANIME' | 'MANGA',
    options?: {
      forceFresh?: boolean;
      userId?: number;
      userName?: string;
      signal?: AbortSignal;
      /** Extra GraphQL `media { ... }` fields merged into the cached subset query. */
      mediaFields?: string | readonly string[];
    }
  ) => Promise<MediaListResult>;
  viewer: (forceFresh?: boolean, opts?: { signal?: AbortSignal }) => Promise<ViewerInfo | null>;
  clearViewer: () => void;
  invalidate: (entityKeyPrefix?: string) => void;
  invalidateMediaList: (target?: number | string, type?: 'ANIME' | 'MANGA') => void;
  hasAuth: (opts?: { reconcile?: boolean }) => boolean;
  /**
   * Gets the active AniList rate-limit backoff deadline.
   * @returns Epoch timestamp (ms) until requests can resume, or `0` if ready.
   */
  resumeAt: () => number;
  media: {
    get: (
      id: number | string,
      type: 'ANIME' | 'MANGA',
      opts?: { throwAuth?: boolean; signal?: AbortSignal }
    ) => Promise<MediaEntry | null>;
    save: (
      id: number | string,
      type: 'ANIME' | 'MANGA',
      patch: {
        score?: number;
        progress?: number;
        status?: string;
        completedAt?: { year: number; month: number; day: number };
      },
      opts?: { signal?: AbortSignal }
    ) => Promise<NonNullable<MediaEntry['mediaListEntry']> | null>;
  };
  session: AniListSession;
}

/** Module-namespaced `GM_*Value` key/value store (`clear()` removes only keys within this scope). */
export interface StorageScope {
  get: <T>(key: string, def?: T) => T;
  set: <T>(key: string, val: T) => void;
  del: (key: string) => void;
  watch: (key: string, cb: (key: string, oldVal: any, newVal: any, remote: boolean) => void) => CleanupFn;
  clear: () => void;
}

/** Declarative specification for lifecycle-managed UI mounting via `ctx.mount()`. */
export interface MountSpec<T extends Element = HTMLElement> {
  id?: string;
  anchor: string | (() => Element | null);
  position?: InsertPosition;
  create: () => T | null;
  match?: () => boolean;
  /** Registers the mounted element selector as owned UI so `onBodyMutation` ignores self-mutations. */
  ownUi?: boolean;
  style?: MountStyleSource;
  onMount?: (el: T) => void | CleanupFn;
}

/** Cross-origin HTTP client backed by `GM_xmlhttpRequest` and `GM_download`. */
export interface HttpClient {
  request: (url: string, opts?: HttpRequestOptions) => Promise<any>;
  text: (url: string, opts?: HttpRequestOptions) => Promise<string>;
  json: <T = any>(url: string, opts?: HttpRequestOptions) => Promise<T>;
  download: (url: string, name: string, opts?: HttpDownloadOptions) => Promise<'download' | 'tab'>;
}

/** Per-route lifecycle scope passed to `onRoute()` handlers; automatically aborts/cleans up on navigation away. */
export interface RouteContext {
  url: URL;
  pathname: string;
  match: RegExpMatchArray | null;
  readonly signal: AbortSignal;
  getId: (name?: string) => string;
  onCleanup: (fn: CleanupFn) => void;
  ready: (cb: () => void) => CleanupFn;
  onBodyMutation: (cb: (mutations: MutationRecord[]) => void) => CleanupFn;
  observe: (
    target: Node | null | undefined,
    options: MutationObserverInit,
    cb: MutationCallback
  ) => CleanupFn;
  listen: (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => CleanupFn;
  interval: (fn: () => void, ms: number) => CleanupFn;
  timeout: (fn: () => void, ms: number) => CleanupFn;
  debounce: <T extends (...args: any[]) => void>(fn: T, ms?: number) => DebouncedFn<T>;
  raf: (fn: FrameRequestCallback) => CleanupFn;
  mount: <T extends Element = HTMLElement>(spec: MountSpec<T>) => MountHandle<T>;
  addStyle: AddStyleFn;
  modal: (opts: ModalOptions) => ModalHandle;
  confirm: (opts: string | ConfirmOptions) => Promise<boolean>;
  alert: (opts: string | AlertOptions) => Promise<void>;
  waitForSelector: <T extends HTMLElement = HTMLElement>(selector: string, timeoutMs?: number) => Promise<T | null>;
  http: HttpClient;
  api: Omit<AniListClient, 'session'>;
}

/** Request parameters forwarded to `GM_xmlhttpRequest` by `HttpClient`. */
export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  data?: any;
  timeout?: number;
  responseType?: 'text' | 'json' | 'arraybuffer' | 'blob' | 'document' | 'stream';
  signal?: AbortSignal;
  [key: string]: any;
}

/** Options for `HttpClient.download`. */
export interface HttpDownloadOptions {
  saveAs?: boolean;
  /** Opens the target URL in a new tab when `GM_download` fails or is unavailable (defaults to `true`). */
  openTabOnError?: boolean;
  signal?: AbortSignal;
}

/** Inter-module service registry surface for publishing and consuming typed services. */
export interface FeatureServices {
  provide(localName: never, impl: never): CleanupFn;
  get<K extends keyof ServiceMap>(fullName: K): ServiceMap[K] | undefined;
  onAvailable<K extends keyof ServiceMap>(fullName: K, cb: (impl: ServiceMap[K]) => void | CleanupFn): CleanupFn;
}

/** Typed pub/sub event bus supporting normal and retained (sticky last-value) events. */
export interface FeatureEvents {
  emit<K extends keyof EventMap>(event: K, ...args: EventArgs<EventMap[K]>): void;
  emitRetained<K extends keyof EventMap>(event: K, ...args: EventArgs<EventMap[K]>): void;
  on<K extends keyof EventMap>(event: K, cb: (payload: EventMap[K]) => void): CleanupFn;
  onRetained<K extends keyof EventMap>(event: K, cb: (payload: EventMap[K]) => void): CleanupFn;
}

/** Scoped accessor for connected external accounts declared in `ModuleMeta.accounts`. */
export interface FeatureAccounts<TAccountId extends string = never> {
  get: (id: TAccountId) => AccountProvider | undefined;
  isConnected: (id: TAccountId) => boolean;
  connect: (id: TAccountId) => void;
  disconnect: (id: TAccountId) => void;
  clearSecrets: (providerId?: TAccountId) => void;
  watch: (id: TAccountId, cb: (connected: boolean) => void) => CleanupFn;
}

/** Indexed entity buckets maintained by `CoreCatalog` in IndexedDB. */
export type CatalogEntity =
  | 'Media:ANIME'
  | 'Media:MANGA'
  | 'Character'
  | 'Staff'
  | 'User'
  | 'Studio';

/** Partial calendar date returned by AniList GraphQL (`FuzzyDate`). */
export interface CatalogFuzzyDate {
  year?: number | null;
  month?: number | null;
  day?: number | null;
}

/** Shared fields selectable in `CoreCatalog` for both Anime and Manga entities. */
export interface CatalogMediaBaseSchema {
  id: number;
  idMal?: number | null;
  type?: 'ANIME' | 'MANGA' | string;
  title?: {
    romaji?: string | null;
    english?: string | null;
    native?: string | null;
    userPreferred?: string | null;
  } | null;
  synonyms?: string[] | null;
  genres?: string[] | null;
  tags?: Array<{
    name: string;
    rank?: number | null;
    isMediaSpoiler?: boolean | null;
  }> | null;
  format?: string | null;
  status?: string | null;
  countryOfOrigin?: string | null;
  source?: string | null;
  externalLinks?: Array<{
    id?: number | null;
    site?: string | null;
    url?: string | null;
    type?: string | null;
  }> | null;
  popularity?: number | null;
  averageScore?: number | null;
  meanScore?: number | null;
  favourites?: number | null;
  isAdult?: boolean | null;
  siteUrl?: string | null;
  startDate?: CatalogFuzzyDate | null;
  endDate?: CatalogFuzzyDate | null;
  coverImage?: {
    medium?: string | null;
    large?: string | null;
    extraLarge?: string | null;
    color?: string | null;
  } | null;
  bannerImage?: string | null;
  studios?: {
    nodes?: Array<{
      id: number;
      name?: string | null;
      isAnimationStudio?: boolean | null;
    }> | null;
  } | null;
  characters?: {
    nodes?: Array<{
      id: number;
      name?: {
        full?: string | null;
        native?: string | null;
        userPreferred?: string | null;
      } | null;
      image?: {
        medium?: string | null;
      } | null;
    }> | null;
  } | null;
}

/** Selectable catalog fields specific to `Media:ANIME`. */
export interface CatalogMediaAnimeSchema extends CatalogMediaBaseSchema {
  episodes?: number | null;
  duration?: number | null;
  season?: string | null;
  seasonYear?: number | null;
  nextAiringEpisode?: {
    episode?: number | null;
    airingAt?: number | null;
    timeUntilAiring?: number | null;
  } | null;
}

/** Selectable catalog fields specific to `Media:MANGA`. */
export interface CatalogMediaMangaSchema extends CatalogMediaBaseSchema {
  chapters?: number | null;
  volumes?: number | null;
}

/** Selectable catalog fields for `Character` entities. */
export interface CatalogCharacterSchema {
  id: number;
  name?: {
    first?: string | null;
    middle?: string | null;
    last?: string | null;
    full?: string | null;
    native?: string | null;
    alternative?: string[] | null;
    alternativeSpoiler?: string[] | null;
    userPreferred?: string | null;
  } | null;
  image?: {
    medium?: string | null;
    large?: string | null;
  } | null;
  gender?: string | null;
  favourites?: number | null;
  siteUrl?: string | null;
}

/** Selectable catalog fields for `Staff` entities. */
export interface CatalogStaffSchema {
  id: number;
  name?: {
    first?: string | null;
    middle?: string | null;
    last?: string | null;
    full?: string | null;
    native?: string | null;
    alternative?: string[] | null;
    userPreferred?: string | null;
  } | null;
  image?: {
    medium?: string | null;
    large?: string | null;
  } | null;
  languageV2?: string | null;
  primaryOccupations?: string[] | null;
  gender?: string | null;
  favourites?: number | null;
  siteUrl?: string | null;
}

/** Selectable catalog fields for `User` entities. */
export interface CatalogUserSchema {
  id: number;
  name?: string | null;
  avatar?: {
    medium?: string | null;
    large?: string | null;
  } | null;
  siteUrl?: string | null;
}

/** Selectable catalog fields for `Studio` entities. */
export interface CatalogStudioSchema {
  id: number;
  name?: string | null;
  isAnimationStudio?: boolean | null;
  favourites?: number | null;
  siteUrl?: string | null;
}

/** Maps each `CatalogEntity` discriminant to its full GraphQL projection schema. */
export interface CatalogSchemaMap {
  'Media:ANIME': CatalogMediaAnimeSchema;
  'Media:MANGA': CatalogMediaMangaSchema;
  Character: CatalogCharacterSchema;
  Staff: CatalogStaffSchema;
  User: CatalogUserSchema;
  Studio: CatalogStudioSchema;
}

/** Recursive field selection tree where `true` selects a scalar or expands all child fields of a sub-object. */
export type CatalogSelectionFor<T> = {
  readonly [K in keyof T]?: NonNullable<T[K]> extends readonly (infer U)[]
    ? U extends object
      ? boolean | CatalogSelectionFor<U>
      : boolean
    : NonNullable<T[K]> extends object
      ? boolean | CatalogSelectionFor<NonNullable<T[K]>>
      : boolean;
};

/** Narrows schema `T` to only the fields requested in selection tree `S`. */
export type CatalogProjectedItem<T, S> = {
  [K in keyof S & keyof T]?: true extends S[K]
    ? T[K]
    : NonNullable<T[K]> extends readonly (infer U)[]
      ? U extends object
        ? CatalogProjectedItem<U, S[K]>[] | Extract<T[K], null | undefined>
        : T[K]
      : NonNullable<T[K]> extends object
        ? CatalogProjectedItem<NonNullable<T[K]>, S[K]> | Extract<T[K], null | undefined>
        : T[K];
};

/** Projected catalog record guaranteed to include the entity's numeric AniList `id`. */
export type CatalogProjected<T, S> = {
  id: number;
} & CatalogProjectedItem<T, S>;

/** Background seeding configuration for `CatalogApi.subscribe`. */
export interface CatalogSubscribeOptions {
  /** Target count of top-popular entries to backfill from AniList in the background. */
  seedTop?: number;
}

/** Diagnostic snapshot of a catalog entity store's coverage and background maintenance state. */
export interface CatalogStats {
  entity: CatalogEntity;
  count: number;
  completeCount: number;
  seedTop: number;
  seedFloorReached: boolean;
  maxSeenId: number;
  nextSeedPage: number;
  compactionPending: boolean;
}

/** Subscription handle providing cached reads, on-demand hydration, and invalidation events for a `CatalogEntity`. */
export interface CatalogHandle<TItem = Record<string, any>> {
  readonly entity: CatalogEntity;
  getAll: (opts?: { signal?: AbortSignal }) => Promise<TItem[]>;
  getByIds: (ids: readonly number[], opts?: { signal?: AbortSignal }) => Promise<TItem[]>;
  /**
   * Fetches missing or stale requested IDs from AniList.
   * @param ids Numeric AniList entity IDs to hydrate.
   * @param opts Set `forceFresh` to bypass cached entries; pass `signal` to cancel.
   * @returns Hydrated catalog items.
   */
  hydrate: (ids: readonly number[], opts?: { forceFresh?: boolean; signal?: AbortSignal }) => Promise<TItem[]>;
  getStats: () => Promise<CatalogStats>;
  onUpdate: (cb: () => void) => CleanupFn;
  clear: () => Promise<void>;
  unsubscribe: CleanupFn;
}

/** Shared local catalog cache API backed by passive GraphQL sniffing and background seeding. */
export interface CatalogApi {
  subscribe: <K extends CatalogEntity, const S extends CatalogSelectionFor<CatalogSchemaMap[K]>>(
    entity: K,
    select: S,
    opts?: CatalogSubscribeOptions
  ) => CatalogHandle<CatalogProjected<CatalogSchemaMap[K], S>>;
}

/** Runtime context provided to feature modules during `setup()`, automatically disposing all registered resources on teardown. */
export interface FeatureContext<
  TCanDebug extends boolean = false,
  TAccountId extends string = never
> {
  readonly id: string;
  readonly title: string;
  readonly help: string;
  readonly signal: AbortSignal;
  getId: (name?: string) => string;
  get: <T = any>(key: string) => T;
  set: (key: string, val: any) => void;
  storage: StorageScope;
  persistent: <T extends Record<string, any>>(key: string, prune?: (data: T) => void) => PersistentCache<T>;
  ready: (cb: () => void) => CleanupFn;
  onNav: (cb: () => void) => CleanupFn;
  onBodyMutation: (cb: (mutations: MutationRecord[]) => void) => CleanupFn;
  onRoute: {
    (handler: (rc: RouteContext) => void | Promise<void> | CleanupFn): CleanupFn;
    (
      match: RegExp | ((url: URL) => boolean),
      handler: (rc: RouteContext) => void | Promise<void> | CleanupFn
    ): CleanupFn;
  };
  mount: <T extends Element = HTMLElement>(spec: MountSpec<T>) => MountHandle<T>;
  addStyle: AddStyleFn;
  modal: (opts: ModalOptions) => ModalHandle;
  confirm: (opts: string | ConfirmOptions) => Promise<boolean>;
  alert: (opts: string | AlertOptions) => Promise<void>;
  listen: (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => CleanupFn;
  interval: (fn: () => void, ms: number) => CleanupFn;
  timeout: (fn: () => void, ms: number) => CleanupFn;
  debounce: <T extends (...args: any[]) => void>(fn: T, ms?: number) => DebouncedFn<T>;
  raf: (fn: FrameRequestCallback) => CleanupFn;
  observe: (
    target: Node | null | undefined,
    options: MutationObserverInit,
    cb: MutationCallback
  ) => CleanupFn;
  trackEl: <T extends Element>(el: T) => T;
  waitForSelector: <T extends HTMLElement = HTMLElement>(selector: string, timeoutMs?: number) => Promise<T | null>;
  /**
   * Executes a callback while muting `Core` body mutation notifications (useful for self-DOM updates).
   * @param fn Synchronous DOM update callback.
   */
  silently: (fn: () => void) => void;
  ownUi: (selector: string) => CleanupFn;
  onCleanup: (fn: CleanupFn) => void;
  http: HttpClient;
  api: Omit<AniListClient, 'session'>;
  session: AniListSession;
  accounts: FeatureAccounts<TAccountId>;
  toast: ToastApi;
  menuCommand: (label: string, onClick: () => void) => CleanupFn;
  services: FeatureServices;
  events: FeatureEvents;
  hooks: CoreHooksApi;
  catalog: CatalogApi;
  log: FeatureLogView<TCanDebug>;
  setStandalonePaused: (paused: boolean) => void;
}

/** `FeatureContext` narrowed with module-specific `id`, local `services.provide`, and typed `log.channel()`. */
export interface ScopedFeatureContext<
  TId extends string,
  TCanDebug extends boolean = false,
  TChannels extends Record<string, ModuleDebugChannelDef> = {},
  TAccountId extends string = never
> extends Omit<FeatureContext<TCanDebug, TAccountId>, 'id' | 'log' | 'services'> {
  readonly id: TId;
  services: {
    provide<K extends keyof LocalServices<TId>>(localName: K, impl: LocalServices<TId>[K]): CleanupFn;
    get<K extends keyof ServiceMap>(fullName: K): ServiceMap[K] | undefined;
    onAvailable<K extends keyof ServiceMap>(fullName: K, cb: (impl: ServiceMap[K]) => void | CleanupFn): CleanupFn;
  };
  log: ModuleLog<TCanDebug, TChannels>;
}

/** Parsed AniList `/anime/:id` or `/manga/:id` URL route metadata. */
export interface MediaRoute {
  kind: 'anime' | 'manga';
  type: 'ANIME' | 'MANGA';
  id: number;
}

/** Internal normalized module record stored by the core registry. */
export interface ModuleDef {
  name: string;
  setting: string | null;
  init: () => void | Promise<void>;
  hosts: string[];
  early: boolean;
  layer: ModuleLayer;
  dependsOn: string[];
  after: string[];
}
