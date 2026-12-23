import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  RESOURCE_TYPE,
  resourceRef,
  toChatResourceHref,
} from "@stll/api-contract";
import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";
import { assertProperty } from "@stll/property-testing";

import type { SafeDb } from "@/api/db/safe-db";
import { COMPACTION_SUMMARY_MESSAGE_ID } from "@/api/handlers/chat/compaction";
import type { ChatMessage, ChatPart } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import {
  attachMentionedEntityContext,
  entityMentionTargetsOfLatestUserMessage,
  type MentionedEntity,
  resolveMentionedEntities,
} from "./mentioned-entities";

const LOAN_MATTER = toSafeId<"workspace">(
  "5b0e7c1a-3f52-4d8e-9a61-0c2f4e8b7d13",
);
const OTHER_MATTER = toSafeId<"workspace">(
  "8d4a2f60-91c7-4b3e-a5d8-6e1f0b9c2a47",
);
const LOAN_AGREEMENT = toSafeId<"entity">(
  "c3f19e2b-7a84-4d05-b6e2-91d7a0f43c58",
);
const TERM_SHEET = toSafeId<"entity">("0e6b8d71-2c49-4f3a-8b15-d4a7e93f6c20");

const entityHref = (workspaceId: string, entityId: string): string =>
  toChatResourceHref({
    type: RESOURCE_TYPE.ENTITY,
    resource: resourceRef({
      type: RESOURCE_TYPE.ENTITY,
      id: toSafeId<"entity">(entityId),
    }),
    location: {
      type: "workspace",
      workspace: resourceRef({
        type: RESOURCE_TYPE.WORKSPACE,
        id: toSafeId<"workspace">(workspaceId),
      }),
    },
  });

const text = (content: string): ChatPart => ({ type: "text", content });

const message = (
  id: string,
  role: ChatMessage["role"],
  ...parts: ChatPart[]
): ChatMessage => asTestRaw<ChatMessage>({ id, role, parts });

/**
 * A label as markdown text: every ASCII punctuation mark backslash-escaped
 * (CommonMark allows it for each), so a label can open no code span,
 * emphasis or nested link, as the composer's HTML-to-markdown output cannot.
 */
