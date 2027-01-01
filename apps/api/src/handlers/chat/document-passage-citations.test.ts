import { describe, expect, test } from "bun:test";

import { parseCanonicalChatSourceCitationHref } from "@stll/api-contract";
import type { ChatSourceCitationTarget } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  createDocumentPassageStamper,
  DOCUMENT_PASSAGE_TURN_DOCUMENTS_MAX,
  type DocumentPassageSource,
} from "@/api/handlers/chat/document-passage-citations";
import {
  CHAT_UNRESOLVED_REF_HREF,
  createChatRefRegistry,
  type EntityTarget,
} from "@/api/lib/chat/ref-registry";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";
import {
  brandPersistedEntityId,
  brandPersistedEntityVersionId,
  brandPersistedFieldId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";

const WORKSPACE_ID = brandPersistedWorkspaceId(
  "01a0df7d-c93a-7105-99f9-c66cf1b14e01",
);
const VERSION_ID = brandPersistedEntityVersionId(
  "01a0df7d-c93a-7105-99f9-c66cf1b14e02",
);
const FIELD_ID = brandPersistedFieldId("01a0df7d-c93a-7105-99f9-c66cf1b14e03");
const documentTarget = (index: number): EntityTarget => ({
  entityId: brandPersistedEntityId(
    `01a0df7d-c93a-7105-99f9-c66cf1b14f${index.toString(16).padStart(2, "0")}`,
  ),
  workspaceId: WORKSPACE_ID,
});
const key = ({ entityId, workspaceId }: EntityTarget) =>
  `${workspaceId}:${entityId}`;

// Extracted PDF text: lines broken mid-sentence, one word hyphenated at a
// line end, as a text layer delivers it.
const LEASE_TEXT =
  "Článek 4\nNájemce je povinen platit nájemné ve výši 15 000 Kč\nměsíčně, vždy do pátého dne kalendářního měsíce. Smlouva se uza-\nvírá na dobu určitou.";
const pdf = (text: string): DocumentPassageSource => ({
  text,
  view: { type: "pdf", entityVersionId: VERSION_ID, fieldId: FIELD_ID },
});

type StamperFixtureOptions = {
  load?: (
    targets: readonly EntityTarget[],
  ) => Promise<ReadonlyMap<string, DocumentPassageSource>>;
  shownVersion?: ShownVersion;
  sources?: ReadonlyMap<string, DocumentPassageSource>;
};

const stamperFixture = ({
  load,
  shownVersion,
  sources,
}: StamperFixtureOptions = {}) => {
  const refRegistry = createChatRefRegistry();
  const loads: (readonly EntityTarget[])[] = [];
  const stamper = createDocumentPassageStamper({
    refRegistry,
    shownVersion,
    load:
      load ??
      (async (targets) => {
        loads.push(targets);
        return await Promise.resolve(sources ?? new Map());
      }),
  });
  const run = async (text: string) => {
    await stamper.prepare(text);
    return stamper.stamp(text);
  };
  return { loads, refRegistry, run };
};

describe("document passage citations", () => {
  test("a quote the PDF holds becomes a passage citation of that version and file", async () => {
    const lease = documentTarget(1);
    const { loads, refRegistry, run } = stamperFixture({
      sources: new Map([[key(lease), pdf(LEASE_TEXT)]]),
    });
    const ref = refRegistry.toEntityRef(lease);

    const stamped = await run(
      `Rent is due [by the fifth day](#stella-entity-ref=${ref} "15 000 Kč měsíčně, vždy do pátého dne") and the term [is fixed](#stella-entity-ref=${ref} "Smlouva se uzavírá na dobu určitou").`,
    );
    const resolved = refRegistry.resolveAssistantTextRefs(stamped);
    const hrefs = [...resolved.matchAll(/\]\(([^)]+)\)/gu)].map(
      ([, href]) => href ?? "",
    );

    expect(loads).toEqual([[lease]]);
    expect(hrefs.map(parseCanonicalChatSourceCitationHref)).toEqual([
      {
        type: "pdf-passage",
        ...lease,
        entityVersionId: VERSION_ID,
        fieldId: FIELD_ID,
        text: "15 000 Kč měsíčně, vždy do pátého dne",
      },
      {
        type: "pdf-passage",
        ...lease,
        entityVersionId: VERSION_ID,
        fieldId: FIELD_ID,
        text: "Smlouva se uzavírá na dobu určitou",
      },
    ]);
  });

  test("a quote the document does not hold renders as plain text", async () => {
    const lease = documentTarget(1);
    const { refRegistry, run } = stamperFixture({
      sources: new Map([[key(lease), pdf(LEASE_TEXT)]]),
    });
    const ref = refRegistry.toEntityRef(lease);

    expect(
      await run(
        `[rent](#stella-entity-ref=${ref} "nájemné ve výši 25 000 Kč měsíčně")`,
      ),
    ).toBe(`[rent](${CHAT_UNRESOLVED_REF_HREF})`);
  });

  test("a quote of a file the reader cannot highlight in links the whole document", async () => {
    const memo = documentTarget(2);
    const { refRegistry, run } = stamperFixture({
      sources: new Map([
        [key(memo), { text: LEASE_TEXT, view: { type: "whole-document" } }],
      ]),
    });
    const ref = refRegistry.toEntityRef(memo);

    expect(
      await run(`[rent](#stella-entity-ref=${ref} "povinen platit nájemné")`),
    ).toBe(`[rent](#stella-entity-ref=${ref})`);
  });

  test("an unchecked quote keeps the document link, never a passage", async () => {
    const lease = documentTarget(1);
    const unread = stamperFixture();
    const failing = stamperFixture({
      load: async () => await Promise.reject(new Error("store unavailable")),
    });
    for (const { refRegistry, run } of [unread, failing]) {
      const ref = refRegistry.toEntityRef(lease);
      expect(
        await run(`[rent](#stella-entity-ref=${ref} "povinen platit nájemné")`),
      ).toBe(`[rent](#stella-entity-ref=${ref})`);
    }
  });

  test("a ref this turn never bound keeps its spelling for the resolver to drop", async () => {
    const { loads, run } = stamperFixture();

    expect(
      await run(`[rent](#stella-entity-ref=ent_9 "povinen platit nájemné")`),
    ).toBe("[rent](#stella-entity-ref=ent_9)");
    expect(loads).toEqual([]);
  });

  test("a document link without a title is left alone", async () => {
    const { loads, refRegistry, run } = stamperFixture();
    const text = `[lease](#stella-entity-ref=${refRegistry.toEntityRef(documentTarget(1))})`;

    expect(await run(text)).toBe(text);
    expect(loads).toEqual([]);
  });

  test("a turn reads each document once and at most the bounded number", async () => {
    const { loads, refRegistry, run } = stamperFixture();
    const links = Array.from(
      { length: DOCUMENT_PASSAGE_TURN_DOCUMENTS_MAX + 4 },
      (_, index) =>
        `[d](#stella-entity-ref=${refRegistry.toEntityRef(documentTarget(index))} "povinen platit nájemné")`,
    ).join(" ");

    await run(links);
    await run(links);

    expect(loads).toHaveLength(1);
    expect(loads[0]).toHaveLength(DOCUMENT_PASSAGE_TURN_DOCUMENTS_MAX);
  });

  describe("with an earlier version on screen", () => {
    const lease = documentTarget(1);
    const earlier = {
      type: "earlier",
      ...lease,
      fieldId: FIELD_ID,
      versionId: VERSION_ID,
      versionNumber: 1,
      fileName: "lease.docx",
      mimeType: DOCX_MIME_TYPE,
    } as const satisfies ShownVersion;
    const versionLink = {
      type: "document-version",
      ...lease,
      entityVersionId: VERSION_ID,
      fieldId: FIELD_ID,
      mimeType: DOCX_MIME_TYPE,
    } as const satisfies ChatSourceCitationTarget;
    const hrefIn = (text: string) =>
      parseCanonicalChatSourceCitationHref(
        /\]\(([^\s)]+)/u.exec(text)?.at(1) ?? "",
      );

    test("a value of the document opens that version, not the current value", async () => {
      const { refRegistry, run } = stamperFixture({ shownVersion: earlier });
      const ref = refRegistry.toEntityRef(lease);
      const stamped = await run(`[rent](#stella-cell-ref=${ref}:prop_1)`);

      expect(hrefIn(refRegistry.resolveAssistantTextRefs(stamped))).toEqual(
        versionLink,
      );
    });

    test.each([
      { title: "a plain link", quote: "" },
      { title: "a verified quote", quote: ' "povinen platit nájemné"' },
      { title: "a quote not checked in time", quote: ' "any words"' },
      { title: "a title that is no quote", quote: ' "the "Tenant" shall"' },
    ])("$title opens that version", async ({ quote, title }) => {
      const sources = new Map<string, DocumentPassageSource>();
      if (!title.includes("not checked")) {
        sources.set(key(lease), {
          text: LEASE_TEXT,
          view: { type: "whole-document" },
        });
      }
      const { refRegistry, run } = stamperFixture({
        shownVersion: earlier,
        sources,
      });
      const ref = refRegistry.toEntityRef(lease);
      const stamped = await run(`[lease](#stella-entity-ref=${ref}${quote})`);

      expect(hrefIn(refRegistry.resolveAssistantTextRefs(stamped))).toEqual(
        versionLink,
      );
    });

    test("another document keeps its own link", async () => {
      const { refRegistry, run } = stamperFixture({ shownVersion: earlier });
      const text = `[memo](#stella-entity-ref=${refRegistry.toEntityRef(documentTarget(2))})`;

      expect(await run(text)).toBe(text);
    });

    test("a version that is gone is linked nowhere, not to the current one", async () => {
      const { refRegistry, run } = stamperFixture({
        shownVersion: { type: "unavailable", ...lease },
      });

      expect(
        await run(
          `[lease](#stella-entity-ref=${refRegistry.toEntityRef(lease)})`,
        ),
      ).toBe(`[lease](${CHAT_UNRESOLVED_REF_HREF})`);
    });
  });
});
