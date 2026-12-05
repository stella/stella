/**
 * Sends the auth client's session read while the application's chunks
 * download, and leaves it for the auth client (src/boot-prefetch.ts owns the
 * contract and renders this element's data attributes). Runs after
 * handoff-init.js: a pending sign-in handoff changes the session first.
 */
(() => {
  const script = document.currentScript;
  const url = script?.dataset.sessionUrl;
  if (!url || window.hasStellaHandoff?.()) return;
  const controller = new AbortController();
  // The budget bounds the wait for response headers, as the auth client's.
  const timeout = setTimeout(
    () => controller.abort(),
    Number(script.dataset.timeoutMs),
  );
  window.stellaBootSession = {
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