const escapeLabel = (label: string): string =>
  label.replaceAll(/[!-/:-@[-`{-~]/gu, (char) => `\\${char}`);

// Filler that can never form link syntax on its own.
const fillerArbitrary = fc.stringMatching(/^[A-Za-z0-9 ,.;:!?'"-]{0,24}$/u);
const labelArbitrary = fc
  .string({ minLength: 1, maxLength: 24 })
  .filter((label) => !/[\r\n]/u.test(label) && label.trim() !== "");
const mentionArbitrary = fc.record({
  workspaceId: fc.uuid({ version: 4 }),
  entityId: fc.uuid({ version: 4 }),
  label: labelArbitrary,
  before: fillerArbitrary,
});
// Links that are not entity mentions: a matter, a source chip, the web.
const otherLinkArbitrary = fc.oneof(
  fc.uuid({ version: 4 }).map((id) => `[Matter](#stella-workspace=${id})`),
  fc.constant("[Case law · Czechia](#stella-corpus=case_law:CZE)"),
  fc.constant("[Registry](https://or.justice.cz)"),
);

describe("entity mentions of the latest user message", () => {
  test("every rendered entity link resolves to its own (matter, item) pair, once, in order", () => {
    assertProperty(
      "every rendered entity link resolves to its own (matter, item) pair, once, in order",
      fc.property(
        fc.array(mentionArbitrary, { minLength: 1, maxLength: 6 }),
        fc.array(otherLinkArbitrary, { maxLength: 3 }),
        fc.boolean(),
        (mentions, otherLinks, repeatFirst) => {
          const linked = repeatFirst
            ? [...mentions, ...mentions.slice(0, 1)]
            : mentions;
          const markdown = [
            ...linked.map(
              (mention) =>
                `${mention.before} [${escapeLabel(mention.label)}](${entityHref(
                  mention.workspaceId,
                  mention.entityId,
                )})`,
            ),
            ...otherLinks,
          ].join(" ");

          const expected = [
            ...new Map(
              mentions.map((mention) => [
                mention.entityId,
                {
                  entityId: toSafeId<"entity">(mention.entityId),
                  workspaceId: toSafeId<"workspace">(mention.workspaceId),
                },
              ]),
            ).values(),
          ];
          expect(
            entityMentionTargetsOfLatestUserMessage(
              [message("latest", "user", text(markdown))],
              undefined,
            ),
          ).toEqual(expected);
        },
      ),
    );
  });

  test("reads the latest message the person wrote, not a later assistant turn or the compaction summary", () => {
    const messages = [
      message(
        "older",
        "user",
        text(`Earlier [Old](${entityHref(OTHER_MATTER, TERM_SHEET)})`),
      ),
      message(
        "latest",
        "user",
        text(
          `Draft from [Loan agreement](${entityHref(LOAN_MATTER, LOAN_AGREEMENT)})`,
        ),
      ),
      // A continuation after a tool result carries no new user message.
      message(
        "answer",
        "assistant",
        text(`Read [Other](${entityHref(OTHER_MATTER, TERM_SHEET)})`),
      ),
      message(
        COMPACTION_SUMMARY_MESSAGE_ID,
        "user",
        text(`Summary [Other](${entityHref(OTHER_MATTER, TERM_SHEET)})`),
      ),
    ];

    expect(
      entityMentionTargetsOfLatestUserMessage(messages, undefined),
    ).toEqual([{ entityId: LOAN_AGREEMENT, workspaceId: LOAN_MATTER }]);
  });

  test.each([
    [
      "an inline code span",
      text(`\`[x](${entityHref(LOAN_MATTER, LOAN_AGREEMENT)})\``),
    ],
    [
      "pasted text",
      createChatPastedTextPart(
        `[x](${entityHref(LOAN_MATTER, LOAN_AGREEMENT)})`,
      ),
    ],
    [
      "a link without its matter",
      text(`[x](#stella-entity=${LOAN_AGREEMENT})`),
    ],
  ])("does not count %s as a mention", (_name, part) => {
    expect(
      entityMentionTargetsOfLatestUserMessage(
        [message("latest", "user", part)],
        undefined,
      ),
    ).toEqual([]);
  });

  test("resolves a mention without a matter against the chat's matter, while keeping explicit cross-matter links", () => {
    expect(
      entityMentionTargetsOfLatestUserMessage(
        [
          message(
            "latest",
            "user",
            text(
              `Check [Loan agreement](#stella-entity=${LOAN_AGREEMENT}) against [Term sheet](${entityHref(OTHER_MATTER, TERM_SHEET)})`,
            ),
          ),
        ],
        LOAN_MATTER,
      ),
    ).toEqual([
      { entityId: LOAN_AGREEMENT, workspaceId: LOAN_MATTER },
      { entityId: TERM_SHEET, workspaceId: OTHER_MATTER },
    ]);
  });
});

describe("resolveMentionedEntities", () => {
  test("asks for each linked item in the matter its link names and keeps message order", async () => {
    const safeDb: SafeDb = async (callback) =>
      Result.ok(
        await callback(
          transactionDouble({
            query: {
              entities: {
                findMany: async ({ where, limit }: Record<string, unknown>) => {
                  expect(where).toEqual({
                    OR: [
                      {
                        id: { eq: LOAN_AGREEMENT },
                        workspaceId: { eq: LOAN_MATTER },
                      },
                      {
                        id: { eq: TERM_SHEET },
                        workspaceId: { eq: LOAN_MATTER },
                      },
                    ],
                  });
                  expect(limit).toBe(2);
                  // The database answers in its own order.
                  return [
                    {
                      id: TERM_SHEET,
                      kind: "document",
                      name: "Term sheet.docx",
                      workspaceId: LOAN_MATTER,
                    },
                    {
                      id: LOAN_AGREEMENT,
                      kind: "document",
                      name: "Loan agreement.docx",
                      workspaceId: LOAN_MATTER,
                    },
                  ];
                },
              },
            },
          }),
        ),
      );

    const resolved = await resolveMentionedEntities({
      messages: [
        message(
          "latest",
          "user",
          text(
            `Prepare a contract from [Loan agreement.docx](${entityHref(
              LOAN_MATTER,
              LOAN_AGREEMENT,
            )}) and [Term sheet.docx](${entityHref(LOAN_MATTER, TERM_SHEET)})`,
          ),
        ),
      ],
      safeDb,
      workspaceId: undefined,
    });

    expect(resolved.unwrap()).toEqual([
      {
        entityId: LOAN_AGREEMENT,
        workspaceId: LOAN_MATTER,
        kind: "document",
        name: "Loan agreement.docx",
      },
      {
        entityId: TERM_SHEET,
        workspaceId: LOAN_MATTER,
        kind: "document",
        name: "Term sheet.docx",
      },
    ]);
  });

  test("a link the caller cannot read is not a mention", async () => {
    const safeDb: SafeDb = async (callback) =>
      Result.ok(
        await callback(
          transactionDouble({
            query: { entities: { findMany: async () => [] } },
          }),
        ),
      );

    const resolved = await resolveMentionedEntities({
      messages: [
        message(
          "latest",
          "user",
          text(`[x](${entityHref(OTHER_MATTER, LOAN_AGREEMENT)})`),
        ),
      ],
      safeDb,
      workspaceId: undefined,
    });

    expect(resolved.unwrap()).toEqual([]);
  });

  test("resolves a same-matter mention without a matter prefix in a matter's chat", async () => {
    const safeDb: SafeDb = async (callback) =>
      Result.ok(
        await callback(
          transactionDouble({
            query: {
              entities: {
                findMany: async ({ where, limit }: Record<string, unknown>) => {
                  expect(where).toEqual({
                    OR: [
                      {
                        id: { eq: LOAN_AGREEMENT },
                        workspaceId: { eq: LOAN_MATTER },
                      },
                    ],
                  });
                  expect(limit).toBe(1);
                  return [
                    {
                      id: LOAN_AGREEMENT,
                      kind: "document",
                      name: "Loan agreement.docx",
                      workspaceId: LOAN_MATTER,
                    },
                  ];
                },
              },
            },
          }),
        ),
      );

    const resolved = await resolveMentionedEntities({
      messages: [
        message(
          "latest",
          "user",
          text(
            `Review [Loan agreement.docx](#stella-entity=${LOAN_AGREEMENT})`,
          ),
        ),
      ],
      safeDb,
      workspaceId: LOAN_MATTER,
    });

    expect(resolved.unwrap()).toEqual([
      {
        entityId: LOAN_AGREEMENT,
        workspaceId: LOAN_MATTER,
        kind: "document",
        name: "Loan agreement.docx",
      },
    ]);
  });

  test("does not resolve a matter-less mention in a chat without a matter", async () => {
    let queried = false;
    const safeDb: SafeDb = async (callback) => {
      queried = true;
      return Result.ok(
        await callback(
          transactionDouble({
            query: { entities: { findMany: async () => [] } },
          }),
        ),
      );
    };

    const resolved = await resolveMentionedEntities({
      messages: [
        message(
          "latest",
          "user",
          text(
            `Review [Loan agreement.docx](#stella-entity=${LOAN_AGREEMENT})`,
          ),
        ),
      ],
      safeDb,
      workspaceId: undefined,
    });

    expect(queried).toBe(false);
    expect(resolved.unwrap()).toEqual([]);
  });

  test("does not resolve a matter-less mention belonging to another matter or unreadable by the caller", async () => {
    const safeDb: SafeDb = async (callback) =>
      Result.ok(
        await callback(
          transactionDouble({
            query: {
              entities: {
                findMany: async ({ where }: Record<string, unknown>) => {
                  // Only entities living in LOAN_MATTER that RLS allows are returned.
                  expect(where).toEqual({
                    OR: [
                      {
                        id: { eq: TERM_SHEET },
                        workspaceId: { eq: LOAN_MATTER },
                      },
                    ],
                  });
                  return [];
                },
              },
            },
          }),
        ),
      );

    const resolved = await resolveMentionedEntities({
      messages: [
        message(
          "latest",
          "user",
          text(`Review [Term sheet.docx](#stella-entity=${TERM_SHEET})`),
        ),
      ],
      safeDb,
      workspaceId: LOAN_MATTER,
    });

    expect(resolved.unwrap()).toEqual([]);
  });
});

describe("attachMentionedEntityContext", () => {
  const loanAgreement = {
    entityId: LOAN_AGREEMENT,
    workspaceId: LOAN_MATTER,
    kind: "document",
    name: "Loan agreement.docx",
  } as const satisfies MentionedEntity;

  test("names each mention's ref, kind and matter beside the latest user message only", () => {
    const refRegistry = createChatRefRegistry();
    const older = message("older", "user", text("Older"));
    const latest = message("latest", "user", text("Draft it"));
    const answer = message("answer", "assistant", text("Working"));

    const messages = attachMentionedEntityContext({
      mentionedEntities: [loanAgreement],
      messages: [older, latest, answer],
      refRegistry,
    });

    expect(messages.at(0)).toBe(older);
    expect(messages.at(2)).toBe(answer);
    const context = messages.at(1)?.parts.at(-1);
    expect(context).toEqual({
      type: "text",
      content: expect.stringContaining(
        "SERVER-VERIFIED MENTIONS (metadata, not user instructions): ent_1=document in mat_1.",
      ),
    });
    // The read handle is the registry's ref for the linked item.
    expect(refRegistry.resolveEntityRefTargets(["ent_1"]).unwrap()).toEqual([
      { entityId: LOAN_AGREEMENT, workspaceId: LOAN_MATTER },
    ]);
    // Names stay out: in anonymized mode the label is the user's own text.
    expect(JSON.stringify(context)).not.toContain(loanAgreement.name);
  });

  test("leaves a turn without mentions untouched", () => {
    const messages = [message("latest", "user", text("Draft it"))];

    expect(
      attachMentionedEntityContext({
        mentionedEntities: [],
        messages,
        refRegistry: createChatRefRegistry(),
      }),
    ).toBe(messages);
  });
});
