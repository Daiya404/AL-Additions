import { createCoreLogger, store } from '../utils/helpers';
import type { AccountProvider, CleanupFn } from '../types';

const coreLog = createCoreLogger('core');
const providers = new Map<string, AccountProvider>();

interface AccountWatcherEntry {
  providerId: string;
  cb: (connected: boolean) => void;
  active: boolean;
  lastConnected: boolean;
  keyUnsubs: CleanupFn[];
}

// Watchers are indexed by providerId so callers can subscribe before a provider registers.
const watchersByProvider = new Map<string, Set<AccountWatcherEntry>>();

function isProviderConnected(providerId: string): boolean {
  try {
    return !!providers.get(providerId)?.isConnected();
  } catch {
    return false;
  }
}

function clearEntryKeyUnsubs(entry: AccountWatcherEntry): void {
  for (const unsub of entry.keyUnsubs) {
    try {
      unsub();
    } catch {}
  }
  entry.keyUnsubs.length = 0;
}

/**
 * Fires the watcher only when the boolean connected state flips, ignoring same-state key rotations.
 * @param entry Watcher registration to check and notify.
 */
function notifyWatcherTransition(entry: AccountWatcherEntry): void {
  if (!entry.active) return;
  const next = isProviderConnected(entry.providerId);
  if (next === entry.lastConnected) return;
  entry.lastConnected = next;
  try {
    entry.cb(next);
  } catch (e) {
    coreLog.error(`Account watcher (${entry.providerId}) failed:`, e);
  }
}

function bindEntryKeys(entry: AccountWatcherEntry): void {
  clearEntryKeyUnsubs(entry);
  if (!entry.active) return;
  const keys = getAccountSecretKeys(entry.providerId);
  for (const key of keys) {
    entry.keyUnsubs.push(
      store.watch(key, () => {
        notifyWatcherTransition(entry);
      })
    );
  }
}

function reconcileWatchersForProvider(providerId: string): void {
  const set = watchersByProvider.get(providerId);
  if (!set) return;
  // Snapshot because callbacks may unsubscribe synchronously during transition.
  for (const entry of [...set]) {
    if (!entry.active) continue;
    bindEntryKeys(entry);
    notifyWatcherTransition(entry);
  }
}

/**
 * Registers an external account provider and reconciles any pre-existing watchers for its ID.
 * @param provider Provider implementation to register under `provider.id`.
 * @returns Cleanup that unregisters only if this exact provider instance is still active.
 */
export function registerAccountProvider(provider: AccountProvider): CleanupFn {
  providers.set(provider.id, provider);
  reconcileWatchersForProvider(provider.id);
  return () => {
    if (providers.get(provider.id) === provider) {
      providers.delete(provider.id);
      reconcileWatchersForProvider(provider.id);
    }
  };
}

/**
 * Watches connection state transitions for a provider ID, even before the provider is registered.
 * Only state flips are emitted; initial state is not pushed synchronously.
 * @param providerId Account provider ID to observe.
 * @param cb Callback invoked with the new connected state on each flip.
 * @returns Cleanup that unsubscribes this watcher.
 */
export function watchAccountProvider(providerId: string, cb: (connected: boolean) => void): CleanupFn {
  const entry: AccountWatcherEntry = {
    providerId,
    cb,
    active: true,
    lastConnected: isProviderConnected(providerId),
    keyUnsubs: []
  };
  let set = watchersByProvider.get(providerId);
  if (!set) {
    set = new Set();
    watchersByProvider.set(providerId, set);
  }
  set.add(entry);
  bindEntryKeys(entry);

  return () => {
    if (!entry.active) return;
    entry.active = false;
    clearEntryKeyUnsubs(entry);
    set?.delete(entry);
    if (set && set.size === 0 && watchersByProvider.get(providerId) === set) {
      watchersByProvider.delete(providerId);
    }
  };
}

/**
 * Looks up a registered account provider by ID.
 * @param id Provider ID to retrieve.
 * @returns Registered provider instance, or `undefined` if not found.
 */
export function getAccountProvider(id: string): AccountProvider | undefined {
  return providers.get(id);
}

/**
 * Lists currently registered account providers.
 * @returns Snapshot array of active provider instances.
 */
export function listAccountProviders(): AccountProvider[] {
  return [...providers.values()];
}

/**
 * Collects deduplicated GM storage secret keys across one or all providers.
 * @param providerId Target provider ID; omit to include all registered providers.
 * @returns Deduplicated storage key list.
 */
export function getAccountSecretKeys(providerId?: string): string[] {
  if (providerId !== undefined) {
    const p = providers.get(providerId);
    return p ? [...new Set(p.secretKeys)] : [];
  }
  const keys = new Set<string>();
  for (const p of providers.values()) {
    for (const k of p.secretKeys) keys.add(k);
  }
  return [...keys];
}

/**
 * Deletes stored GM secret keys for one or all registered providers.
 * @param providerId Target provider ID; omit to clear all registered providers.
 */
export function clearAccountSecrets(providerId?: string): void {
  for (const key of getAccountSecretKeys(providerId)) {
    store.del(key);
  }
}

/** Runs every registered provider's OAuth/auth callback in isolation so one failure does not block others. */
export async function runAccountAuthCallbacks(): Promise<void> {
  for (const p of [...providers.values()]) {
    if (!p.onAuthCallback) continue;
    try {
      await p.onAuthCallback!();
    } catch (e) {
      coreLog.error(`Account auth callback (${p.id}) failed:`, e);
    }
  }
}
