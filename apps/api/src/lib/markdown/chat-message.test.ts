import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";

import { toSafeId } from "@/api/lib/branded-types";
import { normalizeChatMessageHtml } from "@/api/lib/markdown/chat-message";

/** The normalizer, its text compared as the plain string it is. */
const normalize = (
  html: string,
  accessibleWorkspaceIds: readonly string[],
): Omit<ReturnType<typeof normalizeChatMessageHtml>, "text"> & {
  text: string;
} => normalizeChatMessageHtml(html, accessibleWorkspaceIds);

describe("chat message markdown serializer", () => {
  test("serializes workspace mentions to stella markdown links", () => {
    const html =
      '<p>Open <entity-mention data-id="ws_123" data-label="Alpha Matter" data-category="workspace"></entity-mention>.</p>';

    expect(normalize(html, ["ws_123"]).text).toBe(
      "Open [Alpha Matter](#stella-workspace=ws_123).",
    );
  });

  test("serializes entity mentions with their source workspace ID in the href", () => {
    const html =
      '<p>Check <entity-mention data-id="ent_123" data-label="Retention Memo" data-category="entity" data-source-workspace-id="ws_123"></entity-mention>.</p>';

    expect(normalize(html, ["ws_123"]).text).toBe(
      "Check [Retention Memo](#stella-entity=ws_123:ent_123).",
    );
  });

  test("serializes case-law decision references without structured mention metadata", () => {
    const html =
      '<p>Viz <entity-mention data-id="decision)final" data-label="28 Cdo 5171/2008" data-category="decision"></entity-mention>.</p>';

    expect(normalize(html, [])).toEqual({
      sourceScopes: [],
      mentions: [],
      text: "Viz [28 Cdo 5171/2008](#stella-decision=decision%29final).",
    });
  });

  test("extracts structured mentions while keeping model-facing entity links clean", () => {
    const html =
      '<p>Check <entity-mention data-id="ent_123" data-label="Retention Memo" data-category="entity" data-source-workspace-id="ws_123"></entity-mention>.</p>';

    expect(normalize(html, ["ws_123"])).toEqual({
      sourceScopes: [],
      mentions: [
        {
          category: "entity",
          id: "ent_123",
          label: "Retention Memo",
          resource: resourceRef({
            type: RESOURCE_TYPE.ENTITY,
            id: toSafeId<"entity">("ent_123"),
          }),
          workspaceId: "ws_123",
        },
      ],
      text: "Check [Retention Memo](#stella-entity=ws_123:ent_123).",
    });
  });

  test("serializes a corpus chip to a scope link and returns its scope", () => {
    const html =
      '<p>Ask <entity-mention data-id="case_law:CZE" data-label="Case law · Czechia" data-category="corpus"></entity-mention> about leases.</p>';

    expect(normalize(html, [])).toEqual({
      sourceScopes: [{ kind: "corpus", corpus: "case_law", country: "CZE" }],
      mentions: [],
      text: "Ask [Case law · Czechia](#stella-corpus=case_law:CZE) about leases.",
    });
  });

  test("unwraps a corpus chip whose id names no corpus scope", () => {
    for (const id of ["case_law:XXX", "statutes:CZE", "case_law:CZE:extra"]) {
      const html = `<p>Ask <entity-mention data-id="${id}" data-label="Case law" data-category="corpus"></entity-mention>.</p>`;

      expect(normalize(html, [])).toEqual({
        sourceScopes: [],
        mentions: [],
        text: "Ask Case law.",
      });
    }
  });

  test("dedupes repeated corpus chips and keeps them out of workspace mentions", () => {
    const chip = (id: string) =>
      `<entity-mention data-id="${id}" data-label="${id}" data-category="corpus"></entity-mention>`;
    const html = `<p>${chip("case_law:CZE")} ${chip("legislation:CZE")} ${chip("case_law:CZE")} <entity-mention data-id="ws_123" data-label="Alpha" data-category="workspace"></entity-mention></p>`;

    const { mentions, sourceScopes } = normalize(html, ["ws_123"]);

    expect(sourceScopes).toEqual([
      { kind: "corpus", corpus: "case_law", country: "CZE" },
      { kind: "corpus", corpus: "legislation", country: "CZE" },
    ]);
    expect(mentions.map((mention) => mention.category)).toEqual(["workspace"]);
  });

  test("serializes registry and connector chips to source links and returns their scopes", () => {
    const html =
      '<p>Check <entity-mention data-id="ares" data-label="ARES" data-category="registry"></entity-mention> and <entity-mention data-id="global-legal-search" data-label="Global Legal Search" data-category="connector"></entity-mention> and <entity-mention data-id="ares" data-label="ARES" data-category="registry"></entity-mention>.</p>';

    expect(normalize(html, [])).toEqual({
      mentions: [],
      sourceScopes: [
        { kind: "registry", registry: "ares" },
        { kind: "connector", connector: "global-legal-search" },
      ],
      text: "Check [ARES](#stella-registry=ares) and [Global Legal Search](#stella-connector=global-legal-search) and [ARES](#stella-registry=ares).",
    });
  });

  test.each([
    ["registry", "not-a-registry"],
    ["registry", "ARES"],
    ["connector", "Bad Slug"],
    ["connector", "-x"],
  ])("unwraps a %s chip whose id %p names no source", (category, id) => {
    const html = `<p>Ask <entity-mention data-id="${id}" data-label="Source" data-category="${category}"></entity-mention>.</p>`;

    expect(normalize(html, [])).toEqual({
      mentions: [],
      sourceScopes: [],
      text: "Ask Source.",
    });
  });

  test("strips unsafe markup while preserving safe links", () => {
    const html =
      '<p>Hello<script>alert(1)</script><a href="javascript:alert(1)">bad</a><a href="https://example.com">good</a></p>';

    const markdown = normalize(html, []).text;

    expect(markdown).not.toContain("script");
    // oxlint-disable-next-line no-script-url -- asserting the unsafe scheme was stripped
    expect(markdown).not.toContain("javascript:");
    expect(markdown).toContain("[good](https://example.com)");
  });

  test("preserves skill reference links for explicit skill loading", () => {
    const html =
      '<p>Use <a href="#stella-skill-ref=due-diligence">Due Diligence</a>.</p>';

    expect(normalize(html, []).text).toBe(
      "Use [Due Diligence](#stella-skill-ref=due-diligence).",
    );
  });

  test("drops inaccessible workspace mentions from markdown and metadata", () => {
    const html =
      '<p>In <entity-mention data-id="ws_bad" data-label="Secret" data-category="workspace"></entity-mention> and <entity-mention data-id="ws_ok" data-label="OK WS" data-category="workspace"></entity-mention>.</p>';

    const { mentions, text } = normalize(html, ["ws_ok"]);

    expect(mentions).toEqual([
      {
        category: "workspace",
        id: "ws_ok",
        label: "OK WS",
        resource: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: toSafeId<"workspace">("ws_ok"),
        }),
      },
    ]);
    expect(text).toBe("In and [OK WS](#stella-workspace=ws_ok).");
  });

  test("drops entity mentions when source workspace is inaccessible", () => {
    const html =
      '<p><entity-mention data-id="ent_1" data-label="Doc A" data-category="entity" data-source-workspace-id="ws_bad"></entity-mention> and <entity-mention data-id="ent_2" data-label="Doc B" data-category="entity" data-source-workspace-id="ws_ok"></entity-mention>.</p>';

    const { mentions, text } = normalize(html, ["ws_ok"]);

    expect(mentions).toEqual([
      {
        category: "entity",
        id: "ent_2",
        label: "Doc B",
        resource: resourceRef({
          type: RESOURCE_TYPE.ENTITY,
          id: toSafeId<"entity">("ent_2"),
        }),
        workspaceId: "ws_ok",
      },
    ]);
    expect(text).toBe("and [Doc B](#stella-entity=ws_ok:ent_2).");
  });

  test("keeps distinct opaque mention identity tuples", async () => {
    const segment = fc.stringMatching(/^[a-z0-9]{1,12}$/u);

    await assertProperty(
      "keeps distinct opaque mention identity tuples",
      fc.property(segment, segment, segment, (a, b, c) => {
        const firstWorkspaceId = a;
        const secondWorkspaceId = `${a}:${b}`;
        const firstEntityId = `${b}:${c}`;
        const secondEntityId = c;
        const html =
          `<p><entity-mention data-id="${firstEntityId}" data-label="Entity 1" data-category="entity" data-source-workspace-id="${firstWorkspaceId}"></entity-mention>` +
          ` and <entity-mention data-id="${secondEntityId}" data-label="Entity 2" data-category="entity" data-source-workspace-id="${secondWorkspaceId}"></entity-mention>.</p>`;

        const { mentions } = normalize(html, [
          firstWorkspaceId,
          secondWorkspaceId,
        ]);

        const identities = mentions.map((mention) => {
          switch (mention.category) {
            case "entity":
              return [mention.workspaceId, mention.id];
            case "workspace":
              return [null, mention.id];
            default:
              return mention satisfies never;
          }
        });

        expect(identities).toEqual([
          [firstWorkspaceId, firstEntityId],
          [secondWorkspaceId, secondEntityId],
        ]);
      }),
      { numRuns: 100 },
    );
  });
});
