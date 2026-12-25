import type { ApiOk } from "../../helpers/route-mock";
import { responseId, type WorkflowArea } from "./area";

const tags = {
  contactToMatter: "@core-contact-to-matter",
  searchFollowsWork: "@core-search-follows-work",
  contactsImport: "@core-contacts-import",
  contactsInBulk: "@core-contacts-in-bulk",
  listCheck: "@core-list-check",
  libraryImport: "@core-library-import",
  libraryShelf: "@core-library-shelf",
  libraryLinkCheck: "@core-library-link-check",
} as const;

export const contactsArea = {
  tags,
  covers: {
    [tags.contactsInBulk]: { screens: ["/contacts/import"] },
    [tags.libraryShelf]: {
      screens: ["/knowledge/library", "/knowledge/library/$workId/$editionId"],
    },
    [tags.searchFollowsWork]: {
      screens: ["/contacts", "/contacts/$contactId"],
    },
  },
  required: {
    [tags.contactToMatter]: [
      "create-contact",
      "contact",
      "create-matter",
      "matter",
      "update-contact",
      "update-contact",
      "update-contact",
      "navigation",
      "contact",
      "create-invoice",
      "invoice",
      "navigation",
      "contact",
    ],
    [tags.searchFollowsWork]: [
      "create-contact",
      "contacts",
      "create-matter",
      "search",
      "update-contact",
      "update-matter",
      "update-task",
      "task",
      "search",
      "delete-matter",
      "search",
      "delete-contact",
      "contacts",
      "navigation",
    ],
    [tags.contactsImport]: [
      "import-contacts",
      "contacts",
      "navigation",
      "contacts",
      "download",
    ],
    [tags.contactsInBulk]: [
      "import-contacts",
      "contacts",
      "remove-contacts",
      "contacts",
      "navigation",
      "import-contacts",
      "contacts",
      "remove-contacts",
      "navigation",
      "contacts",
    ],
    [tags.listCheck]: [
      "start-verification",
      "verification",
      "create-claim-review",
      "navigation",
      "verification",
      "start-verification",
      "verification",
    ],
    [tags.libraryShelf]: [
      "create-library-work",
      "navigation",
      "upload-library-edition",
      "library-edition",
      "navigation",
      "create-library-collection",
      "file-library-work",
      "navigation",
      "correct-library-edition",
      "library-edition",
      "read-library-edition-again",
      "library-edition",
      "navigation",
      "delete-library-collection",
      "navigation",
      "library-works",
    ],
    [tags.libraryImport]: [
      "commit-library-import",
      "library-edition",
      "create-library-annotation",
      "navigation",
      "library-annotations",
      "library-edition",
    ],
    [tags.libraryLinkCheck]: [
      "check-library-import",
      "check-library-import",
      "commit-library-import",
      "library-edition",
      "navigation",
      "library-citations",
    ],
  },
  writes: {
    "create-contact": {
      pattern: /^PUT \/v1\/contacts$/u,
      domain: "contacts",
      creates: {
        target: "contactId",
        id: responseId("id" satisfies keyof ApiOk<"v1/contacts", "put">),
      },
    },
    "update-contact": {
      pattern: /^POST \/v1\/contacts\/(?<contactId>[0-9a-f-]{36})$/u,
      domain: "contacts",
    },
    "delete-contact": {
      pattern: /^DELETE \/v1\/contacts\/(?<contactId>[^/]+)$/u,
      domain: "contacts",
    },
    "remove-contacts": {
      pattern: /^DELETE \/v1\/contacts$/u,
      domain: "contacts",
    },
    "import-contacts": {
      pattern: /^PUT \/v1\/contacts\/import$/u,
      domain: "contacts",
    },
    "start-verification": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/verifications$/u,
      domain: "lists",
    },
    "create-claim-review": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/claim-reviews$/u,
      domain: "lists",
    },
    "check-library-import": {
      pattern: /^POST \/v1\/library\/imports\/inspect$/u,
      domain: "library",
    },
    "commit-library-import": {
      pattern: /^POST \/v1\/library\/imports\/commit$/u,
      domain: "library",
    },
    "create-library-work": {
      pattern: /^PUT \/v1\/library\/works$/u,
      domain: "library",
    },
    "upload-library-edition": {
      pattern: /^POST \/v1\/library\/works\/[^/]+\/editions$/u,
      domain: "library",
    },
    "correct-library-edition": {
      pattern: /^PATCH \/v1\/library\/editions\/(?<editionId>[^/]+)$/u,
      domain: "library",
    },
    "read-library-edition-again": {
      pattern: /^POST \/v1\/library\/editions\/(?<editionId>[^/]+)\/readings$/u,
      domain: "library",
    },
    "create-library-collection": {
      pattern: /^POST \/v1\/library\/collections$/u,
      domain: "library",
    },
    "file-library-work": {
      pattern: /^PUT \/v1\/library\/works\/[^/]+\/collections$/u,
      domain: "library",
    },
    "delete-library-collection": {
      pattern: /^DELETE \/v1\/library\/collections\/[^/]+$/u,
      domain: "library",
    },
    "create-library-annotation": {
      pattern:
        /^POST \/v1\/library\/editions\/(?<editionId>[^/]+)\/sections\/(?<sectionId>[^/]+)\/annotations$/u,
      domain: "library",
    },
  },
  asks: {},
  reads: {
    contact: { pattern: /^GET \/v1\/contacts\/(?<contactId>[^/]+)$/u },
    contacts: { pattern: /^GET \/v1\/contacts$/u },
    verification: {
      pattern:
        /^GET \/v1\/lists\/(?<workspaceId>[^/]+)\/verifications\/[^/]+$/u,
    },
    "library-works": { pattern: /^GET \/v1\/library\/works$/u },
    "library-edition": {
      pattern: /^GET \/v1\/library\/editions\/(?<editionId>[^/]+)$/u,
    },
    "library-citations": {
      pattern:
        /^GET \/v1\/library\/editions\/(?<editionId>[^/]+)\/sections\/(?<sectionId>[^/]+)\/citations$/u,
    },
    "library-annotations": {
      pattern:
        /^GET \/v1\/library\/editions\/(?<editionId>[^/]+)\/sections\/(?<sectionId>[^/]+)\/annotations$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
