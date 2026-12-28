import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  CHAT_SEND_MODE,
  DEFAULT_CHAT_ANON_ENTITY_LABELS,
} from "@stll/anonymize-chat";
import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";

import {
  createChatThirdPartyBoundary,
  prepareMessagesForThirdParty,
  prepareTextForThirdParty,
  prepareUnknownForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatPart } from "@/api/handlers/chat/types";
import {
  loadAnonymizationGazetteerEntries,
  loadAnonymizationGazetteerEntriesByWorkspace,
} from "@/api/lib/anonymization-blacklist";
import { toSafeId } from "@/api/lib/branded-types";
import { toDataUrl } from "@/api/lib/data-url";
import { documentMaskMatches } from "@/api/lib/files/document-mask-matches";
import { anonymizeTextFields } from "@/api/mcp/anonymization";
import { finalizeToolEgress } from "@/api/mcp/egress";
import { serializeToolResult } from "@/api/mcp/tool-utils";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock, toSafeDbMock } from "@/api/tests/scoped-db-mock";

const ORGANIZATION_ID = toSafeId<"organization">(
  "11111111-1111-4111-8111-111111111111",
);
const WORKSPACE_ID = "22222222-2222-4222-8222-222222222222";

/** Terms no recognizer finds by itself, so only the list can hide them. */
const TERMS = [
  { canonical: "Osprey", variant: "quillwort" },
  { canonical: "projekt Volavka", variant: "42-17" },
  { canonical: "modrý lesklík", variant: "tamarisk" },
] as const;

/** Any text the label column can hold, near misses of real labels included. */
const storedLabel = fc.oneof(
  fc.constantFrom(...DEFAULT_CHAT_ANON_ENTITY_LABELS),
  fc
    .tuple(
      fc.constantFrom("", " ", "\t"),
      fc.constantFrom(...DEFAULT_CHAT_ANON_ENTITY_LABELS),
      fc.constantFrom("", " ", "s"),
    )
    .map((parts) => parts.join("")),
  fc
    .constantFrom(...DEFAULT_CHAT_ANON_ENTITY_LABELS)
    .map((label) => label.toUpperCase()),
  fc.constantFrom("", " ", "miscellaneous", "Client", "účet", "ORG", "[X_1]"),
  fc.string({ maxLength: 16, unit: "grapheme" }),
);

type StoredTerm = {
  id: string;
  canonical: string;
  label: string;
  variants: string[];
  createdAt: Date;
  /** The matter a term belongs to; `null` for an organization's term. */
  workspaceId: string | null;
};

const storedTerm = fc.record({
  label: storedLabel,
  workspaceId: fc.constantFrom(null, WORKSPACE_ID),
});

const storedTerms = fc
  .tuple(storedTerm, storedTerm, storedTerm)
  .map((stored): StoredTerm[] =>
    stored.map((term, index) => ({
      ...term,
      id: `00000000-0000-4000-8000-00000000000${String(index)}`,
      canonical: TERMS[index]?.canonical ?? panic("A term has no spelling"),
      variants: [TERMS[index]?.variant ?? panic("A term has no spelling")],
      createdAt: new Date(0),
    })),
  );

const scopedDbWith = (rows: StoredTerm[]) =>
  createScopedDbMock({
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: () => ({ limit: async () => rows }) }),
      }),
    }),
  });

const SPELLINGS = TERMS.flatMap(({ canonical, variant }) => [
  canonical,
  variant,
]);
const TEXT = `Notes on ${SPELLINGS.join(", then on ")}, as agreed.`;

const DATA_URL_TEXT = /data:text\/plain;base64,(?<payload>[A-Za-z0-9+/=]+)/gu;

/** What a reader of `value` sees, inline text files decoded. */
const visibleText = (value: unknown): string => {
  const serialized = JSON.stringify(value);
  return [
    serialized,
    ...[...serialized.matchAll(DATA_URL_TEXT)].map((match) =>
      Buffer.from(match.groups?.["payload"] ?? "", "base64").toString("utf-8"),
    ),
  ].join("\n");
};

const chatBoundary = async (rows: StoredTerm[]) => {
  const { scopedDb } = scopedDbWith(rows);
  const boundary = createChatThirdPartyBoundary({
    anonymizeFields: anonymizeTextFields,
    anonymizationScopeId: WORKSPACE_ID,
    organizationId: ORGANIZATION_ID,
    scopedDb,
    sendMode: CHAT_SEND_MODE.anonymized,
    placeholderStore: { type: "none" },
    threadRestorations: [],
  });
  if (boundary.type === "raw") {
    throw new TypeError("Expected an anonymized boundary");
  }
  const gazetteerEntries = await loadAnonymizationGazetteerEntries({
    organizationId: ORGANIZATION_ID,
    scope: {
      type: "workspace",
      workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
    },
    scopedDb,
  });
  return { ...boundary, gazetteerEntries: Promise.resolve(gazetteerEntries) };
};

