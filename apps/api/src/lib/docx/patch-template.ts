/**
 * Template filling: replaces {{placeholder}} tags in a DOCX
 * template by mutating WordprocessingML directly. Returns
 * diagnostics about unmatched placeholders and unused values.
 *
 * When the template contains block directives ({% if %},
 * {% for %}), a pre-processing step manipulates the OOXML
 * DOM before value replacement runs.
 */

import { panic, Result } from "better-result";
import * as slimdom from "slimdom";

import type { ZipArchive } from "@stll/docx-core/zip";
import {
  collectValidNumIds,
  createDirectiveProcessingContext,
  flattenTemplateData,
  HAS_BLOCK_DIRECTIVES_RE,
  processBlockDirectives,
  pruneDanglingNumPr,
  readConditionRawValues,
} from "@stll/docx-engine/block-directives";
import { discoverPlaceholders } from "@stll/docx-engine/discover-placeholders";
import { processInlineConditions } from "@stll/docx-engine/inline-conditions";
import { manifestNamedConditions } from "@stll/docx-engine/manifest-conditions";
import {
  assignNumbersInDoc,
  mightContainNumberingMarkers,
  resolveRefsInDoc,
} from "@stll/docx-engine/numbering";
import {
  paragraphText,
  templateContentPartPaths,
  W_NS,
} from "@stll/docx-engine/ooxml";
import {
  paragraphSpanText,
  patchParagraphPlaceholders,
  patchXmlPart,
} from "@stll/docx-engine/rich-patch";
import { stripManifest } from "@stll/docx-engine/strip-custom-xml-manifest";
import type {
  ParagraphSource,
  RichPatchValue,
  TemplateData,
  TemplateDataValue,
  TemplateStructureError,
} from "@stll/docx-engine/types";
import { isTemplateData } from "@stll/docx-engine/types";
import type { NamedCondition } from "@stll/template-conditions";
import { scanMarkers, substitutionKey } from "@stll/template-conditions";

import { loadDocx } from "@/api/lib/docx-archive";
import { prepareAuthoredDocument } from "@/api/lib/docx-authoring/organization-letterhead";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { derivedScannedFile } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

import { deriveManifest } from "./derived-manifest";
import { discoverTemplate, locateFieldMarkers } from "./discover-template";
import {
  collectRenderedFieldTokens,
  createFieldMarkerTable,
  scopeInlineFieldTokens,
  swapFieldMarkersForTokens,
} from "./rendered-field-markers";
import type { RenderedFieldOccurrence } from "./rendered-field-markers";

type PatchValues = Record<string, RichPatchValue>;

const isPatchValues = (
  value: PatchValues | TemplateData,
): value is PatchValues => Object.values(value).every(isPatchableValue);

const fillTemplateWithValues = async (
  zip: ZipArchive,
  values: PatchValues,
  partNames: readonly string[],
): Promise<Buffer> => {
  // Each part is read, patched, and written back independently — `values` is
  // read-only and `patchXmlPart` carries no cross-part counter (unlike the
  // occurrence-indexed patcher), so the parts can be processed concurrently.
  await Promise.all(
    partNames.map(async (partName) => {
      const entry = zip.entry(partName);
      if (!entry) {
        return;
      }
      const xml = await entry.text();
      const patched = patchXmlPart(xml, values);
      if (patched.changed) {
        zip.set(partName, patched.xml);
      }
    }),
  );

  const result = Buffer.from(await zip.generate({ compression: "store" }));

  return Buffer.from(result);
};

/**
 * Pre-process block and inline directives in every authored content part.
 * Returns `null` when no part has directives so callers retain the flatten-only
 * fast path. Discovery and rendering share templateContentPartPaths, making
 * supported document-part coverage a single invariant.
 */
const templatePartSource = (doc: slimdom.Document): ParagraphSource => {
  if (doc.documentElement?.localName === "document") {
    return "body";
  }
  if (doc.documentElement?.localName === "hdr") {
    return "header";
  }
  return "footer";
};

const templatePartContainer = (
  doc: slimdom.Document,
  source: ParagraphSource,
): slimdom.Element | undefined => {
  if (source === "body") {
    return doc.getElementsByTagNameNS(W_NS, "body").at(0);
  }
  const localName = source === "header" ? "hdr" : "ftr";
  return doc.getElementsByTagNameNS(W_NS, localName).at(0);
};

