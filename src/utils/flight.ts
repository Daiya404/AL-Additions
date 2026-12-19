import { createAbortError } from './helpers';

/** Per-caller cancellation and precondition options for awaiting a `SharedFlight`. */
export interface SharedFlightWaiterOptions {
  /** Caller-scoped abort signal; aborting only rejects this waiter unless no waiters remain. */
  signal?: AbortSignal;
  /** Synchronous precondition invoked before subscribing and again on fulfillment before resolving. */
  check?: () => void;
}

/** Configuration for `createSharedFlight`. */
export interface SharedFlightOptions<T> {
  /** Starts the underlying shared async operation using the flight's collective abort signal. */
  start: (signal: AbortSignal) => Promise<T>;
  /** Invoked when the last active waiter aborts before settlement and the underlying flight is aborted. */
  onEvict?: (flight: SharedFlight<T>) => void;
  /** Invoked once when the underlying promise fulfills or rejects (regardless of active waiter count). */
  onSettled?: (flight: SharedFlight<T>) => void;
  /** Custom abort error factory used when rejecting aborted waiters. */
  createAbortError?: (signal?: AbortSignal) => Error;
}

/** Reference-counted single-flight wrapper allowing multiple callers to share one abortable operation. */
export interface SharedFlight<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
  /** Number of currently attached, unsettled waiters; dropping to zero triggers collective abort. */
  waiters: number;
  settled: boolean;
  readonly wait: (opts?: SharedFlightWaiterOptions) => Promise<T>;
}

// Store internal hooks out-of-band so callers inspecting a SharedFlight only see public state.
const flightConfigs = new WeakMap<
  SharedFlight<any>,
  { makeAbortError: (signal?: AbortSignal) => Error; onEvict?: (flight: SharedFlight<any>) => void }
>();

/**
 * Attaches an independent waiter to an existing `SharedFlight`.
 * Tracks waiter reference count and aborts the shared controller (plus calls `onEvict`)
 * only when the final waiter aborts mid-flight.
 * @param flight Active or settled shared flight instance to join.
 * @param opts Optional caller abort signal and pre-/post-flight precondition check.
 * @returns Promise settling with the flight's result or rejecting on abort or failed check.
 */
export function attachFlightWaiter<T>(
  flight: SharedFlight<T>,
  opts?: SharedFlightWaiterOptions
): Promise<T> {
  const cfg = flightConfigs.get(flight);
  const makeAbortError = cfg?.makeAbortError ?? createAbortError;
  const onEvict = cfg?.onEvict;
  const check = opts?.check;
  const signal = opts?.signal;

  try {
    check?.();
  } catch (err) {
    return Promise.reject(err);
  }
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal));
  }

  flight.waiters++;
  if (!signal) {
    return flight.promise.then(
      (val) => {
        flight.waiters = Math.max(0, flight.waiters - 1);
        check?.();
        return val;
      },
      (err) => {
        flight.waiters = Math.max(0, flight.waiters - 1);
        throw err;
      }
    );
  }

  return new Promise<T>((resolve, reject) => {
    let done = false;
    // Guard against double-decrement if `signal` aborts in the same tick as `flight.promise` settling.
    const release = (): boolean => {
      if (done) return true;
      done = true;
      signal.removeEventListener('abort', onAbort);
      flight.waiters = Math.max(0, flight.waiters - 1);
      return false;
    };
    const onAbort = () => {
      if (release()) return;
      // Only abort the shared request when zero waiters remain so other active callers keep waiting.
      if (flight.waiters <= 0 && !flight.settled && !flight.controller.signal.aborted) {
        flight.controller.abort();
        onEvict?.(flight);
      }
      reject(makeAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    flight.promise.then(
      (val) => {
        if (release()) return;
        try {
          check?.();
          resolve(val);
        } catch (err) {
          reject(err);
        }
      },
      (err) => {
        if (release()) return;
        reject(err);
      }
    );
  });
}

/**
 * Starts a shared single-flight async operation with reference-counted waiter cancellation.
 * Synchronous errors thrown by `opts.start` are normalized into a rejected `flight.promise`.
 * @param opts Operation starter and lifecycle callbacks.
 * @returns Shared flight handle for attaching concurrent waiters.
 */
export function createSharedFlight<T>(opts: SharedFlightOptions<T>): SharedFlight<T> {
  const controller = new AbortController();
  const makeAbortError = opts.createAbortError ?? createAbortError;

  const flight: SharedFlight<T> = {
    controller,
    promise: null as unknown as Promise<T>,
    waiters: 0,
    settled: false,
    wait: (waiterOpts) => attachFlightWaiter(flight, waiterOpts)
  };
  flightConfigs.set(flight, {
    makeAbortError,
    onEvict: opts.onEvict as ((f: SharedFlight<any>) => void) | undefined
  });

  let rawPromise: Promise<T>;
  try {
    rawPromise = opts.start(controller.signal);
  } catch (err) {
    rawPromise = Promise.reject(err);
  }

  const promise = rawPromise.then(
    (val) => {
      flight.settled = true;
      opts.onSettled?.(flight);
      return val;
    },
    (err) => {
      flight.settled = true;
      opts.onSettled?.(flight);
      throw err;
    }
  );
  // Prevent unhandled-rejection noise if every waiter aborts and detaches before the underlying call rejects.
  promise.catch(() => {});
  (flight as { promise: Promise<T> }).promise = promise;
  return flight;
}
