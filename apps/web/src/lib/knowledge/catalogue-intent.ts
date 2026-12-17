import * as v from "valibot";

import { knowledgeItemLinkSchema } from "@stll/api-contract/domain-schemas";

import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";
import { routeSearchSchema } from "@/route-search-params";

/**
 * What a visitor asked to do with a catalogue template before they had an
 * account, carried through sign-in in the page's `intent` query. A closed
 * set: anything else is dropped, and the item it names is the page's own
 * template, resolved against the catalogue, never a value from the query.
 */
export const TEMPLATE_INTENT_TITLE_KEYS = {
  use: "knowledge.catalogue.confirmUseTitle",
  add: "knowledge.catalogue.confirmAddTitle",
  download: "knowledge.catalogue.confirmDownloadTitle",
} as const satisfies Record<string, TranslationKey>;

export type TemplateIntent = keyof typeof TEMPLATE_INTENT_TITLE_KEYS;

const TEMPLATE_INTENTS = keysOf(TEMPLATE_INTENT_TITLE_KEYS);

export const templateIntentSearchSchema = routeSearchSchema({
  intent: v.fallback(v.optional(v.picklist(TEMPLATE_INTENTS)), undefined),
});

/** A ready-made playbook's id: lowercase kebab-case, as the catalogue names it. */
const STARTER_ID_MAX_LENGTH = 64;
const starterLinkIdSchema = v.pipe(
  v.string(),
  v.maxLength(STARTER_ID_MAX_LENGTH),
  v.regex(/^[a-z][a-z0-9-]*$/u),
);

/**
 * Starting from a ready-made playbook, carried through sign-in in the
 * playbooks page's query: the act and the starter it names. The id is only a
 * name to look up in the member's own list of ready-made playbooks; one that
 * is not there drops the act.
 */
export const playbooksIntentSearchSchema = routeSearchSchema({
  intent: v.fallback(v.optional(v.picklist(["useStarter"])), undefined),
  starter: v.fallback(v.optional(starterLinkIdSchema), undefined),
  /** A playbook to open on load, or `new` to start one. */
  playbook: v.fallback(v.optional(knowledgeItemLinkSchema), undefined),
});

/** The playbooks page, offering the ready-made playbook again. */
export const starterIntentHref = (starterId: string): string =>
  `/knowledge/playbooks?intent=useStarter&starter=${encodeURIComponent(v.parse(starterLinkIdSchema, starterId))}`;

/** A catalogue template's page, optionally naming the act to offer again. */
export const catalogueTemplateHref = (
  packId: string,
  templateId: string,
  intent?: TemplateIntent,
): string => {
  const path = `/knowledge/templates/catalogue/${encodeURIComponent(packId)}/${encodeURIComponent(templateId)}`;
  return intent === undefined ? path : `${path}?intent=${intent}`;
};