/**
 * One `{{ clause(...) }}` marker that survives directive evaluation. Inside a
 * `{% for %}` iteration it carries that iteration's bindings (the context the
 * evaluator resolves the iteration's own markers against); at document scope
 * it carries none and renders from the fill's values.
 */
export type ClauseSlotOccurrence = {
  patchKey: string;
  loopScope: Record<string, unknown> | undefined;
};

/**
 * Called once per surviving clause marker after a part's directives are
 * evaluated. A value returned for a loop-scoped occurrence is substituted into
 * that iteration's paragraph; `undefined` leaves the marker to the document
 * values.
 */
export type ClauseSlotVisitor = (
  occurrence: ClauseSlotOccurrence,
) => RichPatchValue | undefined;

const visitClauseSlots = (
  container: slimdom.Element,
  processingContext: ReturnType<typeof createDirectiveProcessingContext>,
  visit: ClauseSlotVisitor,
): void => {
  for (const paragraph of [...container.getElementsByTagNameNS(W_NS, "p")]) {
    const loopScope = processingContext.inlineDataByParagraph.get(paragraph);
    const scoped = new Map<string, RichPatchValue>();
    for (const { meta } of scanMarkers(paragraphText(paragraph))) {
      const patchKey = meta.kind === "clause" ? substitutionKey(meta) : null;
      if (patchKey === null) {
        continue;
      }
      const inlineScope = processingContext.inlineClauseScopes.get(patchKey);
      const scope = inlineScope?.values ?? loopScope;
      const value = visit({
        patchKey: inlineScope?.patchKey ?? patchKey,
        loopScope: scope,
      });
      if (value !== undefined && scope !== undefined) {
        scoped.set(patchKey, value);
      }
    }
    if (scoped.size > 0) {
      patchParagraphPlaceholders(paragraph, Object.fromEntries(scoped));
    }
  }
};

/**
 * Read-only hooks around the directive pass: `prepare` sees each part's
 * container before evaluation, `inspect` after it, with the loop bindings of
 * every paragraph a loop iteration produced.
 */
type DirectivePassInspection = {
  prepare: (container: slimdom.Element) => Result<void, HandlerError<422>>;
  scopeInlineText: ReturnType<
    typeof createDirectiveProcessingContext
  >["scopeInlineText"];
  inspect: (
    container: slimdom.Element,
    loopScopes: ReadonlyMap<slimdom.Element, Record<string, unknown>>,
  ) => void;
};

type DirectiveEvaluationOptions = {
  partNames: readonly string[];
  namedConditions?: NamedCondition[] | undefined;
  conditionValues?: Record<string, string> | undefined;
  visitClauseSlot?: ClauseSlotVisitor | undefined;
  inspection?: DirectivePassInspection | undefined;
};

