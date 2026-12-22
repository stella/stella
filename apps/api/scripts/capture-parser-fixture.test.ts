import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type PublisherRequestGateConfig,
  registerPublisherRequestGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";
import { sha256Hex as nodeSha256Hex } from "@stll/sha256/node";

import { hashAdapterFixtureBytes } from "../src/tests/case-law/update-adapter-fixtures";
import {
  CAPTURED_FIXTURE_ROOTS,
  provenancePathOf,
} from "../src/tests/fixture-provenance";
import { captureParserFixture } from "./capture-parser-fixture";
import { fetchAtPublisherPace } from "./fetch-at-publisher-pace";
import { hashRecordedFixtureBytes } from "./record-eu-ecj-fixtures";

for (const content of [
  "",
  "ordinary",
  "Článek\u0000📄",
  "Příliš žluťoučký kůň",
  "e\u0301",
]) {
  for (const compression of ["plain", "gzip"] as const) {
    test(`captured sidecar pins exact stored bytes against Node SHA: ${compression} ${JSON.stringify(content)}`, async () => {
      const apiRoot = mkdtempSync(
        path.join(tmpdir(), "parser-capture-parity-"),
      );
      const served = new TextEncoder().encode(content);
      const name = compression === "gzip" ? "capture.html.gz" : "capture.html";
      const dir = CAPTURED_FIXTURE_ROOTS.at(0);
      expect(dir).toBeDefined();
      if (dir === undefined) {
        throw new TypeError("At least one captured root must exist");
      }
      const relative = path.join(dir, name);
      mkdirSync(path.dirname(path.join(apiRoot, relative)), {
        recursive: true,
      });
      try {
        await captureParserFixture({
          apiRoot,
          argv: [
            "https://fixture.example/decision",
            "--name",
            name,
            "--dir",
            dir,
            ...(compression === "gzip" ? ["--gzip"] : []),
          ],
          fetchPage: async () => new Response(served, { status: 200 }),
        });
        const stored = await Bun.file(path.join(apiRoot, relative)).bytes();
        expect(hashRecordedFixtureBytes(stored)).toBe(nodeSha256Hex(stored));
        expect(hashAdapterFixtureBytes(stored)).toBe(nodeSha256Hex(stored));
        expect(
          compression === "gzip" ? Bun.gunzipSync(stored) : stored,
        ).toEqual(served);
        const sidecar: unknown = await Bun.file(
          path.join(apiRoot, provenancePathOf(relative)),
        ).json();
        expect(sidecar).toMatchObject({
          capture: "recorded",
          sha256: nodeSha256Hex(stored),
          sourceUrl: "https://fixture.example/decision",
        });
      } finally {
        rmSync(apiRoot, { recursive: true, force: true });
      }
    });
  }
}

const REPOSITORY = "https://publications.europa.eu/resource/x";
const PORTAL = "https://eur-lex.europa.eu/legal-content/x";
const OTHER = "https://fixture.example/decision";

/** The addresses a page is served over, and the slots and requests in order. */
type RedirectChain = { chain: string[]; sent: string[] };

test.each<RedirectChain>([
  { chain: [REPOSITORY], sent: ["cellar-eu", REPOSITORY] },
  { chain: [OTHER], sent: [OTHER] },
  {
    chain: [REPOSITORY, PORTAL, OTHER],
    sent: ["cellar-eu", REPOSITORY, "cellar-eu", PORTAL, OTHER],
  },
  { chain: [OTHER, PORTAL], sent: [OTHER, "cellar-eu", PORTAL] },
])("a capture served over $chain sends $sent", async ({ chain, sent }) => {
  const apiRoot = mkdtempSync(path.join(tmpdir(), "parser-capture-gate-"));
  const events: string[] = [];
  registerPublisherRequestGate({
    createPublisherRequestSlot: ({ key }: PublisherRequestGateConfig) =>
      Object.assign(async () => {
        events.push(key);
        await Promise.resolve();
      }, UNPACED_PUBLISHER_GATE.createPublisherRequestSlot()),
    publisherGateReserves: () => true,
  });
  try {
    await captureParserFixture({
      apiRoot,
      argv: [chain[0] ?? "", "--name", "capture.html"],
      fetchPage: async (url, { redirect }) => {
        expect(redirect).toBe("manual");
        events.push(url.href);
        const next = chain[chain.indexOf(url.href) + 1];
        return await Promise.resolve(
          next === undefined
            ? new Response("served")
            : new Response(null, { status: 302, headers: { location: next } }),
        );
      },
    });
    expect(events).toEqual([...sent]);
  } finally {
    registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);
    rmSync(apiRoot, { recursive: true, force: true });
  }
});

test.each([
  { status: 303, methods: ["POST", undefined] },
  { status: 307, methods: ["POST", "POST"] },
])(
  "a posted query redirected with $status is sent as $methods",
  async ({ status, methods }) => {
    const sent: RequestInit[] = [];
    const response = await fetchAtPublisherPace({
      url: new URL(OTHER),
      headers: {},
      body: "{}",
      timeoutMs: 1000,
      fetchPage: async (_url, init) => {
        sent.push(init);
        return await Promise.resolve(
          sent.length === 1
            ? new Response(null, { status, headers: { location: "/next" } })
            : new Response("served"),
        );
      },
    });
    expect(await response.text()).toBe("served");
    expect(sent.map(({ method }) => method)).toEqual([...methods]);
  },
);
