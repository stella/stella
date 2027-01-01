import type { Page, Route } from "@playwright/test";

import { toSafeId } from "@stll/api-contract/safe-id";

import { apiJson, respond } from "./route-mock";
import type { ApiOk } from "./route-mock";

type Usage = ApiOk<"v1/templates", "get">["items"][number]["usage"];

const ID = "00000000-0000-4000-8000-000000000001";
const CREATED_AT = "2026-01-01T00:00:00.000Z";

const UNUSED: Usage = {
  uses: 0,
  people: 0,
  weekly: Array.from({ length: 13 }, () => 0),
  allTime: { uses: 0, lastUsedAt: null },
};

/** Longer than any list column, so a column that grows with its rows shows. */
const longName = (kind: string) =>
  `${kind} on the lease of commercial premises with related guarantees, service charges, indexation and the handover of the premises at the end of the term`;

/** The one row each collection holds. */
export const FILLED_ROW = {
  book: longName("Commentary"),
  chat: longName("Chat"),
  clause: longName("Clause"),
  matter: longName("Matter"),
  playbook: longName("Playbook"),
  template: longName("Template"),
} as const;

export const FILLED_TEMPLATE_TAG = "Commercial leases and related guarantees";

/**
 * Give every collection page one row with a long name, whatever the account
 * holds: an empty collection shows its introduction instead of its toolbar.
 */
export const fillCollections = async (page: Page) => {
  const answer = async (
    path: string,
    handler: (route: Route, url: URL) => Promise<void>,
  ) => {
    await page.route(
      // The API may sit behind a prefix on the web origin (`/api/v1/...`).
      ({ pathname }) => pathname.replace(/\/$/u, "").endsWith(path),
      async (route) => {
        if (route.request().method() === "GET") {
          await handler(route, new URL(route.request().url()));
          return;
        }
        await route.fallback();
      },
    );
  };

  await answer("/v1/templates", async (route) => {
    await respond(
      route,
      apiJson("v1/templates", "get", {
        items: [
          {
            id: toSafeId<"template">(ID),
            name: FILLED_ROW.template,
            fileName: "lease.docx",
            fieldCount: 0,
            sizeBytes: 1,
            categoryId: null,
            createdAt: CREATED_AT,
            updatedAt: CREATED_AT,
            tags: [FILLED_TEMPLATE_TAG],
            languages: ["en"],
            whenToUse: null,
            whenNotToUse: null,
            authorName: null,
            authorImage: null,
            usage: UNUSED,
            updatedBy: null,
          },
        ],
        nextCursor: null,
        limit: 50,
        templatesCountLimit: 50,
      }),
    );
  });
  await answer("/v1/playbooks", async (route) => {
    await respond(
      route,
      apiJson("v1/playbooks", "get", {
        items: [
          {
            id: toSafeId<"playbookDefinition">(ID),
            name: FILLED_ROW.playbook,
            description: null,
            status: "approved",
            createdAt: CREATED_AT,
            updatedAt: CREATED_AT,
            updatedBy: null,
            usage: UNUSED,
          },
        ],
        nextCursor: null,
        limit: 50,
      }),
    );
  });
  await answer("/v1/clauses", async (route) => {
    await respond(
      route,
      apiJson("v1/clauses", "get", {
        items: [
          {
            id: toSafeId<"clause">(ID),
            title: FILLED_ROW.clause,
            categoryId: null,
            language: "en",
            description: null,
            preview: "",
            currentVersion: 1,
            createdAt: CREATED_AT,
            updatedAt: CREATED_AT,
            updatedBy: null,
          },
        ],
        nextCursor: null,
        limit: 50,
      }),
    );
  });
  await answer("/v1/library/works", async (route) => {
    await respond(
      route,
      apiJson("v1/library/works", "get", {
        editionsTruncated: false,
        items: [
          {
            id: toSafeId<"libraryWork">(ID),
            organizationId: toSafeId<"organization">(ID),
            title: FILLED_ROW.book,
            authors: [],
            contributors: [],
            workKind: "commentary",
            language: "en",
            jurisdiction: null,
            primaryActEli: null,
            createdBy: ID,
            updatedBy: null,
            createdAt: CREATED_AT,
            updatedAt: CREATED_AT,
            editions: [],
            collectionIds: [],
          },
        ],
        nextCursor: null,
      }),
    );
  });
  await answer("/v1/library/counts", async (route) => {
    await respond(
      route,
      apiJson("v1/library/counts", "get", {
        all: 1,
        commentaries: 1,
        processing: 0,
        unfiled: 1,
        jurisdictions: [],
        references: 0,
        collections: [],
      }),
    );
  });
  await answer("/v1/chat/threads", async (route, url) => {
    const pinnedOnly = url.searchParams.get("pinState") === "pinned";
    await respond(
      route,
      apiJson("v1/chat/threads", "get", {
        global: pinnedOnly
          ? []
          : [
              {
                access: { type: "owner", sharing: "private" },
                context: {
                  fileCount: 0,
                  files: [],
                  matterCount: 0,
                  matters: [],
                },
                decision: null,
                hasSentMessages: true,
                id: ID,
                origin: "original",
                pinState: "unpinned",
                readState: "read",
                title: FILLED_ROW.chat,
                createdAt: CREATED_AT,
                updatedAt: CREATED_AT,
                usedAnonymization: false,
              },
            ],
        workspaces: [],
        nextCursor: null,
      }),
    );
  });
  await answer("/v1/workspaces", async (route, url) => {
    const archived = url.searchParams.get("status") === "archived";
    await respond(
      route,
      apiJson("v1/workspaces", "get", {
        creationCapacity: { canCreate: true, limit: 1000 },
        workspaces: archived
          ? []
          : [
              {
                id: toSafeId<"workspace">(ID),
                name: FILLED_ROW.matter,
                status: "active",
                reference: "2026-001",
                clientId: null,
                color: null,
                leadUserId: null,
                visibility: "all_members",
                lastActivityAt: CREATED_AT,
                createdAt: CREATED_AT,
                client: null,
                entityCount: 0,
                openTaskCount: 0,
                nextDeadline: null,
                members: [],
              },
            ],
      }),
    );
  });
};
