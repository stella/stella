import { Result } from "better-result";
import { once } from "node:events";
import type { Writable } from "node:stream";

// A retry loop can emit output indefinitely. Even noisy starts get at
// most two hours, well beyond cold image pulls and desktop compilation.
const MAX_STARTUP_MS = 2 * 60 * 60_000;

type StartupSample = {
  step: string;
  state: string;
  output?: number | string | undefined;
  lastLine?: string | undefined;
  failure?: string | undefined;
};

// Only new stages and producer output count. Repeated probes (including
// alternating connection failures) and the waiter's heartbeat do not.
export const startupWatch = (now: () => number, stallMs = 120_000) => {
  const seen = new Set<string>();
  const started = now();
  let lastProgress = started;
  let previousOutput: StartupSample["output"];
  return ({ step, state, output, lastLine, failure }: StartupSample) => {
    const time = now();
    if (
      !seen.has(state) ||
      (output !== undefined && output !== previousOutput)
    ) {
      lastProgress = time;
      seen.add(state);
      previousOutput = output;
    }
    const idle = time - lastProgress;
    const expired = time - started >= MAX_STARTUP_MS;
    if (!expired && failure === undefined && idle < stallMs) {
      return undefined;
    }
    const reason =
      failure ??
      (expired
        ? "exceeded the two-hour startup limit"
        : `stalled for ${String(Math.floor(idle / 1000))}s (${state})`);
    return `${step} ${reason}. Last output: ${lastLine?.trim() || "(none)"}`;
  };
};

export const startupOutput = () => {
  let tracking = true;
  let bytes = 0;
  let lastLine = "";
  const forward = async (
    stream: ReadableStream<Uint8Array>,
    destination: Writable,
  ) => {
    const decoder = new TextDecoder();
    let partial = "";
    for await (const chunk of stream) {
      if (!destination.write(chunk)) {
        await once(destination, "drain");
      }
      if (!tracking) {
        continue;
      }
      bytes += chunk.byteLength;
      const text = partial + decoder.decode(chunk, { stream: true });
      partial = text.slice(text.lastIndexOf("\n") + 1).slice(-1024);
      lastLine =
        text
          .trimEnd()
          .split(/[\r\n]/u)
          .at(-1)
          ?.slice(-1024) || lastLine;
    }
  };
  return {
    forward,
    stopTracking: () => {
      tracking = false;
    },
    sample: () => ({ output: bytes, lastLine }),
  };
};

// A cold render may spend minutes producing the first byte. Keep one
// request in flight and sample its progress independently of the transport.
// Track the largest body seen so repeated identical 503s cannot keep us alive.
export const pollHttpStartup = async ({
  label,
  stallMs,
  sample,
  now,
  sleep,
  signal,
  request,
  validate,
}: {
  label: string;
  stallMs?: number | undefined;
  sample: () => { output: number; lastLine: string };
  now: () => number;
  sleep: () => Promise<void>;
  signal: AbortSignal;
  request: (init: RequestInit & { timeout: false }) => Promise<Response>;
  validate: (
    response: Response,
    body: string,
  ) => string | undefined | Promise<string | undefined>;
}) => {
  const watch = startupWatch(now, stallMs);
  let state = "waiting for headers";
  const largestBody = new Map<number, number>();
  let received = 0;
  const transport = new AbortController();
  const requestSignal = AbortSignal.any([signal, transport.signal]);
  const progress = { pending: false, ready: false };
  const probe = async () => {
    const responseCheck = await Result.tryPromise({
      try: async () => {
        state = "waiting for headers";
        const response = await request({
          signal: requestSignal,
          timeout: false,
        });
        state = `HTTP ${String(response.status)}`;
        const decoder = new TextDecoder();
        let body = "";
        let bytes = 0;
        if (response.body) {
          for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            const previous = largestBody.get(response.status) ?? 0;
            if (bytes > previous) {
              received += bytes - previous;
              largestBody.set(response.status, bytes);
            }
            body += decoder.decode(chunk, { stream: true });
          }
        }
        return validate(response, body + decoder.decode());
      },
      catch: (error) =>
        error instanceof Error ? error.message : String(error),
    });
    progress.pending = false;
    if (responseCheck.isErr()) {
      state = responseCheck.error;
    } else if (responseCheck.value) {
      state = responseCheck.value;
    } else {
      progress.ready = true;
    }
  };
  while (true) {
    requestSignal.throwIfAborted();
    if (progress.ready) {
      return undefined;
    }
    const { output, lastLine } = sample();
    const stall = watch({
      step: label,
      state,
      output: output + received,
      lastLine,
    });
    if (stall) {
      transport.abort();
      return stall;
    }
    if (!progress.pending) {
      progress.pending = true;
      probe().catch((error: unknown) => transport.abort(error));
    }
    await sleep();
  }
};