const preProcessTemplateDirectives = async (
  zip: ZipArchive,
  templateData: TemplateData,
  {
    partNames,
    namedConditions,
    conditionValues,
    visitClauseSlot,
    inspection,
  }: DirectiveEvaluationOptions,
): Promise<{
  buffer: Buffer;
  expandedValues: Record<string, RichPatchValue>;
  structureErrors: TemplateStructureError[];
} | null> => {
  const parts = (
    await Promise.all(
      partNames.map(async (path) => {
        const entry = zip.entry(path);
        if (!entry) {
          return undefined;
        }
        return { path, xml: await entry.text() };
      }),
    )
  ).filter((part): part is { path: string; xml: string } => part !== undefined);
  if (!parts.some(({ xml }) => HAS_BLOCK_DIRECTIVES_RE.test(xml))) {
    return null;
  }

  const expandedValues = flattenTemplateData(templateData);
  const structureErrors: TemplateStructureError[] = [];
  const inlineData =
    conditionValues && Object.keys(conditionValues).length > 0
      ? { ...templateData, ...conditionValues }
      : templateData;
  const paragraphOffsets: Record<ParagraphSource, number> = {
    body: 0,
    footer: 0,
    header: 0,
  };
  const numberingXml = (await zip.entry("word/numbering.xml")?.text()) ?? null;
  const validNumIds = collectValidNumIds(numberingXml);
  const processingContext = createDirectiveProcessingContext();
  processingContext.scopeInlineText = inspection?.scopeInlineText;
  processingContext.clauseScopeMode =
    visitClauseSlot === undefined ? "ignore" : "collect";

  for (const { path, xml } of parts) {
    const doc = slimdom.parseXmlDocument(xml);
    const source = templatePartSource(doc);
    const container = templatePartContainer(doc, source);
    if (!container) {
      continue;
    }

    const paragraphCount = container.getElementsByTagNameNS(W_NS, "p").length;
    const paragraphOffset = paragraphOffsets[source];
    Object.defineProperty(paragraphOffsets, source, {
      value: paragraphOffset + paragraphCount,
    });
    const prepared = inspection?.prepare(container);
    // oxlint-disable-next-line no-failure-as-empty/no-failure-as-empty -- inspection.prepare records markerError for the caller before this early stop
    if (prepared !== undefined && Result.isError(prepared)) {
      return null;
    }
    if (!HAS_BLOCK_DIRECTIVES_RE.test(xml)) {
      if (visitClauseSlot) {
        visitClauseSlots(container, processingContext, visitClauseSlot);
      }
      inspection?.inspect(container, processingContext.inlineDataByParagraph);
      continue;
    }

    const { patchValues, errors } = processBlockDirectives(
      container,
      templateData,
      { conditionValues, namedConditions, processingContext },
    );
    Object.defineProperties(
      expandedValues,
      Object.getOwnPropertyDescriptors(patchValues),
    );
    const inlineErrors = processInlineConditions(
      container,
      inlineData,
      namedConditions,
      { processingContext },
    );
    for (const error of [...errors, ...inlineErrors]) {
      structureErrors.push({
        ...error,
        paragraphIndex: error.paragraphIndex + paragraphOffset,
        source,
      });
    }

    // Clause slots render where the evaluator kept them: a pruned branch drops
    // its marker, and a loop iteration renders the clause under its bindings.
    if (visitClauseSlot) {
      visitClauseSlots(container, processingContext, visitClauseSlot);
    }

    inspection?.inspect(container, processingContext.inlineDataByParagraph);

    if (container.getElementsByTagNameNS(W_NS, "numPr").length > 0) {
      pruneDanglingNumPr(container, validNumIds);
    }
    zip.set(path, slimdom.serializeToWellFormedString(doc));
  }

  const modifiedBuf = Buffer.from(await zip.generate({ compression: "store" }));

  return {
    buffer: Buffer.from(modifiedBuf),
    expandedValues,
    structureErrors,
  };
};

type FillTemplateOptions = {
  namedConditions: NamedCondition[];
  /** Renders a clause slot inside a loop iteration ({@link ClauseSlotVisitor}). */
  clauseSlots?: ClauseSlotVisitor | undefined;
};

/** The clause slots and value markers a fill renders. */
export type RenderedTemplateMarkers = {
  clauseSlots: ClauseSlotOccurrence[];
  /** The template's own value markers (clause bodies are rendered by their
   *  slots, see `renderedClauseFieldMarkers`). */
  fields: RenderedFieldOccurrence[];
};

/**
 * Every clause marker and value marker the fill renders for `values`, each
 * with its loop scope, from the same directive pass {@link fillTemplate} runs:
 * a marker in a pruned branch is absent and a marker in a loop appears once
 * per iteration.
 */
