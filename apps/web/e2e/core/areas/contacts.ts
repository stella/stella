import type { ApiOk } from "../../helpers/route-mock";
import { responseId, type WorkflowArea } from "./area";

const tags = {
  contactToMatter: "@core-contact-to-matter",
  searchFollowsWork: "@core-search-follows-work",
  contactsImport: "@core-contacts-import",
  contactsInBulk: "@core-contacts-in-bulk",
  listCheck: "@core-list-check",
  libraryImport: "@core-library-import",
} as const;

export const contactsArea = {
  tags,
  covers: {
    [tags.contactsInBulk]: { screens: ["/contacts/import"] },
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
    [tags.libraryImport]: [
      "commit-library-import",
      "library-edition",
      "create-library-annotation",
      "navigation",
      "library-annotations",
      "library-edition",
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
      pattern: /^POST \/v1\/contacts\/(?<contactId>[^/]+)$/u,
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
    "commit-library-import": {
      pattern: /^POST \/v1\/library\/imports\/commit$/u,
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
    "library-edition": {
      pattern: /^GET \/v1\/library\/editions\/(?<editionId>[^/]+)$/u,
    },
    "library-annotations": {
      pattern:
        /^GET \/v1\/library\/editions\/(?<editionId>[^/]+)\/sections\/(?<sectionId>[^/]+)\/annotations$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
