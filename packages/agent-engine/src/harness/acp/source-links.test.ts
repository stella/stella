import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { nextMacrotask } from "@stll/concurrency/event-loop";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import type { Fetcher } from "@stll/fetch";
import { assertProperty } from "@stll/property-testing";

import type { HarnessTurn } from "../adapter";
import { createEventQueue } from "../event-queue";
import type { HarnessEvent } from "../events";
import { ANTIGRAVITY } from "./antigravity";
import {
  SOURCE_LINK_HOLD_MS,
  SOURCE_LINK_MAX_CHARS,
  SOURCE_LINK_WAIT_MS,
  SOURCE_LINKS_AT_ONCE,
  SOURCE_LINKS_PER_TURN,
  SOURCE_LINKS_UNANSWERED_MAX,
  SourceLinksUnreadError,
  withSourceLinks,
} from "./source-links";

const REDIRECT =
  ANTIGRAVITY.sourceLinkRedirect ?? "Antigravity links through a redirect";
const link = (token: string) => `${REDIRECT}${token}`;
const real = (token: string) => `https://source.example/${token}`;
const tokenOf = (address: string) => address.slice(REDIRECT.length);

const addressOf = (input: Parameters<Fetcher>[0]) => new Request(input).url;

const redirectTo = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

const answering: Fetcher = async (input) =>
  redirectTo(real(tokenOf(addressOf(input))));

/** A host that never answers; the request ends when it is aborted. */
const silent: Fetcher = async (_input, init) => {
  const { promise, reject } = Promise.withResolvers<Response>();
  init?.signal?.addEventListener("abort", () => {
    reject(new DOMException("Aborted", "AbortError"));
  });
  return await promise;
};

const manualTimers = () => {
  const state = { now: 0 };
  const timers = new Set<{ at: number; callback: () => void }>();
  const schedule: ScheduleTimeout = (callback, delayMs) => {
    const timer = { at: state.now + delayMs, callback };
    timers.add(timer);
    return () => {
      timers.delete(timer);
    };
  };
  return {
    schedule,
    pending: () => timers.size,
    advance: async (ms: number) => {
      state.now += ms;
      for (const timer of [...timers]) {
        if (timer.at <= state.now && timers.delete(timer)) {
          timer.callback();
        }
      }
      await nextMacrotask();
    },
  };
};

const delta = (text: string, messageId = "m1"): HarnessEvent => ({
  type: "text.delta",
  messageId,
  delta: text,
});
const ended = (text: string, messageId = "m1"): HarnessEvent => ({
  type: "text.completed",
  messageId,
  text,
});
const COMPLETED: HarnessEvent = {
  type: "turn.completed",
  usage: null,
  boundary: null,
};
const SETTLED: HarnessEvent = {
  type: "input.settled",
  inputId: "input-1",
  status: "accepted",
};

/** A turn the test writes, read through the filter as it goes. */
const filtered = (
  fetch: Fetcher = answering,
  timers: ReturnType<typeof manualTimers> = manualTimers(),
) => {
  const source = createEventQueue<HarnessEvent>();
  const requests: { address: string; init: Parameters<Fetcher>[1] }[] = [];
  const reports: { error: unknown; context: string }[] = [];
  const calls: string[] = [];
  const inner: HarnessTurn = {
    events: source.items,
    respond: async () => Result.ok(),
    steer: async () => Result.ok(),
    interrupt: async () => {
      calls.push("interrupt");
    },
    release: async () => {
      calls.push("release");
      return null;
    },
    dispose: async () => {
      calls.push("dispose");
    },
    sessionLost: () => null,
  };
  const turn = withSourceLinks(inner, {
    redirect: REDIRECT,
    schedule: timers.schedule,
    onBackgroundError: (error, context) => {
      reports.push({ error, context });
    },
    fetch: async (input, init) => {
      requests.push({ address: addressOf(input), init });
      return await fetch(input, init);
    },
  });
  const events: HarnessEvent[] = [];
  const reading = (async () => {
    for await (const event of turn.events) {
      events.push(event);
    }
  })();
  return {
    turn,
    timers,
    requests,
    reports,
    calls,
    events,
    push: async (...pushed: HarnessEvent[]) => {
      for (const event of pushed) {
        source.push(event);
      }
      await nextMacrotask();
    },
    /** What the member sees of the answer so far. */
    shown: () =>
      events
        .map((event) => (event.type === "text.delta" ? event.delta : ""))
        .join(""),
    completed: () =>
      events.flatMap((event) =>
        event.type === "text.completed" ? [event.text] : [],
      ),
    end: async () => {
      source.close();
      await reading;
    },
  };
};

