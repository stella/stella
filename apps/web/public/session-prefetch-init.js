/**
 * Sends the auth client's session read while the application's chunks
 * download, and leaves it for the auth client (src/boot-prefetch.ts owns the
 * contract and renders this element's data attributes).
 *
 * Async, so it may run before or after handoff-init.js and the entry. It acts
 * only while the parser still runs and before anything opened or closed the
 * read; React inserting it on a client navigation finds the document loaded.
 */
(() => {
  if (document.readyState !== "loading" || window.stellaBootSession) return;
  const script = document.currentScript;
  const url = script?.dataset.sessionUrl;
  // A pending sign-in handoff changes the session first: handoff-init.js
  // reports it once it has run, and until then its code is in the fragment.
  const handoff =
    window.hasStellaHandoff?.() ||
    new URLSearchParams(window.location.hash.slice(1)).has("sh");
  if (!url || handoff) return;
  const controller = new AbortController();
  // The budget bounds the wait for response headers, as the auth client's.
  const timeout = setTimeout(
    () => controller.abort(),
    Number(script.dataset.timeoutMs),
  );
  window.stellaBootSession = {
    status: "pending",
    url,
    controller,
    outcome: fetch(url, {
      method: "GET",
      credentials: "include",
      headers: { "Accept-Language": script.dataset.acceptLanguage },
      signal: controller.signal,
    })
      .then(
        (response) => ({ type: "response", response }),
        (error) => ({ type: "failed", error }),
      )
      .finally(() => clearTimeout(timeout)),
  };
})();
