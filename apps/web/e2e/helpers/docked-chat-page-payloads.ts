import { toSafeId } from "@stll/api-contract/safe-id";
import { cents } from "@stll/money";

import type { WebRoutes } from "../../src/generated/api-routes.gen";

export const DOCKED_CHAT_LIBRARY_WORK_ID =
  "019a0000-0000-7000-8000-000000000003";
export const DOCKED_CHAT_LIBRARY_EDITION_ID =
  "019a0000-0000-7000-8000-000000000004";
export const DOCKED_CHAT_LIBRARY_SECTION_ID =
  "019a0000-0000-7000-8000-000000000005";
const DOCKED_CHAT_LIBRARY_REVISION_ID = "019a0000-0000-7000-8000-000000000006";

type InvoiceDetailResponse =
  WebRoutes["v1"]["invoices"][":workspaceId"][":invoiceId"]["get"]["response"][200];
type LibraryEditionDetailResponse =
  WebRoutes["v1"]["library"]["editions"][":editionId"]["get"]["response"][200];
type LibrarySectionDetailResponse =
  WebRoutes["v1"]["library"]["editions"][":editionId"]["sections"][":sectionId"]["get"]["response"][200];
type LibrarySectionAnnotationsResponse =
  WebRoutes["v1"]["library"]["editions"][":editionId"]["sections"][":sectionId"]["annotations"]["get"]["response"][200];
type LibrarySectionCitationsResponse =
  WebRoutes["v1"]["library"]["editions"][":editionId"]["sections"][":sectionId"]["citations"]["get"]["response"][200];

type CataloguePackListResponse =
  WebRoutes["v1"]["public"]["knowledge"]["template-packs"]["get"]["response"][200];
type CataloguePackResponse =
  WebRoutes["v1"]["public"]["knowledge"]["template-packs"][":packId"]["get"]["response"][200];
type CatalogueTemplatePreviewResponse =
  WebRoutes["v1"]["public"]["knowledge"]["template-packs"][":packId"]["templates"][":templateId"]["preview"]["get"]["response"][200];

const cataloguePackMetadata = {
  id: "docked-chat-pack",
  name: "Docked chat pack fixture",
  version: "1.0.0",
  description: "One template for docked chat geometry.",
  license: "CC0-1.0",
  licenseUrl: null,
  source: null,
  authors: [],
  jurisdictions: [],
  languages: ["en"],
  legalAreas: [],
  lastReviewedAt: null,
  disclaimer: null,
  templateCount: 1,
};

/** The catalogue template the page fixtures serve; the stack bundles none. */
export const DOCKED_CHAT_CATALOGUE_TEMPLATE = {
  id: "docked-chat-template",
  title: "Docked chat template fixture",
  jurisdictions: [],
  languages: ["en"],
  legalArea: null,
  license: "CC0-1.0",
  fields: ["party_name"],
  sha256: "0".repeat(64),
};

export const DOCKED_CHAT_CATALOGUE_PACK = {
  ...cataloguePackMetadata,
  templates: [DOCKED_CHAT_CATALOGUE_TEMPLATE],
} satisfies CataloguePackResponse;

export const DOCKED_CHAT_CATALOGUE_PACKS = {
  items: [cataloguePackMetadata],
} satisfies CataloguePackListResponse;

export const DOCKED_CHAT_CATALOGUE_PREVIEW = {
  paragraphs: [
    { index: 0, text: "Template content for docked chat geometry." },
  ],
  charCount: 42,
  structureErrors: [],
  clauseSlots: [],
} satisfies CatalogueTemplatePreviewResponse;

type DockedChatPageFixtureOptions = {
  workspaceId: string;
  /** The world fixture's uploaded document id; also names these HTTP-only records. */
  resourceId: string;
};