/** What came out of the filter once the turn wrote `events` and completed. */
const turnOf = async (
  events: readonly HarnessEvent[],
  fetch?: Fetcher,
  options: { waits?: "real" } = {},
) => {
  const run = filtered(fetch);
  await run.push(...events, COMPLETED);
  // A real request ends the link's wait itself.
  while (options.waits !== "real" && run.timers.pending() > 0) {
    await run.timers.advance(SOURCE_LINK_WAIT_MS);
  }
  await run.end();
  return run;
};

/** The answer as chunks, ended, and what came out of the filter. */
const answer = async (
  chunks: readonly string[],
  fetch?: Fetcher,
  options: { waits?: "real" } = {},
) =>
  await turnOf(
    [...chunks.map((chunk) => delta(chunk)), ended(chunks.join(""))],
    fetch,
    options,
  );

/** Each message as its deltas, joined, and as it completed. */
const messagesOf = (events: readonly HarnessEvent[]) => {
  const messages = new Map<string, { streamed: string; completed: string[] }>();
  for (const event of events) {
    if (event.type !== "text.delta" && event.type !== "text.completed") {
      continue;
    }
    const { streamed, completed } = messages.get(event.messageId) ?? {
      streamed: "",
      completed: [],
    };
    messages.set(
      event.messageId,
      event.type === "text.delta"
        ? { streamed: streamed + event.delta, completed }
        : { streamed, completed: [...completed, event.text] },
    );
  }
  return [...messages];
};

const splitAt = (text: string, cuts: readonly number[]) => {
  const places = [...new Set(cuts.map((cut) => cut % (text.length + 1)))]
    .toSorted((one, other) => one - other)
    .concat(text.length);
  let from = 0;
  return places.map((to) => {
    const chunk = text.slice(from, to);
    from = to;
    return chunk;
  });
};

const cutsArbitrary = fc.array(fc.nat({ max: 2000 }), { maxLength: 30 });
const plainArbitrary = fc.oneof(
  fc.string({ maxLength: 20 }),
  fc.string({ unit: "grapheme", maxLength: 8 }),
  fc.constantFrom(
    "\u{1F600}",
    "\u{1F469}\u200D\u2696\uFE0F",
    "h",
    "https://",
    "](",
    ")",
    "https://vertexaisearch.cloud.google.com/",
    "https://vertexaisearch.cloud.google.com/other/abc ",
    "https://vertexaisearch.cloud.google.com.example/grounding-api-redirect/a ",
    "http://vertexaisearch.cloud.google.com/grounding-api-redirect/a ",
  ),
);
const TOKENS = ["one", "two_-=", "slow", "slow2", "gone"] as const;

