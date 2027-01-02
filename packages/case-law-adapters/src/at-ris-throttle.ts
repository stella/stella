// parser-output-unchanged: Check decoded live headnotes before accepting their original response. Stored payloads are unchanged.
// parser-output-unchanged: a live document page holding a replacement character fails the read; other pages and stored payloads read as before.
// parser-output-unchanged: a live document page without its closing root tag fails the read; whole pages and stored payloads read as before.
// parser-output-unchanged: RIS listing transport preserves response evidence alongside the original text.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: pure helper and publisher-gate hook imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: typed publisher read wrapper preserves the RIS origin/path policy and served response text.
import { panic, Result } from "better-result";

import {
  type ReadOutcome,
  readUnavailable,
} from "@stll/case-law-ingestion-core/read-outcome";
import { restrictOutboundUrl } from "@stll/case-law-ingestion-core/restrict-outbound-url";

import {
  inspectPublisherJson,
  readPublisherTextPage,
  settleCheckedPublisherPage,
} from "./publisher-page";
import {
  type PublisherReadInit,
  readCheckedDocumentText,
  readPageResponseText,
  readPublisher,
} from "./publisher-read";

/**
 * Every RIS request, pinned to the publisher's own origins and paths.
 *
 * The pacing is not here: `publisher-policy.ts` states what a RIS request
 * costs and `fetchPublisher` reserves it. What this module still owns is
 * rule 21 — a `sourceUrl` replayed from storage reaches this function, and
 * nothing it carries may decide where the request goes.
 */
/**
 * The origins this publisher serves a decision's documents from.
 *
 * Two, because the listing is what states which one a document is at: the
 * open-data host answers every document today, the citizen host answered them
 * before, and an adapter that reconstructs the address instead of following
 * the listed one stops fetching documents the day the publisher moves them.
 * The address the crawl uses is checked against this list and against the
 * path the document number implies, so a listed URL still cannot send a
 * request anywhere else.
 */
export const AT_RIS_DOCUMENT_ORIGINS = [
  "https://ogd.ris.bka.gv.at",
  "https://www.ris.bka.gv.at",
] as const;

const RIS_HOST_POLICY = {
  type: "exact-origin",
  origins: ["https://data.bka.gv.at", ...AT_RIS_DOCUMENT_ORIGINS],
} as const;

/**
 * How every RIS document page ends. Asked of the served text, because the XML
 * reader closes open tags itself and a page cut on its way would parse into a
 * shorter decision.
 */
const RIS_DOCUMENT_END = "</risdok>";

/** Include nested values such as link addresses, even when their labels read cleanly. */
export const hasRisReplacementCharacter = (value: unknown): boolean => {
  const text = typeof value === "object" ? JSON.stringify(value) : value;
  return typeof text === "string" && text.includes("\uFFFD");
};

export const UNDECODED_RIS_DOCUMENT =
  "RIS document page holds characters that were not decoded";

const RIS_PATH_PREFIXES = ["/ris/api/v2.6/Judikatur", "/Dokumente/"] as const;

export type AtRisReadText = (
  url: string,
  init: PublisherReadInit,
) => Promise<
  ReadOutcome<string> & {
    response?: { headers: Headers; httpStatus: number };
  }
>;

export const readAtRisText: AtRisReadText = async (url, init) => {
  const target = restrictOutboundUrl({
    hostPolicy: RIS_HOST_POLICY,
    pathPrefixes: RIS_PATH_PREFIXES,
    rawUrl: url,
  });
  if (target === null) {
    return panic("RIS request escaped the publisher origin or path");
  }
  const response = await readPublisher(target, { ...init, redirect: "error" });
  if (init.refusalScope !== "source") {
    return await readCheckedDocumentText(response, {
      adapterKey: init.adapterKey,
      signal: init.signal,
      refusalScope: init.refusalScope,
      inspect: (body) => {
        if (init.fetchStage === "listing") {
          const checked = inspectPublisherJson(
            body,
            hasRisReplacementCharacter,
          );
          if (checked.isErr()) {
            return Result.err(checked.error);
          }
          return checked.value
            ? Result.err({
                type: "expected-content-missing",
                message:
                  "RIS headnote listing holds characters that were not decoded",
              })
            : Result.ok(body);
        }
        const trimmed = body.trimStart();
        const withoutXmlDecl = trimmed.replace(/^<\?xml\b[^?]*\?>\s*/iu, "");
        const looksLikeErrorOrHtmlEnvelope =
          /^<(?:!doctype\b|html\b|head\b|body\b|div\b|form\b|error\b|fehler\b|fault\b|exception\b|maintenance\b|serviceunavailable\b)/iu.test(
            withoutXmlDecl,
          );
        const startsAsXml =
          /^<[^!?][\w:-]*/u.test(withoutXmlDecl) &&
          !looksLikeErrorOrHtmlEnvelope;
        if (!startsAsXml) {
          return Result.err({ type: "expected-content-missing" });
        }
        // Asked first: a cut inside a character also leaves a replacement one.
        if (!body.trimEnd().endsWith(RIS_DOCUMENT_END)) {
          return Result.err({
            type: "expected-content-missing",
            message: "RIS document page ends before its closing root tag",
          });
        }
        // Short pages, comments and unused attributes never reach the parsed text.
        if (hasRisReplacementCharacter(body)) {
          return Result.err({
            type: "expected-content-missing",
            message: UNDECODED_RIS_DOCUMENT,
          });
        }
        return Result.ok(body);
      },
    });
  }
  if (response.type !== "present") {
    return response;
  }
  const read = await readPageResponseText(response.value, init.signal);
  if (read.type !== "present") {
    return read;
  }
  const { body, ...evidence } = read.value;
  // Preserve the evidence for the listing reader's full shape and zero check.
  const context = { adapterKey: init.adapterKey, cursor: null };
  const checked = await settleCheckedPublisherPage(
    readPublisherTextPage({
      ...context,
      ...evidence,
      body,
      refusalScope: "source",
      inspect: (text) => {
        const head = text.trimStart();
        return head === "" || head.startsWith("<")
          ? Result.err({ type: "expected-content-missing" })
          : Result.ok(text);
      },
      isEmpty: () => false,
    }),
    context,
    init.signal ?? undefined,
  );
  return checked.isOk()
    ? { type: "present", value: checked.value, response: evidence }
    : readUnavailable({ kind: "thrown", error: checked.error });
};
