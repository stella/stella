/**
 * Per-occurrence adaptation of AI-adapted template fields.
 *
 * A manifest field with `aiAdapt` holds a user-written stub (e.g. "czech
 * law"); at fill time a model rewrites the stub to fit the surrounding text
 * of each `{{path}}` occurrence — in inflected languages (Czech, Polish) the
 * same canonical value is declined differently per sentence, so one global
 * substitution cannot be correct.
 *
 * This runs as a pre-pass on the template buffer before `fillTemplate`: each
 * occurrence is patched with its own rendering, and the stub stays in the
 * fill values so any occurrence the model could not cover (or any failure)
 * degrades to the plain global substitution instead of leaving a marker. A
 * field the model could not adapt is reported in `failures`: its occurrences
 * carry the stub as written, which nobody asked for, so the fill is partial.
 *
 * Like `resolveAiFields`, this module stays free of any model dependency:
 * the fill boundary injects the adapter (see `buildAiOccurrenceAdapter`).
 */

import { templateContentPartPaths } from "@stll/docx-engine/ooxml";
import {
  partParagraphTexts,
  patchXmlPartPerOccurrence,
} from "@stll/docx-engine/rich-patch";
import type { FieldMeta } from "@stll/docx-engine/types";
import { placeholderPattern, resolvePath } from "@stll/template-conditions";

import { arrayOrEmpty } from "@/api/lib/array";
import { loadDocx } from "@/api/lib/docx-archive";
import { derivedScannedFile } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

import type { AiFieldError } from "./resolve-ai-fields";

export const AI_FIELD_ADAPTATION_FAILURE_MESSAGE =
  "AI could not adapt this value to the wording around it, so it was inserted as written. Retry or provide the adapted wording yourself.";

/** Characters of surrounding document text captured around each occurrence. */
const CONTEXT_RADIUS = 400;

type MarkerOccurrence = {
  /** Surrounding document text, with the `{{path}}` marker left in place so
   *  the model sees exactly where the rendering will sit. */
  context: string;
};

type AiOccurrenceAdaptation =
  | { type: "adapted"; renderings: string[] }
  | {
      type: "failed";
      /** Why, where the adapter knows more than that it failed. */
      message?: string | undefined;
      code?: AiFieldError["code"];
    };

export type AiOccurrenceAdapter = (input: {
  /** The user-entered canonical value to adapt. */
  stub: string;
  fieldPath: string;
  label: string | undefined;
  /** The field's drafting instruction (`aiPrompt`), if any. */
  prompt: string | undefined;
  occurrences: readonly MarkerOccurrence[];
}) => Promise<AiOccurrenceAdaptation>;

export type AdaptAiFieldsResult = {
  /** The template with adapted occurrences rewritten, derived from the input. */
  file: ScannedFile;
  /** Paths whose markers were all replaced occurrence-by-occurrence; their
   *  stub values no longer match a placeholder, so callers should drop them
   *  from "unused value" diagnostics. */
  adaptedPaths: string[];
  /** Fields the adapter was asked to rewrite and did not (no rendering, or
   *  not one per occurrence): each occurrence carries the stub as written. */
  failures: AiFieldError[];
};

type AdaptAiFieldsOptions = {
  file: ScannedFile;
  fields: readonly FieldMeta[];
  /** Already-entered + previously-resolved fill values (stub lookup). */
  values: Record<string, unknown>;
  adapt: AiOccurrenceAdapter | undefined;
};

