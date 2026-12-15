'use strict';

export class TimeoutError extends Error {
  previous: Error | undefined;

  constructor(message: string, previousError?: Error) {
    super(message);
    this.name = "TimeoutError";
    this.previous = previousError;
  }
}

export type MatchOption =
  | string
  | RegExp
  | Error
  | Function;

export interface Options {
  max: number;
  timeout?: number | undefined;
  match?: MatchOption[] | MatchOption | undefined;
  backoffBase?: number | undefined;
  backoffExponent?: number | undefined;
  backoffJitter?: number | undefined;
  report?: ((message: string, obj: CoercedOptions, err?: any) => void) | undefined;
  name?: string | undefined;
}

type CoercedOptions = {
  $current: number;
  max: number;
  timeout?: number | undefined;
  match: MatchOption[];
  backoffBase: number;
  backoffExponent: number;
  backoffJitter?: number;
  report?: ((message: string, obj: CoercedOptions, err?: any) => void) | undefined;
  name?: string | undefined;
}
type MaybePromise<T> = PromiseLike<T> | T;
type RetryCallback<T> = ({ current }: { current: CoercedOptions['$current'] }) => MaybePromise<T>;

function matches(match : MatchOption, err: Error) {
  if (typeof match === 'function') {
    try {
      if (err instanceof match) return true;
    } catch (_) {
      return !!match(err);
    }
  }
  if (match === err.toString()) return true;
  if (match === err.message) return true;
  return match instanceof RegExp
    && (match.test(err.message) || match.test(err.toString()));
}

export function applyJitter(delayMs: number, maxJitterMs: number): number {
  const newDelayMs = delayMs + (Math.random() * maxJitterMs * (Math.random() > 0.5 ? 1 : -1));
  return Math.max(0, newDelayMs);
}

export function retryAsPromised<T>(callback : RetryCallback<T>, optionsInput : Options | number | CoercedOptions) : Promise<T> {
  if (!callback || !optionsInput) {
    throw new Error(
      'retry-as-promised must be passed a callback and a options set'
    );
  }

  optionsInput = (typeof optionsInput === "number" ? {max: optionsInput} : optionsInput) as Options | CoercedOptions;

  const options : CoercedOptions = {
    $current: "$current" in optionsInput ? optionsInput.$current : 1,
    max: optionsInput.max,
    timeout: optionsInput.timeout || undefined,
    match: optionsInput.match ? Array.isArray(optionsInput.match) ? optionsInput.match : [optionsInput.match] : [],
    backoffBase: optionsInput.backoffBase === undefined ? 100 : optionsInput.backoffBase,
    backoffExponent: optionsInput.backoffExponent || 1.1,
    backoffJitter: optionsInput.backoffJitter || 0.0,
    report: optionsInput.report,
    name: optionsInput.name || callback.name || 'unknown'
  };

  if (options.match && !Array.isArray(options.match)) options.match = [options.match];

  return new Promise<T>(function(resolve, reject) {
    let lastError : Error | undefined;

    function runAttempt() {
      if (options.report) {
        options.report('Trying ' + options.name + ' #' + options.$current + ' at ' + new Date().toLocaleTimeString(), options);
      }

      let timeout : NodeJS.Timeout | undefined;
      let attemptPromise : Promise<T>;
      try {
        attemptPromise = Promise.resolve(callback({ current: options.$current }));
      } catch (syncErr) {
        attemptPromise = Promise.reject(syncErr);
      }

      let racePromise : Promise<T>;
      if (options.timeout) {
        const timeoutPromise = new Promise<never>(function(_, rejectTimeout) {
          timeout = setTimeout(function() {
            rejectTimeout(new TimeoutError(options.name + ' timed out', lastError));
          }, options.timeout);
        });
        // Prevent unhandled rejection if callback rejects after timing out
        attemptPromise.catch(function() {});
        racePromise = Promise.race([attemptPromise, timeoutPromise]);
      } else {
        racePromise = attemptPromise;
      }

      racePromise
        .then(function(result) {
          if (timeout) clearTimeout(timeout);
          resolve(result);
        })
        .catch(function(err) {
          if (timeout) clearTimeout(timeout);

          const isTimeout = err instanceof TimeoutError;
          if (!isTimeout) {
            lastError = err;
          }
          if (options.report) options.report((err && err.toString()) || err, options, err);

          // Should not retry if max has been reached
          var shouldRetry = options.$current! < options.max;
          if (!shouldRetry) return reject(err);
          if (isTimeout) {
            // Only retry TimeoutError when explicitly matched so callers omitting match keep existing timeout behavior
            shouldRetry = options.match.length > 0 && options.match.some(function (match) {
              return matches(match, err);
            });
          } else {
            shouldRetry = options.match.length === 0 || options.match.some(function (match) {
              return matches(match, err);
            });
          }
          if (!shouldRetry) return reject(err);

          var retryDelay = options.backoffBase * Math.pow(options.backoffExponent, options.$current - 1);
          const backoffJitter = options.backoffJitter;
          if (backoffJitter !== undefined) {
            retryDelay = applyJitter(retryDelay, backoffJitter);
          }

          // Do some accounting
          options.$current++;
          if (options.report) options.report(`Retrying ${options.name} (${options.$current})`, options);

          if (retryDelay) {
            // Use backoff function to ease retry rate
            if (options.report) options.report(`Delaying retry of ${options.name} by ${retryDelay}`, options);
            setTimeout(runAttempt, retryDelay);
          } else {
            runAttempt();
          }
        });
    }

    runAttempt();
  });
};

export default retryAsPromised;