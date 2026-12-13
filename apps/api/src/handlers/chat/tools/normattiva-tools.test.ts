import { convertSchemaToJsonSchema } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { NormattivaUnavailableError } from "@stll/normattiva";
import type {
  NormattivaHttpResponse,
  NormattivaRequest,
  NormattivaTransport,
} from "@stll/normattiva";
import { rejectionOf } from "@stll/property-testing/rejection";

import { createNormattivaTools } from "./normattiva-tools";

// Answers shaped like the OpenData API's own to these URNs (the recordings
// are in packages/normattiva/src/__fixtures__).
const CODICE_CIVILE_ART_1751 = {
  status: 200,
  body: {
    data: {
      atto: {
        titolo: "REGIO DECRETO 16 marzo 1942, n. 262",
        articoloHtml:
          "<div>Art. 1751. (Indennità in caso di cessazione del rapporto).</div>",
        articoloDataInizioVigenza: "19990403",
      },
      lista: null,
    },
  },
};
const NOT_FOUND = {
  status: 404,
  body: { message: "atto non trovato", code: "404" },
};
const REFUSED_URN = {
  status: 400,
  body: { message: "urn assente o non valido", code: "1003" },
};

type Answer = { status: number; body: unknown };

const json = ({ status, body }: Answer): NormattivaHttpResponse => ({
  status,
  body: { type: "json", value: body },
});

const sentUrn = (request: NormattivaRequest): string => {
  const body: unknown =
    request.method === "POST" ? JSON.parse(request.jsonBody) : null;
  return typeof body === "object" &&
    body !== null &&
    "urn" in body &&
    typeof body.urn === "string"
    ? body.urn
    : panic("Expected an act request");
};

/** Answers act requests by URN, and records every URN it was asked for. */
const normattivaActs = (answers: Readonly<Record<string, Answer>>) => {
  const requestedUrns: string[] = [];
  const transport: NormattivaTransport = async (request) => {
    const urn = sentUrn(request);
    requestedUrns.push(urn);
    return Result.ok(json(answers[urn] ?? NOT_FOUND));
  };
  return { requestedUrns, tools: createNormattivaTools({ transport }) };
};

const CONTEXT = { emitCustomEvent: () => undefined };

type NormattivaTools = ReturnType<typeof createNormattivaTools>;
type GetActInput = Parameters<
  NonNullable<NormattivaTools["normattiva_get_act"]["execute"]>
>[0];

const getAct = async (
  tools: NormattivaTools,
  target: GetActInput["target"],
): Promise<unknown> => {
  const execute =
    tools.normattiva_get_act.execute ?? panic("Expected an executable tool");
  return await execute({ target }, CONTEXT);
};

/** The `ChatToolError` a call fails with, and the envelope in its message. */
const failureOf = async (call: Promise<unknown>) => {
  const error = await rejectionOf(call);
  const message: unknown =
    typeof error === "object" && error !== null && "message" in error
      ? error.message
      : null;
  const details: unknown =
    typeof message === "string" ? JSON.parse(message) : null;
  return { error, details };
};

const CODICE_CIVILE_URN =
  "urn:nir:stato:regio.decreto:1942-03-16;262:2~art1751";

describe("normattiva_get_act", () => {
  test("reaches an article of a code through the annex that holds it", async () => {
    const { requestedUrns, tools } = normattivaActs({
      [CODICE_CIVILE_URN]: CODICE_CIVILE_ART_1751,
    });
    const output = await getAct(tools, {
      type: "code",
      code: "codice-civile",
      article: "art. 1751",
    });
    expect(output).toMatchObject({
      status: "found",
      urn: CODICE_CIVILE_URN,
      act: { titolo: "REGIO DECRETO 16 marzo 1942, n. 262" },
    });
    expect(requestedUrns).toEqual([CODICE_CIVILE_URN]);
  });

  test("names the codes an enacting decree holds when a URN addresses the decree", async () => {
    const { tools } = normattivaActs({});
    const { error, details } = await failureOf(
      getAct(tools, {
        type: "urn",
        urn: "urn:nir:stato:regio.decreto:1942-03-16;262~art1751",
      }),
    );
    expect(error).toMatchObject({ _tag: "ChatToolError", kind: "not-found" });
    expect(details).toMatchObject({
      error: {
        suggestedTargets: [
          { type: "code", code: "disposizioni-preliminari", article: "1751" },
          { type: "code", code: "codice-civile", article: "1751" },
        ],
      },
    });
  });

  test("reports an article a code does not have as not found", async () => {
    const { tools } = normattivaActs({});
    const { error, details } = await failureOf(
      getAct(tools, { type: "code", code: "codice-civile", article: "9999" }),
    );
    expect(error).toMatchObject({ kind: "not-found" });
    expect(details).toMatchObject({
      error: {
        suggestedTargets: [],
        hint: expect.stringContaining("Codice civile has no article 9999"),
      },
    });
  });

  test("names the input to fix, without a request, when a part is malformed", async () => {
    const { requestedUrns, tools } = normattivaActs({});
    const { error, details } = await failureOf(
      getAct(tools, {
        type: "act",
        actType: "DECRETO LEGISLATIVO",
        date: "09/10/2002",
        number: "231",
      }),
    );
    expect(error).toMatchObject({ kind: "invalid-input" });
    expect(details).toMatchObject({ error: { path: "target.date" } });
    expect(requestedUrns).toEqual([]);
  });

  test("reports a URN the API refuses as input to correct", async () => {
    const urn = "urn:nir:stato:legge:1999-01-01;99999~art1";
    const { tools } = normattivaActs({ [urn]: REFUSED_URN });
    const { error, details } = await failureOf(
      getAct(tools, { type: "urn", urn }),
    );
    expect(error).toMatchObject({ kind: "invalid-input" });
    expect(details).toMatchObject({
      error: { urn, message: expect.stringContaining("urn assente") },
    });
  });

  test("reports an outage as a failure to retry, never as a missing act", async () => {
    const tools = createNormattivaTools({
      transport: async () =>
        Result.err(new NormattivaUnavailableError({ message: "timed out" })),
    });
    const { error } = await failureOf(
      getAct(tools, { type: "code", code: "codice-civile", article: "1751" }),
    );
    expect(error).toMatchObject({ _tag: "ChatToolError", kind: "transient" });
  });
});

describe("normattiva_search_legislation", () => {
  test("refuses an impossible date as input to correct", async () => {
    const tools = createNormattivaTools({
      transport: async () => panic("Expected no request"),
    });
    const execute =
      tools.normattiva_search_legislation.execute ??
      panic("Expected an executable tool");
    const { error, details } = await failureOf(
      Promise.resolve(execute({ enactedFrom: "2005-13-45" }, CONTEXT)),
    );
    expect(error).toMatchObject({ kind: "invalid-input" });
    expect(details).toMatchObject({
      error: { message: expect.stringContaining("enactedFrom") },
    });
  });
});

test("every Normattiva tool declares an input the model provider accepts", () => {
  const tools = createNormattivaTools({
    transport: async () => panic("Expected no request"),
  });
  for (const { inputSchema } of Object.values(tools)) {
    expect(convertSchemaToJsonSchema(inputSchema)).toMatchObject({
      type: "object",
    });
  }
});
