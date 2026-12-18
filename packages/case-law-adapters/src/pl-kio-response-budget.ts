// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: registers telemetry fingerprint dimensions without changing error payloads or parser results.
// parser-output-unchanged: [pl-kio] the DOM allocation budget is read from @stll/html as a Result; the same refusal and parsed output.
import { panic, Result, TaggedError } from "better-result";
import { Buffer } from "node:buffer";

import { declareFingerprintFields } from "@stll/errors";
import {
  HtmlAllocationBudgetExceeded,
  loadWithAllocationBudget,
} from "@stll/html/bounded";

import { hasPlKioAttributeBudget } from "./pl-kio-attribute-budget";

export const PL_KIO_RESPONSE_BYTE_CAP = {
  listing: 16 * 1024 * 1024,
  detail: 16 * 1024 * 1024,
  document: 16 * 1024 * 1024,
} as const;

export type PlKioResponseKind = keyof typeof PL_KIO_RESPONSE_BYTE_CAP;

export const PL_KIO_DOCUMENT_REJECTION = {
  OVERSIZED: "oversized",
  MARKUP_BUDGET_EXCEEDED: "markup-budget-exceeded",
} as const;

export class PlKioHtmlBudgetError extends TaggedError("PlKioHtmlBudgetError")<{
  message: string;
  reason: (typeof PL_KIO_DOCUMENT_REJECTION)[keyof typeof PL_KIO_DOCUMENT_REJECTION];
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const rejectPlKioHtmlBudget = (message: string): never => {
  // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- parser callbacks cannot return a Result; assemblePlKioDecision converts this typed refusal to Result.err
  throw new PlKioHtmlBudgetError({
    message,
    reason: PL_KIO_DOCUMENT_REJECTION.MARKUP_BUDGET_EXCEEDED,
  });
};

export const PL_KIO_HTML_BUDGET = {
  maxDomAllocations: 10_000,
  maxAttributesPerTag: 512,
  maxAttributesTotal: 20_000,
  maxScanStepsPerCharacter: 8,
  reject: rejectPlKioHtmlBudget,
} as const;

/** Bound allocations in the same parse5 tree builder that Cheerio consumes. */
type LoadPlKioHtmlOptions = { maxBytes: number };

export const loadPlKioHtml = (
  html: string,
  { maxBytes }: LoadPlKioHtmlOptions,
) => {
  let rejection: PlKioHtmlBudgetError["reason"] | undefined;
  if (Buffer.byteLength(html, "utf-8") > maxBytes) {
    rejection = PL_KIO_DOCUMENT_REJECTION.OVERSIZED;
  } else if (!hasPlKioAttributeBudget(html, PL_KIO_HTML_BUDGET)) {
    rejection = PL_KIO_DOCUMENT_REJECTION.MARKUP_BUDGET_EXCEEDED;
  }
  if (rejection !== undefined) {
    return Result.err(
      new PlKioHtmlBudgetError({
        message: "KIO HTML exceeds input budget",
        reason: rejection,
      }),
    );
  }
  return loadWithAllocationBudget(
    html,
    PL_KIO_HTML_BUDGET.maxDomAllocations,
  ).mapError((error) =>
    HtmlAllocationBudgetExceeded.is(error)
      ? new PlKioHtmlBudgetError({
          message: "KIO HTML exceeds DOM allocation budget",
          reason: PL_KIO_DOCUMENT_REJECTION.MARKUP_BUDGET_EXCEEDED,
        })
      : panic("Unexpected failure while parsing KIO HTML", error),
  );
};

export const readPlKioHtml = (html: string, options: LoadPlKioHtmlOptions) => {
  const result = loadPlKioHtml(html, options);
  if (Result.isError(result)) {
    return { type: result.error.reason };
  }
  return { type: "accepted", document: result.value } as const;
};
