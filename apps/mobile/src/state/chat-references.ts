// What a link in chat text refers to, read with the same rules the web app
// reads it with (`@stll/api-contract/chat-reference-href`), and where the
// phone opens it. Persisted chat text carries a mention or a citation as a
// markdown link whose href names a document, matter or decision and whose
// label is what the person saw; the thread draws it as a chip with that
// label, never as the raw href, and opens it in the app's own screens.

import { panic } from "better-result";
import type { Href } from "expo-router";

import {
  type ChatSourceCitationTarget,
  parseCanonicalChatSourceCitationHref,
} from "@stll/api-contract";
import { isCaseLawDecisionId } from "@stll/api-contract/case-law-decision-route";
import {
  entityDisplayLabel,
  entityLabelMimeType,
  referenceFromHref,
} from "@stll/api-contract/chat-reference-href";
import type { ChatReference } from "@stll/api-contract/chat-reference-href";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { entityRoute } from "@/state/search";

/** A reference as a chip draws it: its label, and what it opens. */
export type ChatTextReference =
  | {
      readonly kind: "entity";
      readonly label: string;
      /** The item's own name, when the text gives it; a citation shows a passage. */
      readonly name: string | null;
      /** The matter it lives in; null when the text names none. */
      readonly matterId: string | null;
      readonly entityId: string;
      /** The file type its label or citation names, when it names one. */
      readonly mimeType: string | null;
    }
  | {
      readonly kind: "matter";
      readonly label: string;
      readonly matterId: string;
    }
  | {
      readonly kind: "decision";
      readonly label: string;
      /** The decision's id, when the link names it by id. */
      readonly decisionId: string | null;
      /** The docket or ECLI the link names it by otherwise, found by a search. */
      readonly docket: string | null;
    }
  /** A person, a skill or a source the turn was scoped to: a label alone. */
  | { readonly kind: "label"; readonly label: string };

/**
 * The reference `href` names, written as `label`: a chip, `unresolved` for a
 * reference the server could not stand behind (it reads as its plain
 * label), or undefined when the href is no reference at all. `matterId` is
 * the matter the thread belongs to, for a mention that names none.
 */
export const chatTextReference = (
  href: string,
  label: string,
  matterId: string | undefined,
): ChatTextReference | "unresolved" | undefined => {
  const citation = parseCanonicalChatSourceCitationHref(href);
  // The phone opens a document in its current version only, and a link that
  // names another version must not open that one in its place.
  if (citation?.type === "document-version") {
    return "unresolved";
  }
  if (citation !== null) {
    return {
      kind: "entity",
      label,
      name: null,
      matterId: citation.workspaceId,
      entityId: citation.entityId,
      mimeType: sourceCitationMimeType(citation),
    };
  }
  const parsed = referenceFromHref(href, label, {
    renderWorkspaceId: matterId,
  });
  if (parsed === null) {
    return undefined;
  }
  // The phone does not read the memory, so it cannot tell a citation of one
  // the viewer may see from an invented one: both are plain words.
  if (parsed.type === "unresolved" || parsed.reference.type === "memory") {
    return "unresolved";
  }
  return toTextReference(parsed.reference);
};

const sourceCitationMimeType = (
  citation: Exclude<ChatSourceCitationTarget, { type: "document-version" }>,
): typeof DOCX_MIME_TYPE | typeof PDF_MIME_TYPE => {
  switch (citation.type) {
    case "docx-folio":
      return DOCX_MIME_TYPE;
    case "pdf-bates":
    case "pdf-passage":
      return PDF_MIME_TYPE;
    default:
      citation satisfies never;
      return panic(`Unhandled source citation: ${String(citation)}`);
  }
};

const toTextReference = (
  reference: Exclude<ChatReference, { type: "memory" }>,
): ChatTextReference => {
  switch (reference.type) {
    case "entity":
      return {
        kind: "entity",
        label: entityDisplayLabel(reference.label),
        name: entityDisplayLabel(reference.label),
        matterId: reference.matterId,
        entityId: reference.entityId,
        mimeType: reference.mimeType ?? entityLabelMimeType(reference.label),
      };
    case "matter":
      return {
        kind: "matter",
        label: reference.label,
        matterId: reference.matterId,
      };
    case "decision": {
      const { locator } = reference;
      const ref = locator.type === "ref" ? locator.ref.trim() : "";
      const named = isCaseLawDecisionId(ref);
      return {
        kind: "decision",
        label: reference.label,
        decisionId: named ? ref : null,
        docket: named || ref === "" ? null : ref,
      };
    }
    case "skill":
    case "user":
    case "corpus":
    case "registry":
    case "connector":
      return { kind: "label", label: reference.label };
    default:
      reference satisfies never;
      return panic(`Unhandled reference: ${String(reference)}`);
  }
};

/**
 * Where tapping a reference goes: a screen of the app, `resolve` for an
 * item whose kind decides its screen and must be read first, `find` for a
 * decision named by its docket, which a search turns into its id, or
 * undefined for one that opens nothing.
 */
export type ReferenceTarget =
  | { readonly type: "route"; readonly href: Href }
  | {
      readonly type: "resolve";
      readonly matterId: string;
      readonly entityId: string;
      readonly name: string;
    }
  | { readonly type: "find"; readonly docket: string };

export const referenceTarget = (
  reference: ChatTextReference,
): ReferenceTarget | undefined => {
  switch (reference.kind) {
    case "entity": {
      const { entityId, matterId, mimeType } = reference;
      const name = reference.name ?? "";
      if (matterId === null) {
        return undefined;
      }
      // A file type in its label or citation already says it is a document.
      return mimeType === null
        ? { type: "resolve", matterId, entityId, name }
        : {
            type: "route",
            href: entityRoute({
              entityId,
              entityKind: "document",
              matterName: null,
              name,
              workspaceId: matterId,
            }),
          };
    }
    case "matter":
      return {
        type: "route",
        href: {
          pathname: "/matter/[workspaceId]",
          params: {
            workspaceId: reference.matterId,
            ...(reference.label === "" ? {} : { name: reference.label }),
          },
        },
      };
    case "decision":
      if (reference.decisionId !== null) {
        return { type: "route", href: decisionRoute(reference.decisionId) };
      }
      return reference.docket === null
        ? undefined
        : { type: "find", docket: reference.docket };
    case "label":
      return undefined;
    default:
      reference satisfies never;
      return panic(`Unhandled reference: ${String(reference)}`);
  }
};

/** A decision's own screen; `caseNumber` names it before its text loads. */
export const decisionRoute = (
  decisionId: string,
  caseNumber?: string,
): Href => ({
  pathname: "/law/[decisionId]",
  params: {
    decisionId,
    ...(caseNumber === undefined ? {} : { caseNumber }),
  },
});

/** A signed-in web session opens the same conversation. No mobile credentials
 * or message content travel with the link. */
export const chatWebUrl = ({
  issuer,
  matterId,
  threadId,
}: {
  issuer: string;
  matterId: string | undefined;
  threadId: string;
}): string => {
  const scope =
    matterId === undefined ? "" : `workspaces/${encodeURIComponent(matterId)}/`;
  return new URL(`/chat/${scope}${encodeURIComponent(threadId)}`, issuer).href;
};