export const adaptAiFields = async ({
  file,
  fields,
  values,
  adapt,
}: AdaptAiFieldsOptions): Promise<AdaptAiFieldsResult> => {
  const unchanged: AdaptAiFieldsResult = {
    file,
    adaptedPaths: [],
    failures: [],
  };
  if (adapt === undefined) {
    return unchanged;
  }

  const targets = fields.flatMap((field) => {
    if (field.aiAdapt !== true) {
      return [];
    }
    // The fill form nests dotted paths; the chat tool sends flat keys.
    // resolvePath handles both (same reasoning as resolveAiFields).
    const stub = resolvePath(field.path, values);
    if (typeof stub !== "string" || stub.trim() === "") {
      return [];
    }
    return [{ field, stub }];
  });
  if (targets.length === 0) {
    return unchanged;
  }

  const zip = await loadDocx(file.bytes);
  // Sorted for a deterministic occurrence order; the patch pass below walks
  // the same list, so occurrence indices always line up with extraction.
  const partNames = await templateContentPartPaths(zip);
  // Each part is read independently; `Promise.all(map(...))` preserves the
  // sorted `partNames` order in the result regardless of completion order, so
  // the patch pass below still sees `parts` in the same order extraction used.
  const parts = (
    await Promise.all(
      partNames.map(async (name) => {
        const entry = zip.entry(name);
        if (!entry) {
          return undefined;
        }
        return { name, xml: await entry.text() };
      }),
    )
  ).filter((part): part is { name: string; xml: string } => part !== undefined);

  const targetPaths = new Set(targets.map((target) => target.field.path));
  const occurrencesByPath = collectOccurrences(parts, targetPaths);

  const renderingsByPath = new Map<string, readonly string[]>();
  const failures: AiFieldError[] = [];
  for (const { field, stub } of targets) {
    const storedOccurrences = occurrencesByPath.get(field.path);
    const occurrences = arrayOrEmpty(storedOccurrences);
    if (occurrences.length === 0) {
      continue;
    }
    const adaptation = await adapt({
      stub,
      fieldPath: field.path,
      label: field.label,
      prompt: field.aiPrompt,
      occurrences,
    });
    // A count mismatch would mis-align every later occurrence; fall back to
    // the global stub fill for the whole field instead, and report it.
    if (
      adaptation.type === "failed" ||
      adaptation.renderings.length !== occurrences.length
    ) {
      failures.push({
        fieldPath: field.path,
        valuePath: field.path,
        itemIndex: null,
        reason: "generation-failed",
        message: [
          AI_FIELD_ADAPTATION_FAILURE_MESSAGE,
          adaptation.type === "failed" ? adaptation.message : undefined,
        ]
          .filter(Boolean)
          .join(" "),
        ...(adaptation.type === "failed" && adaptation.code !== undefined
          ? { code: adaptation.code }
          : {}),
      });
      continue;
    }
    renderingsByPath.set(field.path, adaptation.renderings);
  }
  if (renderingsByPath.size === 0) {
    return { ...unchanged, failures };
  }

  const counters = new Map<string, number>();
  let anyChanged = false;
  for (const part of parts) {
    const patched = patchXmlPartPerOccurrence(
      part.xml,
      renderingsByPath,
      counters,
    );
    if (patched.changed) {
      zip.set(part.name, patched.xml);
      anyChanged = true;
    }
  }
  if (!anyChanged) {
    return { ...unchanged, failures };
  }

  return {
    file: derivedScannedFile(
      file,
      await zip.generate({ compression: "store" }),
    ),
    adaptedPaths: [...renderingsByPath.keys()],
    failures,
  };
};

const collectOccurrences = (
  parts: readonly { xml: string }[],
  targetPaths: ReadonlySet<string>,
): Map<string, MarkerOccurrence[]> => {
  const result = new Map<string, MarkerOccurrence[]>();
  for (const part of parts) {
    const texts = partParagraphTexts(part.xml);
    const joined = texts.join("\n");
    let offset = 0;
    for (const text of texts) {
      for (const match of text.matchAll(placeholderPattern())) {
        const key = match[1];
        if (key === undefined || !targetPaths.has(key)) {
          continue;
        }
        const start = offset + match.index;
        const end = start + match[0].length;
        const context = joined.slice(
          Math.max(0, start - CONTEXT_RADIUS),
          Math.min(joined.length, end + CONTEXT_RADIUS),
        );
        const storedOccurrences = result.get(key);
        const occurrences = arrayOrEmpty(storedOccurrences);
        occurrences.push({ context });
        result.set(key, occurrences);
      }
      offset += text.length + 1; // +1 for the joining newline
    }
  }
  return result;
};
