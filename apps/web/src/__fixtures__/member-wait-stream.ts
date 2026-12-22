/** Keep the transport installed across subsequent reads so the trial can
 * detect any unexpected request to rejoin a paused turn. */
export const installMemberWaitStream = () => {
  const previousFetch = globalThis.fetch;
  const requests: string[] = [];
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(await request.text());
      return new Response(stream.readable, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
    { preconnect: previousFetch.preconnect },
  );
  return {
    requests,
    writable: stream.writable,
    restore: () => {
      globalThis.fetch = previousFetch;
    },
  };
};
