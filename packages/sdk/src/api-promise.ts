import type { ResponseMeta } from './meta.js';

export interface WithMeta<T> {
  data: T;
  meta: ResponseMeta;
}

/**
 * The promise every API call returns: awaiting it gives the response body, `withMeta()` gives the
 * body together with the response metadata. The request starts immediately, once.
 */
export class APIPromise<T> implements Promise<T> {
  readonly [Symbol.toStringTag] = 'APIPromise';
  readonly #result: Promise<WithMeta<T>>;
  #data: Promise<T> | undefined;

  constructor(result: Promise<WithMeta<T>>) {
    this.#result = result;
  }

  /** The response body together with request id, provider, attempts and rate-limit headers. */
  withMeta(): Promise<WithMeta<T>> {
    return this.#result;
  }

  // Derived lazily, so a caller that only uses withMeta() gets no unhandled rejection from here.
  #body(): Promise<T> {
    this.#data ??= this.#result.then((result) => result.data);
    return this.#data;
  }

  then<R1 = T, R2 = never>(
    onFulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.#body().then(onFulfilled, onRejected);
  }

  catch<R = never>(onRejected?: ((reason: unknown) => R | PromiseLike<R>) | null): Promise<T | R> {
    return this.#body().catch(onRejected);
  }

  finally(onFinally?: (() => void) | null): Promise<T> {
    return this.#body().finally(onFinally);
  }
}
