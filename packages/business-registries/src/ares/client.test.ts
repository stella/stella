import { afterEach, describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import syntheticRzp from "./__fixtures__/rzp-99000016.synthetic.json";
import {
  lookupByIco,
  RZP_REQUEST_RESERVATION,
  searchByName,
} from "./client.js";
import { AresRequestError, AresValidationError } from "./errors.js";

type SearchRequestCapture = {
  pocet: unknown;
  signal: AbortSignal | null | undefined;
};

const captureSearchRequest = (): {
  captured: SearchRequestCapture;
  restore: () => void;
} => {
  const captured: SearchRequestCapture = {
    pocet: undefined,
    signal: undefined,
  };
  const originalFetch = globalThis.fetch;
  const stub = async (
    _input: URL | RequestInfo,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const payload =
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- request body built by client.ts's own JSON.stringify(payload); shape asserted by the expectations below
      JSON.parse(rawBody) as Record<string, unknown>;
    captured.pocet = payload["pocet"];
    captured.signal = init?.signal;
    return new Response(
      JSON.stringify({ pocetCelkem: 0, ekonomickeSubjekty: [] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  globalThis.fetch = Object.assign(stub, {
    preconnect: originalFetch.preconnect,
  });
  return {
    captured,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
};

describe("lookupByIco validation", () => {
  test("throws AresValidationError for invalid IČO", async () => {
    expect(
      await rejectionOf(lookupByIco("12345678", { observer: "unobserved" })),
    ).toBeInstanceOf(AresValidationError);
  });

  test("rejects short IČO without leading zeros", async () => {
    expect(
      await rejectionOf(lookupByIco("27383", { observer: "unobserved" })),
    ).toBeInstanceOf(AresValidationError);
  });
});

describe("lookupByIco optional VR enrichment", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("returns the RES company with an unavailable status when VR is temporarily down", async () => {
    const stub = async (input: URL | RequestInfo): Promise<Response> => {
      let url: string;
      if (typeof input === "string") {
        url = input;
      } else if (input instanceof URL) {
        url = input.href;
      } else {
        url = input.url;
      }
      if (url.includes("ekonomicke-subjekty-vr")) {
        throw new TypeError("temporary VR outage");
      }
      return new Response(
        JSON.stringify({
          icoId: "99000008",
          zaznamy: [
            {
              ico: "99000008",
              obchodniJmeno: "Hřebenář a.s.",
              primarniZaznam: true,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    globalThis.fetch = Object.assign(stub, {
      preconnect: originalFetch.preconnect,
    });

    let observedError: AresRequestError | undefined;
    const result = await lookupByIco("99000008", {
      observer: "unobserved",
      onVrError: (error) => {
        if (error instanceof AresRequestError) {
          observedError = error;
        }
      },
    });

    expect(result).toMatchObject({
      ico: "99000008",
      name: "Hřebenář a.s.",
      vrEnrichmentStatus: "unavailable",
    });
    expect(observedError).toBeInstanceOf(AresRequestError);
  });

  test("still fails when the required RES lookup is unavailable", async () => {
    const stub = async (): Promise<Response> => {
      throw new TypeError("temporary RES outage");
    };
    globalThis.fetch = Object.assign(stub, {
      preconnect: originalFetch.preconnect,
    });

    expect(
      await rejectionOf(lookupByIco("99000008", { observer: "unobserved" })),
    ).toBeInstanceOf(AresRequestError);
  });

  test("fails the required RES lookup without waiting for stalled optional VR", async () => {
    let optionalVrSignal: AbortSignal | null | undefined;
    const stub = async (
      input: URL | RequestInfo,
      init?: RequestInit,
    ): Promise<Response> => {
      let url: string;
      if (typeof input === "string") {
        url = input;
      } else if (input instanceof URL) {
        url = input.href;
      } else {
        url = input.url;
      }
      if (url.includes("ekonomicke-subjekty-vr")) {
        optionalVrSignal = init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          optionalVrSignal?.addEventListener(
            "abort",
            () =>
              reject(
                new Error("Optional VR request aborted", {
                  cause: optionalVrSignal?.reason,
                }),
              ),
            { once: true },
          );
        });
      }
      throw new TypeError("temporary RES outage");
    };
    globalThis.fetch = Object.assign(stub, {
      preconnect: originalFetch.preconnect,
    });

    const outcome = await lookupByIco("99000008", {
      observer: "unobserved",
    }).then(
      () => "resolved" as const,
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(AresRequestError);
    expect(optionalVrSignal?.aborted).toBe(true);
  });

  test("cancels a stalled optional VR body after its headers arrive", async () => {
    let optionalVrBodyAborted = false;
    const stub = async (
      input: URL | RequestInfo,
      init?: RequestInit,
    ): Promise<Response> => {
      let url: string;
      if (typeof input === "string") {
        url = input;
      } else if (input instanceof URL) {
        url = input.href;
      } else {
        url = input.url;
      }
      if (url.includes("ekonomicke-subjekty-vr")) {
        const signal = init?.signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              signal?.addEventListener(
                "abort",
                () => {
                  optionalVrBodyAborted = true;
                  controller.error(signal.reason);
                },
                { once: true },
              );
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new TypeError("temporary RES outage");
    };
    globalThis.fetch = Object.assign(stub, {
      preconnect: originalFetch.preconnect,
    });

    const outcome = await lookupByIco("99000008", {
      observer: "unobserved",
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(AresRequestError);
    expect(optionalVrBodyAborted).toBe(true);
  });

  test("preserves caller cancellation while a VR body is stalled", async () => {
    const controller = new AbortController();
    const reason = new DOMException("cancelled", "AbortError");
    let vrHeadersArrived: (() => void) | undefined;
    const headersArrived = new Promise<void>((resolve) => {
      vrHeadersArrived = resolve;
    });
    const stub = async (
      input: URL | RequestInfo,
      init?: RequestInit,
    ): Promise<Response> => {
      let url: string;
      if (typeof input === "string") {
        url = input;
      } else if (input instanceof URL) {
        url = input.href;
      } else {
        url = input.url;
      }
      if (url.includes("ekonomicke-subjekty-vr")) {
        const signal = init?.signal;
        const response = new Response(
          new ReadableStream({
            start(streamController) {
              signal?.addEventListener(
                "abort",
                () => streamController.error(signal.reason),
                { once: true },
              );
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
        vrHeadersArrived?.();
        return response;
      }
      return new Response(
        JSON.stringify({
          icoId: "99000008",
          zaznamy: [
            {
              ico: "99000008",
              obchodniJmeno: "Hřebenář a.s.",
              primarniZaznam: true,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    globalThis.fetch = Object.assign(stub, {
      preconnect: originalFetch.preconnect,
    });
    const onVrError = () => {
      throw new Error("Caller cancellation must not be reported as VR outage");
    };

    const lookup = lookupByIco("99000008", {
      observer: "unobserved",
      onVrError,
      signal: controller.signal,
    });
    await headersArrived;
    controller.abort(reason);
    const outcome = await lookup.then(
      () => null,
      (error: unknown) => error,
    );

    expect(outcome).toBe(reason);
  });

  test("preserves caller cancellation while the required RES body is stalled", async () => {
    const controller = new AbortController();
    const reason = new DOMException("cancelled", "AbortError");
    let resHeadersArrived: (() => void) | undefined;
    const headersArrived = new Promise<void>((resolve) => {
      resHeadersArrived = resolve;
    });
    const stub = async (
      _input: URL | RequestInfo,
      init?: RequestInit,
    ): Promise<Response> => {
      const signal = init?.signal;
      const response = new Response(
        new ReadableStream({
          start(streamController) {
            signal?.addEventListener(
              "abort",
              () => streamController.error(signal.reason),
              { once: true },
            );
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
      resHeadersArrived?.();
      return response;
    };
    globalThis.fetch = Object.assign(stub, {
      preconnect: originalFetch.preconnect,
    });

    const lookup = lookupByIco("99000008", {
      observer: "unobserved",
      includeVr: false,
      signal: controller.signal,
    });
    await headersArrived;
    controller.abort(reason);
    const outcome = await lookup.then(
      () => null,
      (error: unknown) => error,
    );

    expect(outcome).toBe(reason);
  });
});

describe("searchByName validation", () => {
  test("throws AresValidationError for empty name", async () => {
    expect(
      await rejectionOf(searchByName("", { observer: "unobserved" })),
    ).toBeInstanceOf(AresValidationError);
    expect(
      await rejectionOf(searchByName("   ", { observer: "unobserved" })),
    ).toBeInstanceOf(AresValidationError);
  });
});

describe("searchByName limit clamping", () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  test("defaults pocet to 50 when no limit is given", async () => {
    const ctx = captureSearchRequest();
    restore = ctx.restore;

    await searchByName("Hřebenář", { observer: "unobserved" });
    expect(ctx.captured.pocet).toBe(50);
  });

  test("forwards an in-range limit unchanged", async () => {
    const ctx = captureSearchRequest();
    restore = ctx.restore;

    await searchByName("Hřebenář", { observer: "unobserved", limit: 3 });
    expect(ctx.captured.pocet).toBe(3);
  });

  test("clamps a limit above the ceiling to 100", async () => {
    const ctx = captureSearchRequest();
    restore = ctx.restore;

    await searchByName("Hřebenář", { observer: "unobserved", limit: 5000 });
    expect(ctx.captured.pocet).toBe(100);
  });

  test("clamps a non-positive limit up to 1", async () => {
    const ctx = captureSearchRequest();
    restore = ctx.restore;

    await searchByName("Hřebenář", { observer: "unobserved", limit: 0 });
    expect(ctx.captured.pocet).toBe(1);
  });

  test("forwards caller cancellation", async () => {
    const ctx = captureSearchRequest();
    restore = ctx.restore;
    const controller = new AbortController();

    const search = searchByName("Hřebenář", {
      observer: "unobserved",
      signal: controller.signal,
    });
    expect(ctx.captured.signal?.aborted).toBe(false);
    controller.abort();
    expect(ctx.captured.signal?.aborted).toBe(true);
    await search;
  });
});

describe("lookupByIco optional RŽP enrichment", () => {
  const originalFetch = globalThis.fetch;
  const ico = syntheticRzp.icoId;
  const res = {
    icoId: ico,
    zaznamy: [
      { ico, obchodniJmeno: "Lomnická servisní, a. s.", primarniZaznam: true },
    ],
  };

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test.each([
    {
      label: "registered",
      upstream: syntheticRzp,
      httpStatus: 200,
      status: "complete",
      reported: [],
    },
    {
      label: "missing",
      upstream: { kod: "NENALEZENO", subKod: "VYSTUP_SUBJEKT_NENALEZEN" },
      httpStatus: 404,
      status: "not_found",
      reported: [],
    },
    {
      label: "upstream outage",
      upstream: { popis: "Contains upstream text" },
      httpStatus: 503,
      status: "unavailable",
      reported: [503],
    },
    {
      label: "unexpected shape",
      upstream: {
        icoId: ico,
        zaznamy: [{ primarniZaznam: true, zivnosti: "unexpected" }],
      },
      httpStatus: 200,
      status: "unavailable",
      reported: [200],
    },
    {
      label: "mismatched entity",
      upstream: { ...syntheticRzp, icoId: "99000024" },
      httpStatus: 200,
      status: "unavailable",
      reported: [null],
    },
  ])(
    "returns RES with the RŽP outcome for $label",
    async ({ upstream, httpStatus, status, reported }) => {
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          const path = new URL(input instanceof Request ? input.url : input)
            .pathname;
          if (path.endsWith(`/ekonomicke-subjekty-rzp/${ico}`)) {
            return Response.json(upstream, { status: httpStatus });
          }
          if (path.endsWith(`/ekonomicke-subjekty-res/${ico}`)) {
            return Response.json(res);
          }
          throw new TypeError("Unexpected registry request");
        },
        { preconnect: originalFetch.preconnect },
      );

      const errors: (number | null)[] = [];
      const result = await lookupByIco(ico, {
        observer: "unobserved",
        includeVr: false,
        rzp: {
          reserveRequest: async () => RZP_REQUEST_RESERVATION.RESERVED,
          onError: (statusCode) => {
            errors.push(statusCode);
          },
        },
      });

      expect(result).toMatchObject({
        ico,
        name: "Lomnická servisní, a. s.",
        vrEnrichmentStatus: "not_requested",
        rzp: { status },
      });
      expect(errors).toEqual([...reported]);
      if (result?.rzp.status === "complete") {
        expect(result.rzp.licences.map(({ subject }) => subject)).toEqual([
          "Výroba, obchod a služby neuvedené v přílohách 1 až 3 živnostenského zákona",
          "Obráběčství",
          "Masérské služby",
        ]);
      }
    },
  );

  test.each([
    RZP_REQUEST_RESERVATION.LIMIT_REACHED,
    RZP_REQUEST_RESERVATION.BUDGET_UNAVAILABLE,
  ])(
    "preserves VR and RES when the budget declines RŽP (%s)",
    async (reservation) => {
      const paths: string[] = [];
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          const path = new URL(input instanceof Request ? input.url : input)
            .pathname;
          paths.push(path);
          if (path.endsWith(`/ekonomicke-subjekty-vr/${ico}`)) {
            return Response.json({
              icoId: ico,
              zaznamy: [
                {
                  primarniZaznam: true,
                  spisovaZnacka: [{ soud: "MSPH", oddil: "B", vlozka: "1581" }],
                },
              ],
            });
          }
          return Response.json(res);
        },
        { preconnect: originalFetch.preconnect },
      );

      expect(
        await lookupByIco(ico, {
          observer: "unobserved",
          rzp: {
            reserveRequest: async () => reservation,
          },
        }),
      ).toMatchObject({
        ico,
        vrEnrichmentStatus: "complete",
        courtFile: { section: "B", insert: "1581" },
        rzp: { status: "unavailable" },
      });
      expect(paths.map((path) => path.split("/").at(-2))).toEqual([
        "ekonomicke-subjekty-res",
        "ekonomicke-subjekty-vr",
      ]);
    },
  );
});