describe("source links in an answer", () => {
  test("whatever the chunks, the text is the same and ends as it streamed", async () => {
    const fetch: Fetcher = async (input, init) => {
      const token = tokenOf(addressOf(input));
      if (token.startsWith("slow")) {
        return await silent(input, init);
      }
      return token === "gone"
        ? new Response(null, { status: 404 })
        : redirectTo(real(token));
    };
    await assertProperty(
      "whatever the chunks, the text is the same and ends as it streamed",
      fc.property(
        fc.array(
          fc.record({
            parts: fc.array(
              fc.oneof(
                plainArbitrary,
                fc
                  .constantFrom(...TOKENS)
                  .map((token) => ` [s](${link(token)})`),
              ),
              { maxLength: 6 },
            ),
            cuts: cutsArbitrary,
            // How much of the message streams; its end carries all of it.
            streams: fc.oneof(
              fc.constant("all" as const),
              fc.constant("nothing" as const),
              fc.nat({ max: 600 }),
            ),
          }),
          { minLength: 1, maxLength: 3 },
        ),
        async (messages) => {
          const written = messages.map(({ parts, cuts, streams }, index) => {
            const id = `m${String(index)}`;
            const text = parts.join("");
            const length = { all: text.length, nothing: 0 };
            const streamed = text.slice(
              0,
              typeof streams === "number" ? streams : length[streams],
            );
            return {
              whole: [ended(text, id)],
              split: [
                ...splitAt(streamed, cuts).map((chunk) => delta(chunk, id)),
                ended(text, id),
              ],
            };
          });
          const whole = await turnOf(
            written.flatMap((message) => message.whole),
            fetch,
          );
          const split = await turnOf(
            written.flatMap((message) => message.split),
            fetch,
          );
          expect(split.completed()).toEqual(whole.completed());
          expect(split.completed()).toHaveLength(messages.length);
          for (const run of [whole, split]) {
            for (const [, { streamed, completed }] of messagesOf(run.events)) {
              expect(completed).toEqual([streamed]);
            }
            expect(run.events.at(-1)).toEqual(COMPLETED);
          }
        },
      ),
    );
  });

  test("text without such a link comes out unchanged, unasked", async () => {
    await assertProperty(
      "text without such a link comes out unchanged, unasked",
      fc.property(
        fc.array(plainArbitrary, { maxLength: 10 }),
        cutsArbitrary,
        async (parts, cuts) => {
          const text = parts.join("");
          const run = await answer(splitAt(text, cuts));
          expect(run.shown()).toBe(text);
          expect(run.completed().join("")).toBe(text);
          expect(run.requests).toEqual([]);
        },
      ),
    );
  });

  test("a recorded answer's sources, in the chunks Antigravity sent", async () => {
    // Shape and cuts as recorded; the tokens are made up.
    const run = await answer([
      " ([hrad.cz](https://vertexaisearch.cloud.google.com/grounding-api-redirect/",
      "AUZIYQGjto",
      "zV943fKChD6Ak_h_N7",
      "zaF-ZgYb=), [castleofprague",
      ".com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZI",
      "YQHnql",
      "fndMtTH==)).",
    ]);
    expect(run.shown()).toBe(
      ` ([hrad.cz](${real("AUZIYQGjtozV943fKChD6Ak_h_N7zaF-ZgYb=")}), [castleofprague.com](${real("AUZIYQHnqlfndMtTH==")})).`,
    );
    expect(run.reports).toEqual([]);
  });

  test("a link that ends the message is read", async () => {
    const run = await answer([`See ${link("a")}`]);
    expect(run.completed()).toEqual([`See ${real("a")}`]);
  });

  test("the request follows nothing and carries nothing of the member's", async () => {
    const run = await answer([`(${link("a")})`]);
    const init = run.requests[0]?.init;
    expect(run.requests.map(({ address }) => address)).toEqual([link("a")]);
    expect(init?.redirect).toBe("manual");
    expect(init?.credentials).toBe("omit");
    expect(init?.headers).toBeUndefined();
    expect(init?.body).toBeUndefined();
  });

  test.each([
    "http://vertexaisearch.cloud.google.com/grounding-api-redirect/a",
    "https://vertexaisearch.cloud.google.com:444/grounding-api-redirect/a",
    "https://me@vertexaisearch.cloud.google.com/grounding-api-redirect/a",
    "https://vertexaisearch.cloud.google.com.example/grounding-api-redirect/a",
    "https://a.vertexaisearch.cloud.google.com/grounding-api-redirect/a",
    "https://vertexaisearch.cloud.google.com/other/a",
    link(""),
    link("a/b"),
    link("a?b"),
    link("a#b"),
    link("a%20b"),
    `https://other.example/?to=${link("a")}`,
  ])("is not asked and stays: %s", async (address) => {
    const text = `[s](${address}) and more`;
    const run = await answer([text]);
    expect(run.shown()).toBe(text);
    expect(run.requests).toEqual([]);
  });

  test.each([
    [
      "parentheses and brackets",
      "https://a.example/x_(y)[z]",
      "https://a.example/x_%28y%29%5Bz%5D",
    ],
    [
      "a way out of the link",
      "https://a.example/) [b](javascript:c",
      "https://a.example/%29%20%5Bb%5D%28javascript:c",
    ],
    [
      "angle brackets, code and a table cell",
      "https://a.example/?q=<`|\\>",
      "https://a.example/?q=%3C%60%7C%5C%3E",
    ],
    ["math", "https://a.example/$$x$$", "https://a.example/%24%24x%24%24"],
    [
      "what reads as an HTML entity",
      "https://a.example/?a=1&copy;=2&#169;&#xA9;&frac12;",
      "https://a.example/?a=1&copy%3B=2&#169%3B&#xA9%3B&frac12%3B",
    ],
    [
      "other ampersands and semicolons",
      "https://a.example/a;b?c=1&d=2;e&;&#;",
      "https://a.example/a;b?c=1&d=2;e&;&#;",
    ],
  ])(
    "an address with %s stays inside the link",
    async (_name, location, shown) => {
      const run = await answer([`[s](${link("a")})`], async () =>
        redirectTo(location),
      );
      expect(run.shown()).toBe(`[s](${shown})`);
    },
  );

  test.each([
    ["http", async () => redirectTo("http://a.example/"), "refused_location"],
    [
      "another scheme",
      async () => redirectTo("data:text/html,x"),
      "refused_location",
    ],
    [
      "user info",
      async () => redirectTo("https://me:pw@a.example/"),
      "refused_location",
    ],
    [
      "a user name alone",
      async () => redirectTo("https://me@a.example/"),
      "refused_location",
    ],
    [
      "a password alone",
      async () => redirectTo("https://:pw@a.example/"),
      "refused_location",
    ],
    [
      "a relative address",
      async () => redirectTo("/other"),
      "refused_location",
    ],
    [
      "the redirect again",
      async () => redirectTo(link("b")),
      "refused_location",
    ],
    [
      "an IPv6 host",
      async () => redirectTo("https://[::1]/"),
      "refused_location",
    ],
    [
      "an endless address",
      async () => redirectTo(real("a".repeat(SOURCE_LINK_MAX_CHARS))),
      "refused_location",
    ],
    [
      "an address that is not ASCII",
      async () => redirectTo("https://a.example/caf\u00E9"),
      "refused_location",
    ],
    [
      "no address",
      async () => new Response(null, { status: 302 }),
      "no_location",
    ],
    [
      "a page",
      async () => redirectTo("https://a.example/", 200),
      "unexpected_status",
    ],
    [
      "no connection",
      async () => await Promise.reject(new TypeError("refused")),
      "unreachable",
    ],
  ] satisfies [string, Fetcher, string][])(
    "%s leaves the link and is counted without its address",
    async (_name, fetch, reason) => {
      const text = `[s](${link("a")}).`;
      const run = await answer([text], fetch);
      expect(run.shown()).toBe(text);
      expect(run.completed()).toEqual([text]);
      expect(run.reports.map(({ context }) => context)).toEqual([
        `acp.source-links ${reason}=1`,
      ]);
      const error = run.reports[0]?.error;
      expect(error instanceof SourceLinksUnreadError && error.counts).toEqual({
        [reason]: 1,
      });
    },
  );

  test("a link too long to read is not asked and stays, in one chunk or many", async () => {
    const text = `[s](${link("a".repeat(SOURCE_LINK_MAX_CHARS))}) and more`;
    for (const chunks of [[text], splitAt(text, [100, 1500, 2100])]) {
      const run = await answer(chunks);
      expect(run.shown()).toBe(text);
      expect(run.requests).toEqual([]);
    }
  });

  test("over a real connection only the redirect is read", async () => {
    const asked: string[] = [];
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        asked.push(new URL(request.url).pathname);
        return new Response("A page nobody reads.", {
          status: 302,
          headers: { location: real("a") },
        });
      },
    });
    const run = await answer(
      [`[s](${link("a")})`],
      async (input, init) =>
        await fetch(
          `http://127.0.0.1:${String(server.port)}/${tokenOf(addressOf(input))}`,
          init,
        ),
      { waits: "real" },
    );
    expect(run.shown()).toBe(`[s](${real("a")})`);
    expect(asked).toEqual(["/a"]);
  });

  test("an address sent as raw UTF-8 bytes is refused, not misread", async () => {
    using server = Bun.listen({
      port: 0,
      hostname: "127.0.0.1",
      socket: {
        data: (socket) => {
          socket.end(
            "HTTP/1.1 302 Found\r\nLocation: https://a.example/caf\u00E9\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
          );
        },
      },
    });
    const run = await answer(
      [`[s](${link("a")})`],
      async (_input, init) =>
        await fetch(`http://127.0.0.1:${String(server.port)}/`, init),
      { waits: "real" },
    );
    expect(run.shown()).toBe(`[s](${link("a")})`);
    expect(run.reports.map(({ context }) => context)).toEqual([
      "acp.source-links refused_location=1",
    ]);
  });

  test("the same link twice is one request", async () => {
    const run = await answer([`${link("a")} `, `${link("a")} `]);
    expect(run.shown()).toBe(`${real("a")} ${real("a")} `);
    expect(run.requests).toHaveLength(1);
  });

  test("a turn asks about so many links and no more", async () => {
    const tokens = Array.from(
      { length: SOURCE_LINKS_PER_TURN + 1 },
      (_, index) => `t${String(index)}`,
    );
    const run = await answer(tokens.map((token) => `${link(token)} `));
    expect(run.shown()).toBe(
      tokens
        .map((token, index) =>
          index < SOURCE_LINKS_PER_TURN ? `${real(token)} ` : `${link(token)} `,
        )
        .join(""),
    );
    expect(run.requests).toHaveLength(SOURCE_LINKS_PER_TURN);
    expect(run.reports.map(({ context }) => context)).toEqual([
      "acp.source-links too_many_links=1",
    ]);
  });

  test("so many requests run at once, and the text keeps its order", async () => {
    const open: PromiseWithResolvers<Response>[] = [];
    const run = filtered(async () => {
      const request = Promise.withResolvers<Response>();
      open.push(request);
      return await request.promise;
    });
    const tokens = ["a", "b", "c", "d", "e"];
    await run.push(...tokens.map((token) => delta(`${link(token)} `)), SETTLED);
    expect(open).toHaveLength(SOURCE_LINKS_AT_ONCE);
    open[1]?.resolve(redirectTo(real("b")));
    await nextMacrotask();
    // The free slot is taken; nothing passes the link before it.
    expect(open).toHaveLength(SOURCE_LINKS_AT_ONCE + 1);
    expect(run.events).toEqual([]);
    for (const [index, request] of open.entries()) {
      request.resolve(
        redirectTo(real(index === 4 ? "e" : (tokens[index] ?? ""))),
      );
    }
    await run.push(COMPLETED);
    expect(run.shown()).toBe(tokens.map((token) => `${real(token)} `).join(""));
    expect(run.events.slice(-2)).toEqual([SETTLED, COMPLETED]);
    await run.end();
  });

  test("a host that does not answer holds the text for the wait and no longer", async () => {
    const run = filtered(silent);
    await run.push(delta(`a ${link("a")} b`));
    await run.timers.advance(SOURCE_LINK_WAIT_MS - 1);
    expect(run.shown()).toBe("a ");
    await run.timers.advance(1);
    expect(run.shown()).toBe(`a ${link("a")} b`);
    expect(run.requests[0]?.init?.signal?.aborted).toBe(true);
    await run.end();
    expect(run.reports.map(({ context }) => context)).toEqual([
      "acp.source-links timed_out=1",
    ]);
  });

  describe("a host that leaves two links in a row unanswered", () => {
    test("is asked no more, and waiting links go out at once", async () => {
      const run = filtered(silent);
      await run.push(delta(`${link("a")} `));
      await run.timers.advance(SOURCE_LINK_WAIT_MS / 2);
      await run.push(delta(`${link("b")} `));
      await run.timers.advance(SOURCE_LINK_WAIT_MS / 2);
      await run.push(delta(`${link("c")} `));
      expect(run.shown()).toBe(`${link("a")} `);
      // The second wait ends; the third link had half of its own left.
      await run.timers.advance(SOURCE_LINK_WAIT_MS / 2);
      const waited = `${link("a")} ${link("b")} ${link("c")} `;
      expect(run.shown()).toBe(waited);
      await run.push(delta(`${link("d")} `));
      expect(run.shown()).toBe(`${waited}${link("d")} `);
      expect(run.requests).toHaveLength(3);
      expect(run.timers.pending()).toBe(0);
      await run.push(COMPLETED);
      await run.end();
      expect(run.reports.map(({ context }) => context)).toEqual([
        "acp.source-links timed_out=2 host_silent=2",
      ]);
    });

    test("counts a refused connection the same", async () => {
      const run = filtered(
        async () => await Promise.reject(new TypeError("refused")),
      );
      for (const token of ["a", "b", "c"]) {
        await run.push(delta(`${link(token)} `));
      }
      await run.end();
      expect(run.requests).toHaveLength(SOURCE_LINKS_UNANSWERED_MAX);
      expect(run.reports.map(({ context }) => context)).toEqual([
        "acp.source-links unreachable=2 host_silent=1",
      ]);
    });

    test.each([
      { answered: "an address", response: () => redirectTo(real("b")) },
      {
        answered: "a page",
        response: () => new Response(null, { status: 404 }),
      },
    ])("$answered in between starts the count again", async ({ response }) => {
      const run = filtered(async (input) =>
        tokenOf(addressOf(input)).startsWith("no")
          ? await Promise.reject(new TypeError("refused"))
          : response(),
      );
      const tokens = ["no1", "b", "no2", "c"];
      for (const token of tokens) {
        await run.push(delta(`${link(token)} `));
      }
      await run.end();
      expect(run.requests).toHaveLength(tokens.length);
    });
  });

  describe("links that wait for a free slot", () => {
    const manyLinks = (count: number) =>
      Array.from({ length: count }, (_, index) => `t${String(index)}`);

    /** A host that answers each link after `ms`, unless it is let go before. */
    const slow =
      (
        timers: ReturnType<typeof manualTimers>,
        ms: number,
        respond: (token: string) => Response | null,
      ): Fetcher =>
      async (input, init) => {
        const { promise, resolve } = Promise.withResolvers<undefined>();
        timers.schedule(() => resolve(undefined), ms);
        const response = await Promise.race([
          silent(input, init),
          promise.then(() => respond(tokenOf(addressOf(input)))),
        ]);
        return response ?? (await Promise.reject(new TypeError("refused")));
      };

    test("say nothing about a host that answers, and a later link is still asked", async () => {
      const timers = manualTimers();
      const run = filtered(
        slow(timers, 510, (token) => redirectTo(real(token))),
        timers,
      );
      const tokens = manyLinks(20);
      await run.push(delta(tokens.map((token) => `${link(token)} `).join("")));
      for (const ms of [510, 510, 510, SOURCE_LINK_WAIT_MS - 3 * 510]) {
        await timers.advance(ms);
      }
      // Three rounds were answered; the rest ran out of time, all at once.
      const waited = tokens
        .map((token, index) => `${index < 12 ? real(token) : link(token)} `)
        .join("");
      expect(run.shown()).toBe(waited);
      await run.push(delta(`${link("late")} `));
      await timers.advance(510);
      expect(run.shown()).toBe(`${waited}${real("late")} `);
      await run.end();
      expect(run.reports.map(({ context }) => context)).toEqual([
        "acp.source-links timed_out=4 no_free_slot=4",
      ]);
    });

    test("leave the count where it was", async () => {
      const timers = manualTimers();
      const first = slow(timers, 510, (token) =>
        token === "t3" ? null : redirectTo(real(token)),
      );
      const run = filtered(async (input, init) => {
        const token = tokenOf(addressOf(input));
        if (token.startsWith("late")) {
          return await Promise.reject(new TypeError("refused"));
        }
        return await (Number(token.slice(1)) < 4 ? first : silent)(input, init);
      }, timers);
      const tokens = manyLinks(12);
      await run.push(delta(tokens.map((token) => `${link(token)} `).join("")));
      // The last of the first round is refused: one link unanswered.
      await timers.advance(510);
      await timers.advance(SOURCE_LINK_WAIT_MS - 510);
      // The second in a row.
      await run.push(delta(`${link("late1")} `));
      await run.push(delta(`${link("late2")} `));
      await run.end();
      expect(
        run.requests
          .map(({ address }) => tokenOf(address))
          .filter((token) => token.startsWith("late")),
      ).toEqual(["late1"]);
      expect(run.reports.map(({ context }) => context)).toEqual([
        "acp.source-links unreachable=2 timed_out=4 no_free_slot=4 host_silent=1",
      ]);
    });
  });

  test("a stop after a silent host still holds nothing and counts nothing", async () => {
    const run = filtered(
      async () => await Promise.reject(new TypeError("refused")),
    );
    await run.push(delta(`${link("a")} `));
    await run.push(delta(`${link("b")} `));
    await run.turn.interrupt();
    await run.push(delta(`${link("c")} with`));
    expect(run.shown()).toBe(`${link("a")} ${link("b")} ${link("c")} with`);
    expect(run.timers.pending()).toBe(0);
    await run.end();
    expect(run.reports.map(({ context }) => context)).toEqual([
      "acp.source-links unreachable=2",
    ]);
  });

  test("a stream that just ends lets go of what is held", async () => {
    const run = filtered();
    await run.push(delta(`with ${REDIRECT}abc`));
    expect(run.shown()).toBe("with ");
    await run.end();
    expect(run.shown()).toBe(`with ${REDIRECT}abc`);
    expect(run.timers.pending()).toBe(0);
  });

  test("the possible start of a link waits only so long", async () => {
    const run = filtered();
    await run.push(delta("with"));
    expect(run.shown()).toBe("wit");
    await run.timers.advance(SOURCE_LINK_HOLD_MS);
    expect(run.shown()).toBe("with");
    await run.push(delta(` ${REDIRECT.slice(0, 30)}`));
    expect(run.shown()).toBe("with ");
    await run.timers.advance(SOURCE_LINK_HOLD_MS);
    expect(run.shown()).toBe(`with ${REDIRECT.slice(0, 30)}`);
    await run.end();
  });

  test("another event in the middle of a link lets it out first", async () => {
    const run = filtered();
    await run.push(delta(link("a")), SETTLED);
    expect(run.events).toEqual([delta(link("a")), SETTLED]);
    expect(run.requests).toEqual([]);
    await run.end();
  });

  test.each(["interrupt", "release", "dispose"] as const)(
    "%s lets every link out as it is, waiting or half written",
    async (stop) => {
      const run = filtered(silent);
      await run.push(delta(`${link("a")} then ${link("b")}`));
      expect(run.shown()).toBe("");
      await run.turn[stop]();
      await nextMacrotask();
      expect(run.calls).toEqual([stop]);
      expect(run.shown()).toBe(`${link("a")} then ${link("b")}`);
      await run.push(delta(`c, ${link("d")} h`));
      expect(run.shown()).toBe(
        `${link("a")} then ${link("b")}c, ${link("d")} h`,
      );
      expect(run.requests).toHaveLength(1);
      expect(run.requests[0]?.init?.signal?.aborted).toBe(true);
      expect(run.timers.pending()).toBe(0);
      await run.end();
      // A stop is no failure.
      expect(run.reports).toEqual([]);
    },
  );

  test.each([
    { type: "turn.interrupted" },
    {
      type: "turn.failed",
      failure: { type: "protocol_violation", message: "Gone." },
    },
  ] satisfies HarnessEvent[])(
    "$type lets every link out, without an ended message too",
    async (last) => {
      const run = filtered(silent);
      await run.push(delta(`${link("a")} then ${link("b")}`), last);
      expect(run.shown()).toBe(`${link("a")} then ${link("b")}`);
      expect(run.events.at(-1)).toEqual(last);
      expect(run.timers.pending()).toBe(0);
      await run.end();
    },
  );
});
