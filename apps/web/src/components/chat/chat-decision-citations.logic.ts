import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import {
  createCaseLawDecisionPath,
  extractCaseLawDecisionIdFromIdRouteParam,
  isCaseLawDecisionId,
} from "@stll/api-contract/case-law-decision-route";
import type { CaseLawDecisionRouteParams } from "@stll/api-contract/case-law-decision-route";
import { referenceFromHref } from "@stll/api-contract/chat-reference-href";
import { resolveLegalCitationLinks } from "@stll/api-contract/legal-citation-links";
import { pushEach } from "@stll/collections";

import { isOpaquePersistedChatToolCallPart } from "@/components/chat/chat-ui-tools";
import type { ExternalSourceReference } from "@/components/chat/external-source-store";
import type { ChatMessage } from "@/lib/api-contract";

/** Uses the same CommonMark/GFM link grammar as the answer renderer, excluding code and unused definitions. */
export const chatAnswerCitationHrefs = (markdown: string) => {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const nodes = tree.children.toReversed();
  const definitions = new Map<string, string>();
  const references: string[] = [];
  const hrefs: string[] = [];
  for (let node = nodes.pop(); node !== undefined; node = nodes.pop()) {
    // Only these three node types carry a link; every other mdast node is
    // walked for its children alone.
    if (node.type === "definition") {
      if (!definitions.has(node.identifier)) {
        definitions.set(node.identifier, node.url);
      }
    } else if (node.type === "link") {
      hrefs.push(node.url);
    } else if (node.type === "linkReference") {
      references.push(node.identifier);
    }
    if ("children" in node) {
      pushEach(nodes, node.children.toReversed());
    }
  }
  for (const identifier of references) {
    const href = definitions.get(identifier);
    if (href !== undefined) {
      hrefs.push(href);
    }
  }
  return hrefs;
};

/**
 * One key per cited destination. Relative links resolve against the app
 * origin, and a fragment (a paragraph anchor) names the same document. A
 * fragment-only reference (`#stella-entity=...`) is the resource itself, so
 * it keeps its fragment.
 */
export const citationUrlKey = (
  url: string,
  appOrigins: ReadonlySet<string>,
): string => {
  if (url.startsWith("#")) {
    return url;
  }
  const base = appOrigins.values().next().value;
  if (!URL.canParse(url, base)) {
    return url;
  }
  const parsed = new URL(url, base);
  parsed.hash = "";
  return parsed.href;
};

type ChatAnswerDecisionTargetsOptions = {
  hrefs: readonly string[];
  sources: readonly ExternalSourceReference[];
  appOrigins: ReadonlySet<string>;
};

/** Returned search hits are metadata; only a link actually cited in this answer contributes identity. */
export const chatAnswerDecisionTargets = ({
  hrefs,
  sources,
  appOrigins,
}: ChatAnswerDecisionTargetsOptions) => {
  if (hrefs.length === 0) {
    return [];
  }
  const targets = new Map<string, ChatAnswerDecisionTarget>();
  const byUrl = new Map<string, ExternalSourceReference>();
  for (const source of sources) {
    for (const url of [source.url, source.sourceUrl]) {
      if (url === undefined) {
        continue;
      }
      const key = citationUrlKey(url, appOrigins);
      // Even an incomplete first hit shadows later aliases.
      if (!byUrl.has(key)) {
        byUrl.set(key, source);
      }
    }
  }
  for (const href of hrefs) {
    const parsed = referenceFromHref(href, "");
    if (
      parsed?.type === "reference" &&
      parsed.reference.type === "decision" &&
      parsed.reference.locator.type === "ref"
    ) {
      const decisionId = parsed.reference.locator.ref;
      targets.set(decisionId, { type: "id", decisionId });
      continue;
    }
    const decisionId = byUrl.get(citationUrlKey(href, appOrigins))
      ?.caseLawDecision?.decisionId;
    if (decisionId !== undefined) {
      targets.set(decisionId, { type: "id", decisionId });
      continue;
    }
    const link = resolveLegalCitationLinks({
      url: href,
      sourceUrl: null,
      appOrigins,
    });
    if (link.type !== "decision") {
      continue;
    }
    const id = extractCaseLawDecisionIdFromIdRouteParam(link.params.slug);
    if (id !== null && isCaseLawDecisionId(id)) {
      targets.set(id, { type: "id", decisionId: id });
    } else {
      targets.set(createCaseLawDecisionPath(link.params), {
        type: "route",
        params: link.params,
      });
    }
  }
  return [...targets.values()];
};

export type ChatAnswerDecisionTarget =
  | { type: "id"; decisionId: string }
  | { type: "route"; params: CaseLawDecisionRouteParams };

const askUserAnalysis = (input: unknown) =>
  typeof input === "object" &&
  input !== null &&
  "analysis" in input &&
  typeof input.analysis === "string"
    ? input.analysis
    : undefined;

/** Only fields actually handed to a Markdown renderer contribute links. */
const visibleDocuments = (
  message: Pick<ChatMessage, "parts">,
  isAwaitingUser = false,
) => {
  const text: { part: ChatMessage["parts"][number]; markdown: string }[] = [];
  for (const part of message.parts) {
    if (part.type === "text") {
      text.push({ part, markdown: part.content });
      continue;
    }
    if (
      part.type === "tool-call" &&
      !isOpaquePersistedChatToolCallPart(part) &&
      part.name === "ask-user" &&
      part.state !== "input-streaming" &&
      (isAwaitingUser ||
        (part.state === "complete" && part.output !== undefined))
    ) {
      const analysis = askUserAnalysis(part.input);
      if (analysis) {
        text.push({ part, markdown: analysis });
      }
    }
  }
  return text;
};

export const chatAnswerMarkdownDocuments = (
  message: Pick<ChatMessage, "parts">,
  isAwaitingUser = false,
) => visibleDocuments(message, isAwaitingUser).map(({ markdown }) => markdown);

// The provider, footer and tool steps share parts. Keep only the current
// document per part, and let its links expire with the message.
const documentLinks = new WeakMap<
  ChatMessage["parts"][number],
  { markdown: string; hrefs: string[] }
>();

export const analyzeChatAnswerMarkdown = (
  message: Pick<ChatMessage, "parts">,
  isAwaitingUser = false,
) =>
  visibleDocuments(message, isAwaitingUser).flatMap(({ part, markdown }) => {
    const cached = documentLinks.get(part);
    if (cached?.markdown === markdown) {
      return cached.hrefs;
    }
    const hrefs = chatAnswerCitationHrefs(markdown);
    documentLinks.set(part, { markdown, hrefs });
    return hrefs;
  });
