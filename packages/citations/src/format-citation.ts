import { panic } from "better-result";

import type { CitationDraft, CitationGap } from "./citation-draft";
import type {
  CitationForm,
  Cited,
  LiteraturePinpoint,
  LiteratureSource,
} from "./citation-source";
import type { CitationStyleId } from "./citation-style";
import { citationText } from "./citation-text";
import type { CitationText } from "./citation-text";
import { decisionDraft } from "./decision-citation";
import { czechLiterature } from "./literature-czech";
import { euLiterature } from "./literature-eu";
import { indigoLiterature } from "./literature-indigo";
import { oscolaLiterature } from "./literature-oscola";
import { statuteDraft } from "./statute-citation";

export type { CitationGap } from "./citation-draft";

/**
 * A citation, and whether it says all its style asks for:
 * - `complete`: every required detail is there.
 * - `incomplete`: the details in `missing` are not stated by the source, so
 *   `citation` is a start to finish by hand and never the finished form.
 * - `no-form`: the style defines no such form.
 */
export type CitationResult =
  | { type: "complete"; citation: CitationText }
  | {
      type: "incomplete";
      citation: CitationText;
      missing: readonly CitationGap[];
    }
  | {
      type: "no-form";
      reason: "primary-sources-not-listed" | "style-has-no-bibliography";
    };

export type CitationRequest = Cited & {
  form: CitationForm;
  style: CitationStyleId;
};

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

const resultOf = ({ missing, parts }: CitationDraft): CitationResult => {
  const citation = citationText(parts);
  return missing.length === 0
    ? { type: "complete", citation }
    : { type: "incomplete", citation, missing };
};

/**
 * One source, cited at one place, in one style and form. A footnote's text
 * carries no closing period, so it also sits inside a sentence;
 * `closedCitation` adds it. A bibliography entry ends as its style ends it.
 */
export const formatCitation = (request: CitationRequest): CitationResult => {
  const { form, style } = request;
  if (request.type === "literature") {
    const { pinpoint, source } = request;
    const draft = literatureDraft({ form, pinpoint, source, style });
    return draft === null
      ? { type: "no-form", reason: "style-has-no-bibliography" }
      : resultOf(draft);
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
      return resultOf(decisionDraft({ note, pinpoint, source, style }));
    }
    case "statute": {
      const { pinpoint, source } = request;
      return resultOf(statuteDraft({ note, pinpoint, source, style }));
    }
    default:
      request satisfies never;
      return panic("Unhandled cited source");
  }
};
