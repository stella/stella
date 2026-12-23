import { panic } from "better-result";

import type { CitationDraft } from "./citation-draft";
import type {
  CitationForm,
  Cited,
  LiteraturePinpoint,
  LiteratureSource,
} from "./citation-source";
import type { CitationStyleId } from "./citation-style";
import { decisionDraft } from "./decision-citation";
import { czechLiterature } from "./literature-czech";
import { euLiterature } from "./literature-eu";
import { indigoLiterature } from "./literature-indigo";
import { oscolaLiterature } from "./literature-oscola";
import { statuteDraft } from "./statute-citation";

export type CitationRequest = Cited & {
  form: CitationForm;
  style: CitationStyleId;
};

/** Why a style has no citation of the form asked for. */
export type NoForm = {
  type: "no-form";
  reason: "primary-sources-not-listed" | "style-has-no-bibliography";
};

export type CitedDraft = { type: "draft"; draft: CitationDraft } | NoForm;

const literatureDraft = ({
  form,
  pinpoint,
  source,
  style,
}: {
  form: CitationForm;
  pinpoint: LiteraturePinpoint | null;
  source: LiteratureSource;
  style: CitationStyleId;
}): CitationDraft | null => {
  switch (style) {
    case "cz":
      return czechLiterature({ form, pinpoint, source });
    case "eu":
      return euLiterature({ form, pinpoint, source });
    case "oscola":
      return oscolaLiterature({ form, pinpoint, source });
    case "us-indigo":
      return form.type === "bibliography"
        ? null
        : indigoLiterature({ note: form.note, pinpoint, source });
    default:
      style satisfies never;
      return panic("Unhandled citation style");
  }
};

/** What the style writes for one source, before it is judged complete. */
export const citedDraft = (request: CitationRequest): CitedDraft => {
  const { form, style } = request;
  if (request.type === "literature") {
    const { pinpoint, source } = request;
    const draft = literatureDraft({ form, pinpoint, source, style });
    return draft === null
      ? { type: "no-form", reason: "style-has-no-bibliography" }
      : { type: "draft", draft };
  }
  // Law bibliographies list literature; decisions and acts have own tables.
  if (form.type === "bibliography") {
    return {
      type: "no-form",
      reason:
        style === "us-indigo"
          ? "style-has-no-bibliography"
          : "primary-sources-not-listed",
    };
  }
  const { note } = form;
  switch (request.type) {
    case "decision": {
      const { pinpoint, source } = request;
      return {
        type: "draft",
        draft: decisionDraft({ note, pinpoint, source, style }),
      };
    }
    case "statute": {
      const { pinpoint, source } = request;
      return {
        type: "draft",
        draft: statuteDraft({ note, pinpoint, source, style }),
      };
    }
    default:
      request satisfies never;
      return panic("Unhandled cited source");
  }
};
