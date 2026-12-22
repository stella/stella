/**
 * Configuring a template's fields, as an edit to the document.
 *
 * A file in, a file out: the entries are read against what the markers already
 * declare, merged onto them, written back into the markers, and the manifest
 * is derived from the result. No database and no object storage: the storage
 * wrapper lives in `handlers/templates/configure-template-fields-service.ts`,
 * and the authoring eval drives this half directly, so the eval and the
 * service run the same code.
 */

import { pushEach } from "@stll/collections";
import { filterChainSignature } from "@stll/docx-engine/field-filters";
import type {
  DiscoveredField,
  DiscoveredTemplate,
  FieldMeta,
  TemplateManifest,
} from "@stll/docx-engine/types";
import {
  arrayFiltersFromFieldConfig,
  assertNever,
  type FilterCall,
  filtersFromFieldConfig,
  unwritableFilterValues,
  type UnwritableReason,
} from "@stll/template-conditions";

import { arrayOrEmpty } from "@/api/lib/array";
import { deriveManifest } from "@/api/lib/docx/derived-manifest";
import { discoverTemplate } from "@/api/lib/docx/discover-template";
import {
  type ConditionRewrite,
  type FieldFilterRewrite,
  writeFieldFilters,
} from "@/api/lib/docx/write-field-filters";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

import {
  type FieldConfigurationIssue,
  fieldConfigurationIssuePath,
  mergeFieldConfiguration,
  partitionFieldConfiguration,
} from "./configure-field-input";

export type ConfigureTemplateDocumentResult = {
  /** The document with the configuration written into its markers; the same
   *  file when nothing applied. */
  file: ScannedFile;
  /** The manifest those bytes declare. */
  manifest: TemplateManifest;
  /** Every entry that did not land, addressed by the position the caller sent
   *  it at. A call with seven usable entries and one bad path configures the
   *  seven. */
  issues: FieldConfigurationIssue[];
};

/** Every path the document declares, so a configuration can be matched to the
 *  markers and tags that could carry it. */
const declaredPaths = (discovered: DiscoveredTemplate): Set<string> => {
  const paths = new Set(discovered.placeholders.map(({ name }) => name));
  const visit = (field: DiscoveredField, prefix: string): void => {
    const path = prefix === "" ? field.path : `${prefix}.${field.path}`;
    paths.add(path);
    for (const item of arrayOrEmpty(field.itemFields)) {
      visit(item, path);
    }
  };
  for (const field of discovered.fields) {
    visit(field, "");
  }
  return paths;
};

/**
 * Where a field's chain goes: its own value marker, or — for a registry lookup
 * on a field the document never prints bare — the markers that render its hit.
 * Empty when the document has nowhere to put it.
 */
const carrierPaths = (
  field: FieldMeta,
  markers: ReadonlySet<string>,
): string[] => {
  if (markers.has(field.path)) {
    return [field.path];
  }
  return arrayOrEmpty(field.lookup?.formats)
    .map(({ key }) => `${field.path}.${key}`)
    .filter((path) => markers.has(path));
};

/** The paths the document repeats over, which are the ones whose filters are
 *  written on a `{% for %}` opener rather than on a value marker. */
const arrayPaths = (discovered: DiscoveredTemplate): Set<string> => {
  const paths = new Set<string>();
  const visit = (field: DiscoveredField, prefix: string): void => {
    const path = prefix === "" ? field.path : `${prefix}.${field.path}`;
    if (field.kind === "array") {
      paths.add(path);
    }
    for (const item of arrayOrEmpty(field.itemFields)) {
      visit(item, path);
    }
  };
  for (const field of discovered.fields) {
    visit(field, "");
  }
  return paths;
};

/** What to do about a value the grammar cannot spell. A `{{ }}` marker quotes
 *  its arguments, so only a repeat's `{% for %}` tag is delimiter-sensitive;
 *  a number's spelling is not the writer's to choose in either. */
const unwritableHint = (reason: UnwritableReason): string => {
  switch (reason) {
    case "tag-delimiter":
      return (
        "A {% for %} tag carries no quoted text, so take { and } out of the " +
        "repeat's label or hint. A value field's own marker holds them fine."
      );
    case "number-spelling":
      return "Write the number in full: an exponent is not a number a marker can carry.";
    default:
      return assertNever(reason);
  }
};

/** The issue an entry gets when the grammar has no spelling for one of its
 *  values, so writing it would come back as different text. */
const unwritableValueIssue = ({
  filter,
  index,
  path,
  reason,
  value,
}: {
  filter: string;
  index: number;
  path: string;
  reason: UnwritableReason;
  value: string;
}): FieldConfigurationIssue => ({
  path: fieldConfigurationIssuePath(index),
  index,
  message:
    `"${path}" cannot be written into the document: ${filter}(${value}) has ` +
    "no spelling the marker grammar reads back.",
  hint: unwritableHint(reason),
});

/** The issue an entry gets when the document has nowhere to put it. The
 *  configuration lives in the document, so a path with no marker to carry a
 *  chain and no tag to carry a rule has nowhere to go. */
const noCarrierIssue = (
  path: string,
  index: number,
): FieldConfigurationIssue => ({
  path: fieldConfigurationIssuePath(index),
  index,
  message: `"${path}" has nothing in the document to carry its configuration.`,
  hint:
    `Put {{ ${path} }} in the document and save the new version, then ` +
    "configure it. A registry lookup can instead ride on the markers that " +
    "render its hit, and a condition on the {% if %} tag that reads it.",
});

