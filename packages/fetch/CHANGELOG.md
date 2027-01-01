# @stll/fetch

## 0.3.2

### Patch Changes

- [#13789](https://github.com/stella/stella/pull/13789) [`ab07cba`](https://github.com/stella/stella/commit/ab07cba967ec45c68d61629a93900cdd76461a69) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Reading a response body passes the caller's abort reason to the transport when it cancels.

## 0.3.1

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.

## 0.3.0

### Minor Changes

- [#8055](https://github.com/stella/stella/pull/8055) [`0a79f8c`](https://github.com/stella/stella/commit/0a79f8cb32c2ae337280da83e8859af9d25ae3f4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A total deadline is now the only limit on a request: `fetchWithTimeout` turns off Bun's idle limit, which cut a response that stayed silent for about five minutes whatever the deadline allowed. A `headers` policy keeps it.

  Breaking for a custom `Fetcher`: `TransportRequestInit.timeout` can now be `false`, and a total deadline passes `false` where it passed the policy. Read the deadline from `signal` or `timeoutMs`.

## 0.2.0

### Minor Changes

- Return the transport's own `Response` for every timeout policy and remove the misleading transport-level `idle` policy. The new `@stll/fetch/body-reader` export reads a body with an idle deadline that restarts for each chunk and an optional byte limit: `iterateBodyWithIdleDeadline`, `readBodyWithIdleDeadline`, `readBodyTextWithIdleDeadline`, `readBodyJsonWithIdleDeadline` and `BodyByteLimitError`.

## 0.1.1

### Patch Changes

- [#7488](https://github.com/stella/stella/pull/7488) [`569b4a7`](https://github.com/stella/stella/commit/569b4a7f501e3e071d972c2e65422362e2fe3b2f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Hand a request with a numeric deadline straight to the transport and return its response unchanged, bounded by a total deadline on the request signal.

- [#7223](https://github.com/stella/stella/pull/7223) [`8899f5d`](https://github.com/stella/stella/commit/8899f5d2d10eafda2f7d9b5820f64604b2ff2e68) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Apply total request deadlines while response bodies are being consumed.

- [#7507](https://github.com/stella/stella/pull/7507) [`03ac637`](https://github.com/stella/stella/commit/03ac6373005168d48289d78dda0becbe311361de) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Return the transport's response unchanged for an explicit `total` deadline too, bounded through the request signal like the numeric form.

## 0.1.0

### Minor Changes

- [#6759](https://github.com/stella/stella/pull/6759) [`809d621`](https://github.com/stella/stella/commit/809d621af2d7286e4dd4982472c5074f343786ad) Thanks [@jan-kubica](https://github.com/jan-kubica)! - First release: `fetchWithTimeout` with a required headers or idle timeout, `createFetchWithTimeout`, `isConnectionFailure`, and the robots-aware polite fetch in `@stll/fetch/publisher`.
