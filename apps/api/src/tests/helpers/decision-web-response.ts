import { createElement } from "react";

import { panic } from "better-result";

import { DecisionText } from "@stll/decision-reader/decision-text";

import type { projectDecisionReader } from "@/api/handlers/case-law/decisions/read-response";

import { renderReaderFixture } from "../../../../../packages/decision-reader/tests/reader-adapters";

/** Actual mounted reader anchors, including the closed publisher disclosures. */
export const webPageOf = async (
  response: ReturnType<typeof projectDecisionReader>,
) => {
  const markup = renderReaderFixture(
    createElement(DecisionText, {
      decision: response,
      decisionId: response.id,
      isHydrated: true,
      placements: {
        anchorsByPieceId: {},
        provisionsByAnchorId: new Map(),
        failures: [],
      },
    }),
  );
  const owners: { anchorId: string; id: string | null; text: string }[] = [];
  let active: (typeof owners)[number] | null = null;
  await new HTMLRewriter()
    .on("[data-anchor]", {
      element(element) {
        if (active !== null) {
          panic("The synthetic reader fixture has nested anchor owners");
        }
        const attributes = new Map(element.attributes);
        const anchorId = attributes.get("data-anchor");
        if (anchorId === undefined) {
          panic("Rendered anchor has no identity");
        }
        const owner = { anchorId, id: attributes.get("id") ?? null, text: "" };
        owners.push(owner);
        active = owner;
        element.onEndTag(() => {
          active = null;
        });
      },
      text(chunk) {
        if (active !== null) {
          active.text += chunk.text;
        }
      },
    })
    .transform(new Response(markup))
    .text();
  return { owners };
};