export const renderedTemplateMarkers = async (
  template: ScannedFile,
  values: TemplateData,
  namedConditions: NamedCondition[],
): Promise<Result<RenderedTemplateMarkers, HandlerError<422>>> => {
  const rendered: RenderedTemplateMarkers = { clauseSlots: [], fields: [] };
  const collect: ClauseSlotVisitor = (occurrence) => {
    rendered.clauseSlots.push(occurrence);
    return undefined;
  };
  const zip = await loadDocx(Buffer.from(template.bytes));
  const partNames = await templateContentPartPaths(zip);
  const authoredTexts = await Promise.all(
    partNames.map(async (path) => {
      const xml = await zip.entry(path)?.text();
      if (xml === undefined) {
        return "";
      }
      const doc = slimdom.parseXmlDocument(xml);
      return [...doc.getElementsByTagNameNS(W_NS, "p")]
        .map(paragraphSpanText)
        .join("\n");
    }),
  );
  const table = createFieldMarkerTable(authoredTexts);
  let markerError: HandlerError<422> | undefined;
  const inspection: DirectivePassInspection = {
    scopeInlineText: (options) => scopeInlineFieldTokens(table, options),
    prepare: (container) => {
      const swapped = swapFieldMarkersForTokens(
        locateFieldMarkers(container).fieldMarkers,
        table,
      );
      if (Result.isError(swapped)) {
        markerError = swapped.error;
      }
      return swapped;
    },
    inspect: (container, loopScopes) => {
      if (markerError === undefined) {
        collectRenderedFieldTokens(
          container,
          loopScopes,
          table,
          rendered.fields,
        );
      }
    },
  };
  const evaluated = await preProcessTemplateDirectives(zip, values, {
    partNames,
    namedConditions: namedConditions.length > 0 ? namedConditions : undefined,
    conditionValues: readConditionRawValues(values),
    inspection,
    visitClauseSlot: collect,
  });
  if (markerError !== undefined) {
    return Result.err(markerError);
  }
  if (evaluated !== null) {
    return Result.ok(rendered);
  }
  // No part carries a directive: every marker renders at document scope.
  for (const path of partNames) {
    const xml = await zip.entry(path)?.text();
    if (xml === undefined) {
      continue;
    }
    const doc = slimdom.parseXmlDocument(xml);
    const container = templatePartContainer(doc, templatePartSource(doc));
    if (container) {
      const prepared = inspection.prepare(container);
      if (Result.isError(prepared)) {
        return prepared;
      }
      inspection.inspect(container, new Map());
      visitClauseSlots(container, createDirectiveProcessingContext(), collect);
    }
  }
  return Result.ok(rendered);
};

/** Clause occurrence preparation uses the same rendering inspection as the
 * required-fields gate. */
export const renderedClauseSlotOccurrences = async (
  template: ScannedFile,
  values: TemplateData,
  namedConditions: NamedCondition[],
): Promise<Result<ClauseSlotOccurrence[], HandlerError<422>>> =>
  (await renderedTemplateMarkers(template, values, namedConditions)).map(
    ({ clauseSlots }) => clauseSlots,
  );

/** Fills a scanned template; the filled document comes back as a derived
 *  `ScannedFile`, so it can be read again without a second scan. */
export type FillTemplateResult = {
  file: ScannedFile;
  unmatchedPlaceholders: string[];
  unusedValues: string[];
  structureErrors: TemplateStructureError[];
};

