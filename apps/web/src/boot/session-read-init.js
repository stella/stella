// Inlined verbatim into the document head; see boot-prefetch.ts.
(() => {
  if (globalThis.stellaBootSession) {
    return;
  }
  const data = document.currentScript?.dataset;
  const url = data?.["sessionUrl"];
  const acceptLanguage = data?.["acceptLanguage"];
  const timeoutMs = Number(data?.["timeoutMs"]);
  const channelName = data?.["sessionChannel"];
  const signalKey = data?.["sessionSignalKey"];
  // A pending sign-in handoff changes the session first: handoff-init.js
  // reports it once it has run, and until then its code is in the fragment.
  const handoff =
    globalThis.hasStellaHandoff?.() ||
    new URLSearchParams(globalThis.location.hash.slice(1)).has("sh");
  if (
    !url ||
    !acceptLanguage ||
    !(timeoutMs > 0) ||
    !channelName ||
    !signalKey ||
    handoff
  ) {
    return;
  }
  const controller = new AbortController();
  // Another tab's sign-in or sign-out (session-signal.ts) before the
  // application listens for one would leave the response stale, so it closes
  // the read and the first session read sends its own request. The auth
  // client releases this listener once it takes or closes the read.
  /** @type {() => void} */
  let onSessionChange = () => undefined;
  /** @type {() => void} */
  let release;
  if (typeof BroadcastChannel === "function") {
    const channel = new BroadcastChannel(channelName);
    channel.addEventListener("message", () => {
      onSessionChange();
    });
    release = () => {
      channel.close();
    };
  } else {
    /** @param {StorageEvent} event */
    const onStorage = (event) => {
      if (event.key === signalKey && event.newValue !== null) {
        onSessionChange();
      }
    };
    globalThis.addEventListener("storage", onStorage);
    release = () => {
      globalThis.removeEventListener("storage", onStorage);
    };
  }
  // The budget bounds the wait for response headers, as the auth client's;
  // the reason tells the auth client the read timed out.
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("Fetch timed out", "TimeoutError"));
  }, timeoutMs);
  // The script runs before any module and cannot import fetchWithTimeout;
  // it arms its own timer on this controller above.
  const request = fetch(url, {
    method: "GET",
    credentials: "include",
    redirect: "error",
    headers: { "Accept-Language": acceptLanguage },
    signal: controller.signal,
  });
  const read = {
    status: /** @type {const} */ ("pending"),
    url,
    controller,
    release,
    request,
    outcome: request
      .then((response) => /** @type {const} */ ({ type: "response", response }))
      .catch(
        (/** @type {unknown} */ error) =>
          /** @type {const} */ ({ type: "failed", error }),
      )
      .finally(() => {
        clearTimeout(timeout);
      }),
  };
  onSessionChange = () => {
    if (globalThis.stellaBootSession === read) {
      globalThis.stellaBootSession = { status: "closed" };
      controller.abort();
    }
    release();
  };
  globalThis.stellaBootSession = read;
})();