export type ConfigureTemplateDocumentOptions = {
  file: ScannedFile;
  /** The entries, in the order the caller sent them. */
  entries: readonly FieldMeta[];
};

/**
 * Apply a field configuration to a template's bytes.
 *
 * Each entry's properties replace what its marker says and leave the rest
 * standing; naming any source replaces the whole "who fills this" cluster. The
 * merged field is rendered back to a filter chain and written to every
 * occurrence of its marker, and the manifest that comes back is read from the
 * rewritten bytes rather than assembled beside them.
 */
export const configureTemplateDocument = async ({
  file,
  entries,
}: ConfigureTemplateDocumentOptions): Promise<ConfigureTemplateDocumentResult> => {
  const discovered = await discoverTemplate(file);
  const declared = deriveManifest(discovered);
  const partitioned = partitionFieldConfiguration({
    configured: declared.fields,
    discovered,
    entries,
  });
  const issues = [...partitioned.issues];
  const declaredByPath = new Map(
    declared.fields.map((field) => [field.path, field]),
  );
  const arrays = arrayPaths(discovered);
  const markers = new Set(discovered.placeholders.map(({ name }) => name));
  const declaredHere = declaredPaths(discovered);
  const chainFor = (field: FieldMeta): FilterCall[] =>
    arrays.has(field.path)
      ? arrayFiltersFromFieldConfig(field)
      : filtersFromFieldConfig(field);

  // Each candidate keeps the position the caller sent it at, so an issue this
  // step raises names the entry the caller wrote rather than a place in a list
  // it never saw.
  //
  // An entry that asks for what the document already says is not a candidate
  // at all: the `configure` skeleton names every configurable path, so sending
  // it back unchanged has to be a no-op rather than a document rewrite, and a
  // path whose only configuration is what discovery derived (a boolean an
  // `{% if %}` reads) must not be refused for having nowhere to restate it.
  const configured = partitioned.applied.flatMap(({ field, index }) => {
    const declaredField = declaredByPath.get(field.path);
    const merged = mergeFieldConfiguration(declaredField, field);
    const filters = chainFor(merged);
    const unchanged =
      declaredField !== undefined &&
      filterChainSignature(filters) ===
        filterChainSignature(chainFor(declaredField));
    return unchanged ? [] : [{ field: merged, filters, index }];
  });

  // A rule that decides whether a block shows goes in the tag that shows it:
  // there is no value to print, so there is no value marker to carry a chain.
  const conditionCandidates: (ConditionRewrite & { index: number })[] = [];
  const candidates: (FieldFilterRewrite & { index: number })[] = [];
  for (const { field, filters, index } of configured) {
    const carriers = carrierPaths(field, markers);
    if (carriers.length > 0) {
      pushEach(
        candidates,
        carriers.map((path) => ({
          index,
          path,
          filters,
          declares: field.path,
        })),
      );
      continue;
    }
    // A condition the document only asks keeps the rest of its configuration
    // there too: its label and its prompt have no value marker to go to. A
    // rule answers the question instead, so its tag asks nothing.
    if (declaredHere.has(field.path)) {
      conditionCandidates.push({
        index,
        path: field.path,
        expression: field.condition,
        filters: field.condition === undefined ? filters : [],
      });
      continue;
    }
    issues.push(noCarrierIssue(field.path, index));
  }

  const refused = new Set<string>();
  const refuseUnwritable = ({
    filters,
    form,
    index,
    path,
    reports,
  }: {
    filters: readonly FilterCall[];
    form: "output" | "statement";
    index: number;
    path: string;
    reports: string;
  }): void => {
    for (const { filter, reason, value } of unwritableFilterValues(
      filters,
      form,
    )) {
      refused.add(path);
      issues.push(
        unwritableValueIssue({
          filter,
          index,
          path: reports,
          reason,
          value: JSON.stringify(value),
        }),
      );
    }
  };
  for (const candidate of candidates) {
    refuseUnwritable({
      filters: candidate.filters,
      form: arrays.has(candidate.path) ? "statement" : "output",
      index: candidate.index,
      path: candidate.path,
      reports: candidate.declares ?? candidate.path,
    });
  }
  for (const candidate of conditionCandidates) {
    refuseUnwritable({
      filters: candidate.filters,
      form: "statement",
      index: candidate.index,
      path: candidate.path,
      reports: candidate.path,
    });
  }

  const rewrites = candidates.filter(({ path }) => !refused.has(path));
  const conditionRewrites = conditionCandidates.filter(
    ({ path }) => !refused.has(path),
  );
  const { file: rewritten, written } = await writeFieldFilters(
    file,
    rewrites,
    conditionRewrites,
  );
  for (const { declares, index, path } of rewrites) {
    if (!written.has(declares ?? path)) {
      issues.push(noCarrierIssue(declares ?? path, index));
    }
  }
  for (const { index, path } of conditionRewrites) {
    if (!written.has(path)) {
      issues.push(noCarrierIssue(path, index));
    }
  }

  return {
    file: rewritten,
    manifest: await deriveManifestFromFile(rewritten, file, discovered),
    issues: issues.toSorted((left, right) => left.index - right.index),
  };
};

/** The manifest of the rewritten file, or of the one already in hand when
 *  nothing was written: re-running discovery over an unchanged document would
 *  read the same markers twice. */
const deriveManifestFromFile = async (
  rewritten: ScannedFile,
  original: ScannedFile,
  discovered: DiscoveredTemplate,
): Promise<TemplateManifest> =>
  rewritten === original
    ? deriveManifest(discovered)
    : deriveManifest(await discoverTemplate(rewritten));