export const dockedChatPagePayloads = ({
  workspaceId,
  resourceId,
}: DockedChatPageFixtureOptions) => {
  const timestamp = "2026-01-15T10:00:00.000Z";
  const invoice = {
    id: toSafeId<"invoice">(resourceId),
    workspaceId: toSafeId<"workspace">(workspaceId),
    clientId: null,
    organizationId: toSafeId<"organization">(resourceId),
    externalSource: null,
    externalId: null,
    externalChangeKey: null,
    importedAt: null,
    status: "draft" as const,
    documentType: "invoice" as const,
    currency: "EUR" as const,
    language: "en" as const,
    invoiceNumber: null,
    invoiceDate: "2026-01-15",
    dueDate: "2026-02-15",
    taxableSupplyDate: null,
    reference: null,
    originalInvoiceId: null,
    correctsInvoiceId: null,
    sellerProfileId: null,
    settlementAccountId: null,
    settlementScheme: null,
    settlementIban: null,
    settlementBic: null,
    settlementAccountNumber: null,
    settlementSortCode: null,
    settlementRoutingNumber: null,
    settlementAccountType: null,
    settlementBankName: null,
    settlementSnapshottedAt: null,
    buyerName: "Geometry fixture buyer",
    buyerRegistrationId: null,
    buyerTaxId: null,
    buyerVatId: null,
    buyerAddressLine1: null,
    buyerAddressLine2: null,
    buyerCity: null,
    buyerPostalCode: null,
    buyerCountry: null,
    billingMode: "hourly" as const,
    flatFeeAmount: null,
    notes: null,
    vatExchangeRate: null,
    vatExchangeRateSource: null,
    vatExchangeRateDate: null,
    vatExchangeRateReference: null,
    vatExchangeRateTaxPoint: null,
    netAmount: cents(0),
    vatAmount: cents(0),
    totalAmount: cents(0),
    totals: {
      netAmountMinor: cents(0),
      vatAmountMinor: cents(0),
      grossAmountMinor: cents(0),
      vatBreakdown: [],
    },
    lines: [],
    timeEntries: [],
    expenses: [],
    payments: [],
    paidAmount: cents(0),
    refundedAmount: cents(0),
    refundLimit: null,
    outstandingAmount: cents(0),
    settlement: { kind: "open" as const },
    originalInvoice: null,
    correctedInvoice: null,
    creditNotes: { type: "complete", rows: [] },
    creditNoteFinal: false,
    advanceDeductions: [],
    deductibleAdvances: { type: "complete", rows: [] },
    deductedBy: { type: "complete", rows: [] },
    removal: { type: "deletable-draft" },
    workOnRemoval: { type: "freed" },
    replacementIssue: null,
    draftNumber: null,
    creditNoteReplacement: null,
    sentAt: null,
    paidAt: null,
    finalizedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies InvoiceDetailResponse;
  const report = {
    status: "completed" as const,
    error: null,
    errorCode: null,
    resultEntityId: toSafeId<"entity">(resourceId),
    resultFieldId: null,
    downloadUrl: null,
    download: null,
  };
  const correspondence = {
    record: {
      id: toSafeId<"correspondence">(resourceId),
      source: "delivery" as const,
      intake: "direct" as const,
      authenticatedSender: {
        address: "sender@example.test",
        spf: "pass" as const,
        dkim: "pass" as const,
        dmarc: "pass" as const,
        alignedIdentifier: "example.test",
      },
      originalSignature: null,
      direction: "in" as const,
      channel: "email" as const,
      dataBox: null,
      certifiedEmail: null,
      subject: "Docked chat correspondence fixture",
      from: { name: "Fixture sender", address: "sender@example.test" },
      to: [{ name: "Fixture recipient", address: "recipient@example.test" }],
      cc: [],
      receivedAt: timestamp,
      sentAt: timestamp,
      handlingState: "new" as const,
      assigneeId: null,
      messageId: "<docked-chat-geometry@example.test>",
      inReplyTo: null,
      references: [],
      bodyText: "Correspondence content for docked chat geometry.",
      bodyHtml: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      coverings: { total: 0, items: [] },
      coveringOf: null,
    },
    filers: [],
    attachments: [],
    dataBoxContacts: null,
  };
  const registryLookup = {
    type: "lookup" as const,
    registry: "companies-house" as const,
    hit: null,
  };
  const organizationId = toSafeId<"organization">(resourceId);
  const workId = toSafeId<"libraryWork">(DOCKED_CHAT_LIBRARY_WORK_ID);
  const editionId = toSafeId<"libraryEdition">(DOCKED_CHAT_LIBRARY_EDITION_ID);
  const revisionId = toSafeId<"libraryRevision">(
    DOCKED_CHAT_LIBRARY_REVISION_ID,
  );
  const sectionId = toSafeId<"librarySection">(DOCKED_CHAT_LIBRARY_SECTION_ID);
  const libraryEdition = {
    work: {
      id: workId,
      organizationId,
      title: "Docked chat commentary fixture",
      authors: ["Fixture Author"],
      contributors: [
        { name: { type: "unsplit", name: "Fixture Author" }, role: "author" },
      ],
      workKind: "commentary",
      language: "en",
      jurisdiction: "cz",
      primaryActEli: null,
      createdBy: "fixture-user",
      updatedBy: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    edition: {
      id: editionId,
      organizationId,
      workId,
      editionLabel: "1st edition",
      publicationYear: 2026,
      publisher: null,
      publicationPlace: null,
      isbn: null,
      primaryActEliOverride: null,
      editorialCutoffDate: null,
      sourceObjectKey: `${resourceId}/library/${editionId}/fixture.docx`,
      scanState: "scanned",
      sourceSha256Hex: "0".repeat(64),
      sourceMime:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sourceFilename: "fixture.docx",
      sourceByteSize: 1024,
      activeRevisionId: revisionId,
      createdBy: "fixture-user",
      updatedBy: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    revision: {
      id: revisionId,
      organizationId,
      editionId,
      revisionNumber: 1,
      processorVersion: 1,
      extractorVersion: 1,
      parseStatus: "ready",
      citationStatus: "ready",
      completenessManifest: {
        sourceFormat: "docx",
        expectedUnits: 1,
        extractedUnits: 1,
        sectionCount: 1,
        blockCount: 1,
        footnoteCount: 0,
        endnoteCount: 0,
        truncated: false,
        warnings: [],
      },
      toc: [
        {
          sectionId: DOCKED_CHAT_LIBRARY_SECTION_ID,
          slug: "section-1",
          title: "Section 1",
          headingLevel: 1,
          sectionIndex: 0,
          children: [],
        },
      ],
      errorCode: null,
      errorMessage: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    sections: [
      {
        id: sectionId,
        sectionIndex: 0,
        slug: "section-1",
        title: "Section 1",
        headingLevel: 1,
      },
    ],
    parts: [],
  } satisfies LibraryEditionDetailResponse;
  const librarySection = {
    id: sectionId,
    editionId,
    revisionId,
    sectionIndex: 0,
    slug: "section-1",
    title: "Section 1",
    headingLevel: 1,
    blocks: [
      {
        id: "b-1",
        type: "paragraph",
        anchorId: "p-1",
        inlines: [{ type: "text", text: "Docked chat library fixture body." }],
        plainText: "Docked chat library fixture body.",
      },
    ],
    notes: [],
    pageProvenance: [],
    prevSection: null,
    nextSection: null,
  } satisfies LibrarySectionDetailResponse;
  const librarySectionAnnotations = {
    items: [],
    nextCursor: null,
    limit: 50,
  } satisfies LibrarySectionAnnotationsResponse;
  const librarySectionCitations = {
    statutes: [],
    decisions: [],
    occurrences: [],
    truncated: false,
  } satisfies LibrarySectionCitationsResponse;
  return {
    invoice,
    report,
    correspondence,
    registryLookup,
    libraryEdition,
    librarySection,
    librarySectionAnnotations,
    librarySectionCitations,
  };
};
