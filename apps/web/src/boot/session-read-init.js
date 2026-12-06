// Inlined verbatim into the document head; see boot-prefetch.ts.
(() => {
  if (globalThis.stellaBootSession) {
    return;
  }
  const data = document.currentScript?.dataset;
  const url = data?.["sessionUrl"];
  const acceptLanguage = data?.["acceptLanguage"];
  const timeoutMs = Number(data?.["timeoutMs"]);
  // A pending sign-in handoff changes the session first: handoff-init.js
  // reports it once it has run, and until then its code is in the fragment.
  const handoff =
    globalThis.hasStellaHandoff?.() ||
    new URLSearchParams(globalThis.location.hash.slice(1)).has("sh");
  if (!url || !acceptLanguage || !(timeoutMs > 0) || handoff) {
    return;
  }
  const controller = new AbortController();
  // The budget bounds the wait for response headers, as the auth client's;
  // the reason tells the auth client the read timed out.
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("Fetch timed out", "TimeoutError"));
  }, timeoutMs);
  globalThis.stellaBootSession = {
    status: "pending",
    url,
    controller,
    // SAFETY: the script runs before any module and cannot import
    // fetchWithTimeout; it arms its own timer on this controller above.
    // oxlint-disable-next-line require-fetch-timeout/require-fetch-timeout
    outcome: fetch(url, {
      method: "GET",
      credentials: "include",
      headers: { "Accept-Language": acceptLanguage },
      signal: controller.signal,
    })
      .then(
        (response) => /** @type {const} */ ({ type: "response", response }),
        (/** @type {unknown} */ error) =>
          /** @type {const} */ ({ type: "failed", error }),
      )
      .finally(() => {
        clearTimeout(timeout);
      }),
  };
})();