const preparedParts = async (rows: StoredTerm[], parts: ChatPart[]) =>
  (
    await prepareMessagesForThirdParty({
      tools: {},
      boundary: await chatBoundary(rows),
      messages: [{ id: "message", role: "user", parts }],
    })
  ).unwrap();

/** Every way text leaves with the list applied, by what carries it. */
const EXITS: Record<string, (rows: StoredTerm[]) => Promise<unknown>> = {
  "chat text": async (rows) =>
    (
      await prepareTextForThirdParty({
        boundary: await chatBoundary(rows),
        text: TEXT,
      })
    ).unwrap(),
  "chat message": async (rows) =>
    await preparedParts(rows, [{ type: "text", content: TEXT }]),
  "chat attachment": async (rows) =>
    await preparedParts(rows, [
      {
        type: "document",
        source: {
          type: "url",
          value: toDataUrl(Buffer.from(TEXT, "utf-8"), PLAIN_TEXT_MIME_TYPE),
          mimeType: PLAIN_TEXT_MIME_TYPE,
        },
        metadata: { filename: "notes.txt" },
      },
    ]),
  "tool result": async (rows) =>
    (
      await prepareUnknownForThirdParty({
        boundary: await chatBoundary(rows),
        value: { matches: [{ text: TEXT }] },
      })
    ).unwrap(),
  "MCP answer": async (rows) => {
    const { scopedDb } = scopedDbWith(rows);
    const payload = { text: TEXT };
    return serializeToolResult(
      await finalizeToolEgress(
        {
          context: authorizedMcpContextForTest({
            accessibleWorkspaceIds: [toSafeId<"workspace">(WORKSPACE_ID)],
            accessibleWorkspaceIdSet: new Set([WORKSPACE_ID]),
            accessibleWorkspaceStatusById: new Map([[WORKSPACE_ID, "active"]]),
            accessibleWorkspaces: [],
            grantedScopes: [],
            memberRole: "owner",
            organizationId: ORGANIZATION_ID,
            recordAuditEvent: asTestRaw(async () => undefined),
            safeDb: toSafeDbMock(scopedDb),
            scopedDb,
            userId: toSafeId<"user">("user_1"),
            userEmail: "standard@example.test",
          }),
          mode: "anonymized",
          outputSchema: undefined,
          response: {
            egress: "structured",
            payload,
            textFields: [
              {
                workspaceId: WORKSPACE_ID,
                value: TEXT,
                apply: (text) => {
                  payload.text = text;
                },
              },
            ],
          },
        },
        {
          loadAnonymizationAllowlistCanonicalsByWorkspace: async ({
            workspaceIds,
          }) => new Map(workspaceIds.map((id) => [id, []])),
          loadAnonymizationGazetteerEntriesByWorkspace,
        },
      ),
    );
  },
};

describe("a listed term is hidden under any stored label", () => {
  // Every exit reads the same list in one run: each distinct list prepares an
  // engine of its own, so a run per exit would hold one for every pair.
  test(
    "chat and MCP exits",
    async () => {
      await assertProperty(
        "chat and MCP exits",
        fc.asyncProperty(storedTerms, async (rows) => {
          for (const [exit, send] of Object.entries(EXITS)) {
            const sent = visibleText(await send(rows));
            expect({
              exit,
              // The surrounding words arrive, so nothing was refused or emptied.
              arrived: sent.includes("as agreed"),
              shown: SPELLINGS.filter((spelling) => sent.includes(spelling)),
            }).toEqual({ exit, arrived: true, shown: [] });
          }
        }),
        { numRuns: 16, seed: propertySeed() },
      );
    },
    propertyTestTimeout(60_000),
  );

  test(
    "document mask",
    async () => {
      await assertProperty(
        "document mask",
        fc.asyncProperty(storedTerms, async (rows) => {
          const matches = await documentMaskMatches(TEXT, rows);
          expect(matches.map(({ surface }) => surface).toSorted()).toEqual(
            SPELLINGS.toSorted(),
          );
        }),
        { numRuns: 100, seed: propertySeed() },
      );
    },
    propertyTestTimeout(60_000),
  );
});
