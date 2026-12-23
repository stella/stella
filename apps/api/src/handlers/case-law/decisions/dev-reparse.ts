/**
 * Development only: re-parse a decision from the publisher on read.
 *
 * Reading a shared corpus through the read-only handle shows the text as
 * it was parsed when it was ingested, so parser work is invisible until a
 * re-ingestion runs elsewhere. In that mode, and only when the process is
 * a development one, a Czech NSS decision is fetched from the publisher
 * and parsed with the parser in this tree; the result supplies the document
 * for this response only. Nothing is written anywhere, and a fetch that
 * fails leaves the stored document.
 *
 * This is the one publisher fetch a read can reach, and no deployed process
 * takes it (`devReparseEnabled`).
 */

import { Result } from "better-result";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { czDecisionCourt } from "@stll/case-law-ingestion-core/cz-ecli-courts";
import type { PublisherGateId } from "@stll/case-law-ingestion-core/publisher-gates";
import { reservePublisherGateSlot } from "@stll/case-law-ingestion-core/publisher-policy";
import { parseNssDecisionHtml } from "@stll/case-law-parsers/cz-nss";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import { envBase } from "@/api/env-base";
import type { ReadableDecision } from "@/api/handlers/case-law/decisions/get-deferred-document";
import { withTransientDocument } from "@/api/handlers/case-law/decisions/transient-document";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { withPublicReadIo } from "@/api/lib/legal-search/public-read-timeout-context";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { isLocalDevOpen } from "@/api/runtime-mode";

const FETCH_TIMEOUT_MS = 20_000;

/** The publisher's origin, a literal so the outbound target is provable. */
const NSS_BASE_URL = "https://vyhledavac.nssoud.cz";

/** The publisher's gate, which its ingestion waits on too. */
const NSS_GATE = "nssoud-cz" satisfies PublisherGateId;

/** The publisher's own id, the only part of a stored URL that is used. */
const NSS_DOCUMENT_ID = /\/DokumentDetail\/Index\/(?<id>\d+)(?:[/?#]|$)/u;

/** Only a local development process reading a shared corpus re-parses on read. */
export const devReparseEnabled = (): boolean =>
  isLocalDevOpen() && envBase.PUBLIC_LAW_DATABASE_URL !== undefined;

export type DevReparseDecision = {
  id: SafeId<"caseLawDecision">;
  adapterKey: string;
  caseNumber: string;
  court: string;
  decisionDate: string | null;
  decisionType: string | null;
  documentUrl: string | null;
  ecli: string | null;
  metadata: Record<string, unknown> | null;
};

const reparseNss = async (
  decision: DevReparseDecision,
): Promise<DocumentAst | null> => {
  const documentId = NSS_DOCUMENT_ID.exec(decision.documentUrl ?? "")?.groups?.[
    "id"
  ];
  if (documentId === undefined) {
    return null;
  }
  const html = await withPublicReadIo("development", async (io) => {
    await reservePublisherGateSlot(NSS_GATE, io.signal);
    return await io.fetch(
      `${NSS_BASE_URL}/DokumentOriginal/Html/${documentId}`,
      // One slot pays for one request, so a redirect fails the read.
      { redirect: "error", timeoutMs: FETCH_TIMEOUT_MS },
      async (response) => (response.ok ? await response.text() : null),
    );
  });
  if (html === null) {
    return null;
  }
  if (html.length < 200) {
    return null;
  }
  const ecli = decision.ecli ?? undefined;
  const { documentAst } = parseNssDecisionHtml({
    caseNumber: decision.caseNumber,
    court: czDecisionCourt({
      adapterKey: ADAPTER_KEYS.CZ_NSS,
      ecli,
      // The court the row already carries, rather than this portal's own: a
      // stored decision states a court, and a development re-parse is not the
      // place to overrule it.
      publisherCourt: decision.court,
      sourceDocumentId: documentId,
    }),
    decisionDate: decision.decisionDate ?? undefined,
    decisionType: decision.decisionType ?? undefined,
    detailMetadata: decision.metadata ?? {},
    ecli,
    html,
    sourceUrl: decision.documentUrl ?? undefined,
  });
  // Not run through the ingestion sanitizer: this is a development view of
  // the parser's own output, and the reader's rendering is what is being
  // looked at.
  return documentAst;
};

/**
 * The decision's document as the current parser reads it, or null when
 * the source is not one this re-parses or the publisher did not answer.
 */
export type DevReparseOutcome =
  | { status: "reparsed"; ast: DocumentAst }
  | { status: "not-applicable" }
  | { status: "failed" };

export const reparseForDev = async (
  decision: DevReparseDecision,
): Promise<DevReparseOutcome> =>
  await withPublicReadIo("development", async () => {
    if (decision.adapterKey !== ADAPTER_KEYS.CZ_NSS) {
      return { status: "not-applicable" };
    }
    const reparsed = await Result.tryPromise({
      try: async () => await reparseNss(decision),
      catch: (cause) => cause,
    });
    if (Result.isError(reparsed)) {
      captureError(
        reparsed.error,
        handlerErrorContext("decisions.attempt", {
          source: "case-law-dev-reparse",
          decisionId: decision.id,
        }),
      );
      return { status: "failed" };
    }
    return reparsed.value === null
      ? { status: "not-applicable" }
      : { status: "reparsed", ast: reparsed.value };
  });

/** The read as this tree's parser shows it, where a re-parse applies. */
export const reparsedDecisionForDev = async (
  decision: ReadableDecision,
): Promise<ReadableDecision> => {
  if (!devReparseEnabled()) {
    return decision;
  }
  const reparsed = await reparseForDev({
    adapterKey: decision.source.adapterKey,
    caseNumber: decision.caseNumber,
    court: decision.court,
    decisionDate: decision.decisionDate,
    decisionType: decision.decisionType,
    documentUrl: decision.documentUrl,
    ecli: decision.ecli,
    id: decision.id,
    metadata: decision.metadata,
  });
  return reparsed.status === "reparsed"
    ? await withTransientDocument(decision, {
        documentAst: reparsed.ast,
        fulltext: decision.fulltext,
      })
    : decision;
};