export const fillTemplate = async (
  template: ScannedFile,
  values: PatchValues | TemplateData,
  options?: FillTemplateOptions,
): Promise<FillTemplateResult> => {
  let data: Buffer = Buffer.from(template.bytes);

  // Open ZIP once for manifest + block-directive checks
  const zip = await loadDocx(data);
  let partNames = await templateContentPartPaths(zip);

  // A boolean condition-field IS a named condition (addressed by its path), so
  // synthesize both shapes into one list the evaluator resolves bare names
  // against; `{% if field_path %}` then resolves the field's rule. The
  // conditions come from the markers, like every other field configuration.
  const synthesized =
    options?.namedConditions ??
    manifestNamedConditions(deriveManifest(await discoverTemplate(template)));
  const namedConditions = synthesized.length > 0 ? synthesized : undefined;

  let effectiveValues: PatchValues;
  let structureErrors: TemplateStructureError[] = [];

  // Template data first: a flat map of strings satisfies BOTH predicates, and
  // taking the patch-values path for it skipped block-directive processing
  // altogether, leaving every `{% if %}` and `{% for %}` tag in the delivered
  // document as literal text. The directive pass returns null when the
  // document carries no directive, so a document that has none reaches the
  // same flattened values either way.
  if (isTemplateData(values)) {
    // Raw (pre-format) values stashed by the fill pipeline so a date field that
    // is both display-formatted and referenced by a `{% if %}` compares against
    // its ISO value, not the localized string (see CONDITION_RAW_VALUES). On a
    // plain map (no overlay) this is undefined and evaluation uses `values` as
    // before.
    const conditionValues = readConditionRawValues(values);
    // Checks for block directives internally; returns null
    // when none are found
    const result = await preProcessTemplateDirectives(zip, values, {
      partNames,
      namedConditions,
      conditionValues,
      visitClauseSlot: options?.clauseSlots,
    });

    if (result) {
      data = result.buffer;
      // A conditional can remove a section break and its story references.
      partNames = await templateContentPartPaths(zip);
      effectiveValues = result.expandedValues;
      structureErrors = result.structureErrors;
    } else {
      // No block directives; flatten nested objects into
      // dot-separated patch keys
      effectiveValues = flattenTemplateData(values);
    }
  } else if (isPatchValues(values)) {
    effectiveValues = values;
  } else {
    panic("fillTemplate received values outside the supported data model");
  }

  // Resolve clause cross-references / numbering across the body and every
  // header/footer part — the same shared template-content parts used by value
  // replacement and placeholder discovery — after
  // conditional removal, so clauses dropped by a {% if %} are not numbered and
  // references to them stay unresolved. Numbering shares one counter space and
  // `@ref` must resolve across parts, so this is two-phase over a parsed DOM
  // (split-run aware): assignNumbersInDoc over each part threading one shared
  // `numbers` map (body first so document order drives the count), then
  // resolveRefsInDoc over each part with the full map. Operating on the DOM
  // (paragraph span text) rather than the raw string lets a `num()`/`ref()`
  // that Word split across runs be seen and rewritten, the same way the
  // placeholder pipeline handles split markers.
  const numberingDocs = new Map<string, slimdom.Document>();
  const numbers = new Map<string, number>();

  for (const partName of partNames) {
    const entry = zip.entry(partName);
    if (!entry) {
      continue;
    }
    const partXml = await entry.text();
    // Split-safe pre-filter: skip DOM parsing only for parts that cannot hold a
    // numbering marker even across runs (a contiguous test would miss a marker
    // Word split between runs — the exact case this pass exists to handle).
    if (!mightContainNumberingMarkers(partXml)) {
      continue;
    }
    numberingDocs.set(partName, slimdom.parseXmlDocument(partXml));
  }

  if (numberingDocs.size > 0) {
    for (const doc of numberingDocs.values()) {
      assignNumbersInDoc(doc, numbers);
    }
    for (const [partName, doc] of numberingDocs) {
      resolveRefsInDoc(doc, numbers);
      zip.set(partName, slimdom.serializeToWellFormedString(doc));
    }
    data = Buffer.from(
      Buffer.from(await zip.generate({ compression: "store" })),
    );
  }

  // Discover what the template actually contains
  const discovered = await discoverPlaceholders(data);
  const templateNames = new Set(discovered.map((p) => p.name));
  // For unused-value detection, compare against the original
  // user-supplied keys (not the expanded __each_ keys)
  const originalKeys = new Set(Object.keys(values));
  const unusedValues = [...originalKeys].filter(
    (name) =>
      !templateNames.has(name) &&
      // Don't report array/object/boolean values as unused;
      // they're consumed by block directives
      isPatchableValue(values[name]),
  );

  // A template authored before the configuration moved into the markers can
  // still carry the old custom XML manifest; a filled document must not take
  // template metadata out of the workspace with it.
  const filled = await stripManifest(
    await fillTemplateWithValues(zip, effectiveValues, partNames),
  );

  // Inspect the delivered content, including rich clause patches inserted
  // after the original template discovery and surviving conditional removal.
  const unmatchedPlaceholders = [
    ...new Set((await discoverPlaceholders(filled)).map(({ name }) => name)),
  ];

  return {
    file: derivedScannedFile(template, filled),
    unmatchedPlaceholders,
    unusedValues,
    structureErrors,
  };
};

/** Check if a value is a simple patchable value (string or RichPatchValue). */
const isPatchableValue = (value: TemplateDataValue | undefined): boolean => {
  if (value === undefined) {
    return false;
  }
  if (typeof value === "string") {
    return true;
  }
  if (
    typeof value === "object" &&
    !Array.isArray(value) &&
    "paragraphs" in value
  ) {
    return true;
  }
  return false;
};

type FilledDocumentOptions = Omit<
  Extract<Parameters<typeof prepareAuthoredDocument>[0], { scopedDb: unknown }>,
  "document" | "kind"
> & {
  file: ScannedFile;
};

export const prepareFilledDocument = async ({
  file,
  ...options
}: FilledDocumentOptions) => {
  const authored = await prepareAuthoredDocument({
    ...options,
    kind: "template",
    document: file.bytes,
  });
  if (Result.isError(authored)) {
    return Result.err(authored.error);
  }
  return Result.ok(
    authored.value === file.bytes
      ? file
      : derivedScannedFile(file, authored.value),
  );
};
