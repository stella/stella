import { Result } from "better-result";

import { evaluatePublisherRobots } from "@stll/fetch/publisher";

type RobotsRule = {
  type: "allow" | "disallow";
  pattern: string;
};

type RobotsGroup = {
  agents: string[];
  rules: RobotsRule[];
};

export type BoeRobotsFailureReason =
  | "robots-html"
  | "robots-empty"
  | "robots-truncated-line"
  | "robots-rule-too-long"
  | "robots-no-applicable-group"
  | "robots-below-document-floor"
  | "robots-document-count-drop";

export type BoeRobotsFailure = {
  reason: BoeRobotsFailureReason;
  message: string;
};

export type BoeRobotsPolicy = {
  allows: (path: string) => boolean;
  documentIdCount: number;
  blanketDisallow: boolean;
};

export const BOE_MIN_DOCUMENT_DISALLOWS = 1500;
const MAX_ROBOTS_RULE_LENGTH = 2048;
const HTML_DOCUMENT_RE = /^\s*<(?:!doctype|html|head|body|pre)\b/iu;
const BOE_DOCUMENT_ID_RE = /\bBOE-[A-Z]-\d{4}-\d+\b/u;

export const productTokenFromUserAgent = (userAgent: string): string => {
  const token = userAgent.trim().split(/[\s/]/u, 1).at(0) ?? "";
  return token === "" ? "stella-ingestion" : token;
};

type ParseBoeRobotsOptions = {
  productToken: string;
  minDocumentIds?: number;
  previousDocumentIds?: number;
};

/**
 * Parse `www.boe.es/robots.txt` into groups and delegate RFC 9309 matching
 * (own product token first, then `*`, wildcards, `$`, longest-match, `Allow` tie-break)
 * to `@stll/fetch/publisher`'s `evaluatePublisherRobots`.
 *
 * Fails closed with a typed reason when the body is empty, looks like HTML,
 * ends on a cut-off non-directive line, has an oversized rule (>2048 chars),
 * has no applicable group, or drops below the BOE per-document exclusion floor
 * (or >50% below the last good count) without a blanket `Disallow: /`.
 */
export function parseBoeRobotsTxt(
  text: string,
  {
    productToken,
    minDocumentIds = BOE_MIN_DOCUMENT_DISALLOWS,
    previousDocumentIds,
  }: ParseBoeRobotsOptions,
): Result<BoeRobotsPolicy, BoeRobotsFailure> {
  const stripped = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (stripped.trim() === "") {
    return Result.err({
      reason: "robots-empty",
      message: "BOE robots.txt body is empty",
    });
  }
  if (HTML_DOCUMENT_RE.test(stripped)) {
    return Result.err({
      reason: "robots-html",
      message: "BOE robots.txt returned HTML instead of directives",
    });
  }
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | undefined;
  let sawRule = false;
  let lastNonEmptyHasColon = false;
  // RFC 9309 ends lines with CRLF, CR, or LF.
  for (const rawLine of stripped.split(/\r\n|\r|\n/u)) {
    const comment = rawLine.indexOf("#");
    const line = rawLine.slice(0, comment === -1 ? undefined : comment).trim();
    if (line === "") {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) {
      lastNonEmptyHasColon = false;
      continue;
    }
    lastNonEmptyHasColon = true;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      if (current === undefined || sawRule) {
        current = { agents: [], rules: [] };
        groups.push(current);
        sawRule = false;
      }
      current.agents.push(value.toLowerCase());
      continue;
    }
    if (current === undefined || current.agents.length === 0) {
      continue;
    }
    if (field === "allow" || field === "disallow") {
      sawRule = true;
      if (value.length > MAX_ROBOTS_RULE_LENGTH) {
        return Result.err({
          reason: "robots-rule-too-long",
          message: "BOE robots.txt contains an oversized rule pattern",
        });
      }
      if (value !== "") {
        current.rules.push({ type: field, pattern: value });
      }
    }
  }
  if (!lastNonEmptyHasColon) {
    return Result.err({
      reason: "robots-truncated-line",
      message: "BOE robots.txt ended on a truncated non-directive line",
    });
  }
  const token = productToken.toLowerCase();
  const named = groups.filter(({ agents }) => agents.includes(token));
  const selected =
    named.length > 0
      ? named
      : groups.filter(({ agents }) => agents.includes("*"));
  if (selected.length === 0) {
    return Result.err({
      reason: "robots-no-applicable-group",
      message: "BOE robots.txt has no group matching our agent or '*'",
    });
  }
  const selectedRules = selected.flatMap(({ rules }) => rules);
  const blanketDisallow = selectedRules.some(
    ({ type, pattern }) => type === "disallow" && pattern === "/",
  );
  const documentIds = new Set<string>();
  for (const rule of selectedRules) {
    if (rule.type === "disallow") {
      const id = BOE_DOCUMENT_ID_RE.exec(rule.pattern)?.[0];
      if (id !== undefined) {
        documentIds.add(id);
      }
    }
  }
  if (!blanketDisallow) {
    if (documentIds.size < minDocumentIds) {
      return Result.err({
        reason: "robots-below-document-floor",
        message: `BOE robots.txt has ${documentIds.size} document rules, below floor ${minDocumentIds}`,
      });
    }
    if (
      previousDocumentIds !== undefined &&
      documentIds.size * 2 < previousDocumentIds
    ) {
      return Result.err({
        reason: "robots-document-count-drop",
        message: `BOE robots.txt document rules dropped from ${previousDocumentIds} to ${documentIds.size}`,
      });
    }
  }
  return Result.ok({
    documentIdCount: documentIds.size,
    blanketDisallow,
    allows(path: string): boolean {
      return evaluatePublisherRobots(selected, productToken, path).allowed;
    },
  });
}
