import { panic } from "better-result";
import type { Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import { provisionReferenceSchema } from "@stll/legal-ast/provision-reference";
import { READER_TEXT_FIELDS } from "@stll/legal-ast/reader-text-fields";
import { assertProperty } from "@stll/property-testing";

import {
  decodeProvisionSelectionWire,
  encodeProvisionSelectionWire,
} from "./provision-path-schema";
import type { ProvisionSelectionData } from "./provision-path-schema";
import {
  captureReferenceCoordinateSnapshot,
  createDecisionReferenceBlob,
  decisionReferenceBlobSchema,
  decodeDecisionReferenceBlob,
  encodeDecisionReferenceBlob,
} from "./reference-blob";
import type {
  DecisionReferenceBlob,
  ReferenceBlobInput,
  ReferenceCoordinatePiece,
  ReferenceIdentity,
  ReferenceOccurrence,
  ReferenceSpan,
  ReferenceTarget,
} from "./reference-blob";

const valueOf = <T>(result: Result<T, unknown>): T =>
  result.isOk()
    ? result.value
    : panic("Generated reference model must be valid");
const at = <T>(values: readonly T[], index: number): T =>
  values.at(index) ?? panic("Generated reference index must exist");

// These are logical reference choices, not arbitrary serialized objects repaired
// until accepted. Every generated piece contains positive references and an
// earlier same-piece antecedent; table layout is chosen independently below.
const pieceArbitrary = fc.record({
  field: fc.constantFrom(...READER_TEXT_FIELDS),
  prefix: fc
    .array(fc.constantFrom("ě", "😀", "e\u0301", "\ud800", "\u00a0"), {
      minLength: 0,
      maxLength: 4,
    })
    .map((parts) => parts.join("")),
  section: fc.integer({ min: 1, max: 200 }),
  unit: fc.constantFrom("section", "article"),
  subsection: fc.option(fc.integer({ min: 1, max: 4 }).map(String), {
    nil: null,
  }),
  sentence: fc.option(fc.integer({ min: 1, max: 3 }).map(String), {
    nil: null,
  }),
  openEnded: fc.boolean(),
  targetCount: fc.integer({ min: 1, max: 3 }),
  direct: fc.constantFrom("number", "alias", "title"),
  inherited: fc.constantFrom("definition", "carry-over"),
  version: fc.constantFrom(
    "not_stated",
    "unavailable",
    "stated_date",
    "stated_version",
  ),
  extra: fc.constantFrom("ambiguous", "unresolved", "instrument", "decision"),
  reverseCandidates: fc.boolean(),
  includeNonReference: fc.boolean(),
});
const modelArbitrary = fc.record({
  salt: fc.integer({ min: 1, max: 9999 }),
  decisionDate: fc.constantFrom(null, "2005-01-01", "2015-01-01"),
  caseNumberType: fc.constantFrom(...DECISION_PRIMARY_REFERENCE_TYPES),
  normalizerRevision: fc.integer({ min: 1, max: 4 }),
  displayRevision: fc.integer({ min: 1, max: 4 }),
  pieces: fc.array(pieceArbitrary, { minLength: 1, maxLength: 3 }),
  unavailableTail: fc.boolean(),
});
type Model =
  typeof modelArbitrary extends fc.Arbitrary<infer Value> ? Value : never;
type ExpectedTarget = {
  kind: ReferenceTarget["kind"];
  identity: ReferenceTarget["identity"]["type"];
  names: string[];
  selectedName: string | null;
  printedName: string | null;
  selection: ProvisionSelectionData | null;
  binding: ReferenceTarget["binding"]["type"];
  bindingQuotes: string[];
  antecedent: { occurrence: number; target: number } | null;
  versionQuotes: string[];
  version: ReferenceTarget["appliedVersion"]["type"];
  placement: ReferenceTarget["placement"]["type"];
};
type ExpectedOccurrence = {
  piece: number;
  start: number;
  end: number;
  text: string;
  tokens: string[];
  recognition: ReferenceOccurrence["recognition"]["type"];
  targets: ExpectedTarget[];
};

const assemble = (model: Model) => {
  const strings: string[] = [];
  const stringRefs = new Map<string, number>();
  const string = (text: string): number => {
    const found = stringRefs.get(text);
    if (found !== undefined) {
      return found;
    }
    const ref = strings.length;
    strings.push(text);
    stringRefs.set(text, ref);
    return ref;
  };
  const spans: ReferenceSpan[] = [];
  const spanRefs = new Map<string, number>();
  const span = (piece: number, start: number, text: string): number => {
    const key = JSON.stringify([piece, start, start + text.length]);
    const found = spanRefs.get(key);
    if (found !== undefined) {
      return found;
    }
    const ref = spans.length;
    spans.push([piece, start, start + text.length, string(text)]);
    spanRefs.set(key, ref);
    return ref;
  };
  const identities: ReferenceIdentity[] = [];
  const identityRefs = new Map<string, number>();
  const instrument = (name: string, namespace = "CZE"): number => {
    const key = JSON.stringify([namespace, name]);
    const found = identityRefs.get(key);
    if (found !== undefined) {
      return found;
    }
    const ref = identities.length;
    identities.push({
      type: "instrument",
      namespace: string(namespace),
      identifier: string(name),
    });
    identityRefs.set(key, ref);
    return ref;
  };
  const pieces: ReferenceCoordinatePiece[] = [];
  const occurrences: ReferenceOccurrence[] = [];
  const expected: ExpectedOccurrence[] = [];
  const coverage: ReferenceBlobInput["coverage"] = [];
  const path = (value: ProvisionSelectionData): ReferenceTarget["path"] => ({
    type: "national",
    wire: string(valueOf(encodeProvisionSelectionWire(value))),
  });
  const unavailable = (): ReferenceTarget["binding"] => ({
    type: "unavailable",
    reason: "exporter-evidence-missing",
  });
  const noPlacement = (): ReferenceTarget["placement"] => ({
    type: "unavailable",
    reason: "token-evidence-missing",
  });
  for (const [pieceIndex, spec] of model.pieces.entries()) {
    const selection = (section: number): ProvisionSelectionData => ({
      unit: spec.unit,
      section,
      sectionSuffix: null,
      subsection: spec.subsection,
      letter: null,
      point: null,
      sentence: spec.sentence,
      openEnded: spec.openEnded,
    });
    const mark = spec.unit === "section" ? "§" : "čl.";
    const details = `${spec.subsection === null ? "" : ` odst. ${spec.subsection}`}${spec.sentence === null ? "" : ` věta ${spec.sentence}`}${spec.openEnded ? " a násl." : ""}`;
    let body = `${spec.prefix} `;
    const append = (text: string) => {
      const start = body.length;
      body += `${text}\n`;
      const mention = span(pieceIndex, start, text);
      const lexical = [...text.matchAll(/\S+/gu)];
      const tokens = lexical.map((token) =>
        span(pieceIndex, start + token.index, token[0]),
      );
      const occurrence: ReferenceOccurrence = {
        mention: [mention],
        tokens,
        targets: [],
        recognition: { type: "reference" },
        expansion: { type: "complete" },
      };
      const meaning: ExpectedOccurrence = {
        piece: pieceIndex,
        start,
        end: start + text.length,
        text,
        tokens: lexical.map((token) => token[0]),
        recognition: "reference",
        targets: [],
      };
      const ordinal = occurrences.length;
      occurrences.push(occurrence);
      expected.push(meaning);
      const evidence = (printed: string) => {
        const offset = text.indexOf(printed);
        if (offset === -1) {
          return panic("Printed evidence must occur in the generated text");
        }
        return span(pieceIndex, start + offset, printed);
      };
      return { occurrence, meaning, ordinal, evidence };
    };
    const name = `${model.salt + pieceIndex}/2000 Sb.`;
    const alternate = `${model.salt + pieceIndex}/2010 Sb.`;
    const work = instrument(name);
    const other = instrument(alternate);
    let suffix = "";
    if (spec.version === "stated_date") {
      suffix = " od 2001-01-01";
    } else if (spec.version === "stated_version") {
      suffix = " ve znění 1/2001 Sb.";
    }
    const sections = Array.from(
      { length: spec.targetCount },
      (_, index) => spec.section + index,
    );
    const first = append(
      `${mark} ${sections.join(" a ")}${details} zákona ${name}${suffix}`,
    );
    const actEvidence = first.evidence(name);
    let version: ReferenceTarget["appliedVersion"];
    if (spec.version === "stated_date") {
      version = {
        type: "stated_date",
        date: "2001-01-01",
        relation: "from",
        evidenceSpanRefs: [first.evidence("2001-01-01")],
      };
    } else if (spec.version === "stated_version") {
      version = {
        type: "stated_version",
        amendmentWorkIdentifier: string("1/2001 Sb."),
        evidenceSpanRefs: [first.evidence("1/2001 Sb.")],
      };
    } else if (spec.version === "unavailable") {
      version = { type: "unavailable", reason: "not-extracted" };
    } else {
      version = { type: "not_stated" };
    }
    const versionQuotes: string[] = [];
    if (spec.version === "stated_date") {
      versionQuotes.push("2001-01-01");
    } else if (spec.version === "stated_version") {
      versionQuotes.push("1/2001 Sb.");
    }
    for (const [position, section] of sections.entries()) {
      const selected = selection(section);
      const placement: ReferenceTarget["placement"] =
        position === 0
          ? { type: "exact", tokenRefs: [1] }
          : { type: "shared", tokenRefs: [0] };
      first.occurrence.targets.push({
        kind: "provision",
        identity: { type: "determined", ref: work },
        path: path(selected),
        binding: { type: spec.direct, spanRefs: [actEvidence] },
        appliedVersion: version,
        placement,
      });
      first.meaning.targets.push({
        kind: "provision",
        identity: "determined",
        names: [name],
        selectedName: name,
        printedName: null,
        selection: selected,
        binding: spec.direct,
        bindingQuotes: [name],
        antecedent: null,
        versionQuotes: [...versionQuotes],
        version: spec.version,
        placement: position === 0 ? "exact" : "shared",
      });
    }
    const second = append(
      `${mark} ${spec.section + 10}${details} téhož zákona`,
    );
    const secondSelection = selection(spec.section + 10);
    second.occurrence.targets.push({
      kind: "provision",
      identity: { type: "determined", ref: work },
      path: path(secondSelection),
      binding: {
        type: spec.inherited,
        spanRefs: [actEvidence],
        antecedent: { occurrence: first.ordinal, target: 0 },
      },
      appliedVersion: { type: "not_stated" },
      placement: noPlacement(),
    });
    second.meaning.targets.push({
      kind: "provision",
      identity: "determined",
      names: [name],
      selectedName: name,
      printedName: null,
      selection: secondSelection,
      binding: spec.inherited,
      bindingQuotes: [name],
      antecedent: { occurrence: first.ordinal, target: 0 },
      versionQuotes: [],
      version: "not_stated",
      placement: "unavailable",
    });

    const printedName = "občanského zákoníku";
    const dated = append(
      `${mark} ${spec.section + 20}${details} ${printedName}`,
    );
    const candidates = [
      { ref: work, citedFrom: "2000-01-01", citedUntil: "2010-01-01" },
      { ref: other, citedFrom: "2010-01-01", citedUntil: "2020-01-01" },
    ];
    const names = [name, alternate];
    if (spec.reverseCandidates) {
      candidates.reverse();
      names.reverse();
    }
    const datedSelection = selection(spec.section + 20);
    const windowBase = {
      printedName: string(printedName),
      printedSpanRefs: [dated.evidence(printedName)],
      candidates,
    };
    let dateIdentity: ReferenceTarget["identity"];
    let selectedName: string | null = null;
    if (model.decisionDate === null) {
      dateIdentity = {
        type: "date-window",
        ...windowBase,
        manner: null,
        selection: { type: "unselected" },
      };
    } else {
      const chronological = model.decisionDate === "2005-01-01" ? 0 : 1;
      const candidate = spec.reverseCandidates
        ? 1 - chronological
        : chronological;
      selectedName = model.decisionDate === "2005-01-01" ? name : alternate;
      dateIdentity = {
        type: "date-window",
        ...windowBase,
        manner: "window",
        selection: { type: "selected", candidate },
      };
    }
    dated.occurrence.targets.push({
      kind: "provision",
      identity: dateIdentity,
      path: path(datedSelection),
      binding: unavailable(),
      appliedVersion: { type: "unavailable", reason: "not-extracted" },
      placement: noPlacement(),
    });
    dated.meaning.targets.push({
      kind: "provision",
      identity: "date-window",
      names,
      selectedName,
      printedName,
      selection: datedSelection,
      binding: "unavailable",
      bindingQuotes: [],
      antecedent: null,
      versionQuotes: [],
      version: "unavailable",
      placement: "unavailable",
    });

    // EU selectors transform through their owner; quoted characters do not.
    const rawEuReference = {
      unit: "article",
      section: spec.section,
      sectionSuffix: null,
      subsection: spec.subsection,
      letter: "e\u0301",
      point: null,
      sentence: spec.sentence,
      openEnded: spec.openEnded,
    } satisfies Extract<ReferenceTarget["path"], { type: "eu" }>["reference"];
    const eu = append(`čl. ${spec.section} písm. e\u0301 nařízení 2016/679`);
    const euIdentity = instrument("32016R0679", "celex");
    eu.occurrence.targets.push({
      kind: "provision",
      identity: { type: "determined", ref: euIdentity },
      path: { type: "eu", version: 1, reference: rawEuReference },
      binding: { type: "number", spanRefs: [eu.evidence("2016/679")] },
      appliedVersion: { type: "not_stated" },
      placement: noPlacement(),
    });
    eu.meaning.targets.push({
      kind: "provision",
      identity: "determined",
      names: ["32016R0679"],
      selectedName: "32016R0679",
      printedName: null,
      selection: v.parse(provisionReferenceSchema, rawEuReference),
      binding: "number",
      bindingQuotes: ["2016/679"],
      antecedent: null,
      versionQuotes: [],
      version: "not_stated",
      placement: "unavailable",
    });

    if (spec.extra === "decision") {
      const docket = `${model.salt} As ${pieceIndex + 1}/2026`;
      const current = append(`Rozsudek ${docket}`);
      const ref = identities.length;
      identities.push({
        type: "decision",
        namespace: string("cz-docket"),
        identifier: string(docket),
        court: string("Nejvyšší správní soud"),
        docket: string(docket),
        date: model.decisionDate,
      });
      current.occurrence.targets.push({
        kind: "decision",
        identity: { type: "determined", ref },
        path: { type: "none" },
        binding: {
          type: "decision-identity",
          courtSpanRefs: [],
          docketSpanRefs: [current.evidence(docket)],
          dateSpanRefs: [],
        },
        appliedVersion: { type: "not_stated" },
        placement: noPlacement(),
      });
      current.meaning.targets.push({
        kind: "decision",
        identity: "determined",
        names: [docket],
        selectedName: docket,
        printedName: null,
        selection: null,
        binding: "decision-identity",
        bindingQuotes: [docket],
        antecedent: null,
        versionQuotes: [],
        version: "not_stated",
        placement: "unavailable",
      });
    } else {
      const current = append(
        spec.extra === "instrument"
          ? `zákona ${name}`
          : `${mark} ${spec.section + 30}${details} neurčitého zákona`,
      );
      let identity: ReferenceTarget["identity"];
      let expectedNames: string[];
      if (spec.extra === "ambiguous") {
        identity = {
          type: "ambiguous",
          candidateRefs: [work, other],
          reason: "ambiguous-title",
          evidenceSpanRefs: [current.evidence("neurčitého zákona")],
        };
        expectedNames = [name, alternate];
      } else if (spec.extra === "unresolved") {
        identity = {
          type: "undetermined",
          reason: "grammar-unresolved",
          printedSpanRefs: [current.evidence("neurčitého zákona")],
        };
        expectedNames = [];
      } else {
        identity = { type: "determined", ref: work };
        expectedNames = [name];
      }
      const kind = spec.extra === "instrument" ? "instrument" : "provision";
      const extraSelection =
        kind === "provision" ? selection(spec.section + 30) : null;
      current.occurrence.targets.push({
        kind,
        identity,
        path: extraSelection === null ? { type: "none" } : path(extraSelection),
        binding: unavailable(),
        appliedVersion: { type: "not_stated" },
        placement: noPlacement(),
      });
      current.meaning.targets.push({
        kind,
        identity: identity.type,
        names: expectedNames,
        selectedName: spec.extra === "instrument" ? name : null,
        printedName: null,
        selection: extraSelection,
        binding: "unavailable",
        bindingQuotes: [],
        antecedent: null,
        versionQuotes: [],
        version: "not_stated",
        placement: "unavailable",
      });
    }
    if (spec.includeNonReference) {
      const label = append("1. Odůvodnění");
      label.occurrence.targets = [];
      label.occurrence.recognition = {
        type: "not-a-reference",
        reason: "structural-label",
        ruleId: string("numbered-heading"),
        evidenceSpanRefs: label.occurrence.mention,
      };
      label.meaning.recognition = "not-a-reference";
    }
    const pieceId = `piece-${model.salt}-${pieceIndex}`;
    string(pieceId);
    pieces.push({ field: spec.field, pieceId, text: body });
    coverage.push({ type: "scanned" });
  }
  if (model.unavailableTail) {
    const pieceId = `unavailable-${model.salt}`;
    string(pieceId);
    pieces.push({ field: "body", pieceId, text: "Nepřečtený oddíl." });
    coverage.push({ type: "unavailable", reason: "extraction-failed" });
  }
  const coordinates = valueOf(
    captureReferenceCoordinateSnapshot({
      normalizerRevision: model.normalizerRevision,
      displayRevision: model.displayRevision,
      context: {
        decisionDate: model.decisionDate,
        caseNumberType: model.caseNumberType,
      },
      pieces,
    }),
  );
  const input: ReferenceBlobInput = {
    identity: {
      decisionId: `decision-${model.salt}`,
      sourceId: "source-e\u0301",
      country: "CZE",
      language: "cs",
      context: coordinates.context,
      content: { type: "served-input", sha256: "1".repeat(64) },
      extraction: { revision: "property/1", codeFingerprint: "2".repeat(64) },
      provenance: { type: "unavailable" },
    },
    coordinates,
    scope: "piece-local",
    strings,
    spans,
    identities,
    occurrences,
    coverage,
  };
  return { input, expected };
};

type Layout = { strings: number[]; identities: number[]; spans: number[] };
const rearrange = (
  input: ReferenceBlobInput,
  layout: Layout,
): ReferenceBlobInput => {
  const inverse = (order: number[]) => {
    const result = new Map<number, number>();
    for (const [next, previous] of order.entries()) {
      result.set(previous, next);
    }
    return (previous: number) =>
      result.get(previous) ??
      panic("Permutation must retain every table entry");
  };
  const string = inverse(layout.strings);
  const identity = inverse(layout.identities);
  const span = inverse(layout.spans);
  const fragments = (refs: number[]) => refs.map(span);
  const targetIdentity = (
    value: ReferenceTarget["identity"],
  ): ReferenceTarget["identity"] => {
    switch (value.type) {
      case "determined":
        return { type: "determined", ref: identity(value.ref) };
      case "ambiguous":
        return {
          ...value,
          candidateRefs: value.candidateRefs.map(identity),
          evidenceSpanRefs: fragments(value.evidenceSpanRefs),
        };
      case "date-window":
        return {
          ...value,
          printedName: string(value.printedName),
          printedSpanRefs: fragments(value.printedSpanRefs),
          candidates: value.candidates.map((candidate) => ({
            ...candidate,
            ref: identity(candidate.ref),
          })),
        };
      case "undetermined":
        return { ...value, printedSpanRefs: fragments(value.printedSpanRefs) };
      default:
        value satisfies never;
        return panic("Unhandled generated target identity");
    }
  };
  const binding = (
    value: ReferenceTarget["binding"],
  ): ReferenceTarget["binding"] => {
    switch (value.type) {
      case "unavailable":
        return value;
      case "decision-identity":
        return {
          ...value,
          courtSpanRefs: fragments(value.courtSpanRefs),
          docketSpanRefs: fragments(value.docketSpanRefs),
          dateSpanRefs: fragments(value.dateSpanRefs),
        };
      case "number":
      case "alias":
      case "title":
      case "definition":
      case "carry-over":
        return { ...value, spanRefs: fragments(value.spanRefs) };
      default:
        value satisfies never;
        return panic("Unhandled generated binding");
    }
  };
  type Statement = Extract<
    ReferenceTarget["appliedVersion"],
    { type: "stated_date" | "stated_version" }
  >;
  const statement = (value: Statement): Statement =>
    value.type === "stated_date"
      ? { ...value, evidenceSpanRefs: fragments(value.evidenceSpanRefs) }
      : {
          ...value,
          amendmentWorkIdentifier: string(value.amendmentWorkIdentifier),
          evidenceSpanRefs: fragments(value.evidenceSpanRefs),
        };
  const version = (
    value: ReferenceTarget["appliedVersion"],
  ): ReferenceTarget["appliedVersion"] => {
    switch (value.type) {
      case "not_stated":
      case "unavailable":
        return value;
      case "stated_date":
      case "stated_version":
        return statement(value);
      case "ambiguous_statements":
        return {
          type: "ambiguous_statements",
          statements: value.statements.map(statement),
        };
      default:
        value satisfies never;
        return panic("Unhandled generated temporal evidence");
    }
  };
  const path = (value: ReferenceTarget["path"]): ReferenceTarget["path"] => {
    switch (value.type) {
      case "none":
      case "eu":
        return value;
      case "national":
        return { type: "national", wire: string(value.wire) };
      case "unsupported":
        return { ...value, printedSpanRefs: fragments(value.printedSpanRefs) };
      default:
        value satisfies never;
        return panic("Unhandled generated path");
    }
  };
  const recognition = (
    value: ReferenceOccurrence["recognition"],
  ): ReferenceOccurrence["recognition"] => {
    switch (value.type) {
      case "reference":
        return value;
      case "not-a-reference":
        return {
          ...value,
          ruleId: string(value.ruleId),
          evidenceSpanRefs: fragments(value.evidenceSpanRefs),
        };
      case "undeterminable":
        return {
          ...value,
          evidenceSpanRefs: fragments(value.evidenceSpanRefs),
        };
      case "unsupported":
        return { ...value, printedSpanRefs: fragments(value.printedSpanRefs) };
      default:
        value satisfies never;
        return panic("Unhandled generated recognition");
    }
  };
  return {
    ...input,
    strings: layout.strings.map((ref) => at(input.strings, ref)),
    identities: layout.identities.map((ref): ReferenceIdentity => {
      const value = at(input.identities, ref);
      if (value.type === "instrument") {
        return {
          type: "instrument",
          namespace: string(value.namespace),
          identifier: string(value.identifier),
        };
      }
      return {
        type: "decision",
        namespace: string(value.namespace),
        identifier: string(value.identifier),
        court: value.court === null ? null : string(value.court),
        docket: value.docket === null ? null : string(value.docket),
        date: value.date,
      };
    }),
    spans: layout.spans.map((ref): ReferenceSpan => {
      const value = at(input.spans, ref);
      return [value[0], value[1], value[2], string(value[3])];
    }),
    occurrences: input.occurrences.map((occurrence) => ({
      mention: fragments(occurrence.mention),
      tokens: fragments(occurrence.tokens),
      recognition: recognition(occurrence.recognition),
      expansion: occurrence.expansion,
      targets: occurrence.targets.map((target) => ({
        kind: target.kind,
        identity: targetIdentity(target.identity),
        path: path(target.path),
        binding: binding(target.binding),
        appliedVersion: version(target.appliedVersion),
        placement: target.placement,
      })),
    })),
  };
};

// Read semantic values through the public owner's decoded selections, never by
// interpreting national envelopes or comparing only two serialized wrappers.
const semanticOccurrences = (
  blob: DecisionReferenceBlob,
): ExpectedOccurrence[] => {
  const string = (ref: number) => at(blob.strings, ref);
  const identity = (ref: number) => string(at(blob.identities, ref).identifier);
  const span = (ref: number) => at(blob.spans, ref);
  const semanticSelection = (
    path: ReferenceTarget["path"],
  ): ProvisionSelectionData | null => {
    if (path.type === "national") {
      return valueOf(decodeProvisionSelectionWire(string(path.wire)));
    }
    if (path.type === "eu") {
      return path.reference;
    }
    return null;
  };
  return blob.occurrences.map((occurrence) => {
    const mention = span(at(occurrence.mention, 0));
    return {
      piece: mention[0],
      start: mention[1],
      end: mention[2],
      text: string(mention[3]),
      tokens: occurrence.tokens.map((ref) => string(span(ref)[3])),
      recognition: occurrence.recognition.type,
      targets: occurrence.targets.map((target): ExpectedTarget => {
        let names: string[];
        let selectedName: string | null = null;
        let printedName: string | null = null;
        switch (target.identity.type) {
          case "determined":
            names = [identity(target.identity.ref)];
            selectedName = at(names, 0);
            break;
          case "ambiguous":
            names = target.identity.candidateRefs.map(identity);
            break;
          case "undetermined":
            names = [];
            break;
          case "date-window": {
            names = target.identity.candidates.map((candidate) =>
              identity(candidate.ref),
            );
            printedName = string(target.identity.printedName);
            if (target.identity.selection.type === "selected") {
              selectedName = identity(
                at(
                  target.identity.candidates,
                  target.identity.selection.candidate,
                ).ref,
              );
            }
            break;
          }
          default:
            target.identity satisfies never;
            return panic("Unhandled semantic target identity");
        }
        let bindingRefs: number[];
        let antecedent: ExpectedTarget["antecedent"] = null;
        if (target.binding.type === "unavailable") {
          bindingRefs = [];
        } else if (target.binding.type === "decision-identity") {
          bindingRefs = [
            ...target.binding.courtSpanRefs,
            ...target.binding.docketSpanRefs,
            ...target.binding.dateSpanRefs,
          ];
        } else {
          bindingRefs = target.binding.spanRefs;
          if (
            target.binding.type === "definition" ||
            target.binding.type === "carry-over"
          ) {
            antecedent = target.binding.antecedent;
          }
        }
        const version = target.appliedVersion;
        const statements =
          version.type === "ambiguous_statements"
            ? version.statements
            : [version];
        const versionRefs = statements.flatMap((statement) =>
          statement.type === "stated_date" ||
          statement.type === "stated_version"
            ? statement.evidenceSpanRefs
            : [],
        );
        return {
          kind: target.kind,
          identity: target.identity.type,
          names,
          selectedName,
          printedName,
          selection: semanticSelection(target.path),
          binding: target.binding.type,
          bindingQuotes: bindingRefs.map((ref) => string(span(ref)[3])),
          antecedent,
          versionQuotes: versionRefs.map((ref) => string(span(ref)[3])),
          version: target.appliedVersion.type,
          placement: target.placement.type,
        };
      }),
    };
  });
};

const permutation = (length: number) =>
  fc.shuffledSubarray(
    Array.from({ length }, (_, index) => index),
    { minLength: length, maxLength: length },
  );
const graphArbitrary = modelArbitrary.chain((model) => {
  const graph = assemble(model);
  return fc.record({
    graph: fc.constant(graph),
    layout: fc.record({
      strings: permutation(graph.input.strings.length),
      identities: permutation(graph.input.identities.length),
      spans: permutation(graph.input.spans.length),
    }),
  });
});

test("generated reference graphs preserve semantic content through anchored round trips and table permutations", async () => {
  await assertProperty(
    "generated reference graphs preserve semantic content through anchored round trips and table permutations",
    fc.asyncProperty(graphArbitrary, async ({ graph, layout }) => {
      const original = valueOf(
        await createDecisionReferenceBlob(structuredClone(graph.input)),
      );
      const permuted = valueOf(
        await createDecisionReferenceBlob(rearrange(graph.input, layout)),
      );
      const encoded = valueOf(await encodeDecisionReferenceBlob(original));
      const alternate = valueOf(await encodeDecisionReferenceBlob(permuted));
      expect(alternate.canonicalJson).toBe(encoded.canonicalJson);
      expect(alternate.blobSha256).toBe(encoded.blobSha256);
      const decoded = valueOf(
        await decodeDecisionReferenceBlob(
          encoded.canonicalJson,
          graph.input.coordinates,
        ),
      );
      expect(decoded.degradations).toEqual([]);
      expect(decoded.coordinateVerification).toBe(
        "anchored-coordinates-verified",
      );
      expect(decoded.model).toEqual(original);
      expect(decoded.originalJson).toBe(encoded.canonicalJson);
      const known = v.parse(decisionReferenceBlobSchema, decoded.model);
      const reencoded = valueOf(await encodeDecisionReferenceBlob(known));
      expect(reencoded.canonicalJson).toBe(encoded.canonicalJson);
      expect(reencoded.blobSha256).toBe(encoded.blobSha256);

      // Source-model witnesses are fixed BEFORE the writer is invoked. A writer
      // that drops references cannot make a vacuous encode/decode equality pass.
      const expectedTargets = graph.expected.reduce(
        (sum, occurrence) => sum + occurrence.targets.length,
        0,
      );
      expect(expectedTargets).toBeGreaterThan(0);
      expect(
        graph.expected.filter((item) => item.recognition === "reference")
          .length,
      ).toBeGreaterThan(0);
      expect(known.occurrences).toHaveLength(graph.expected.length);
      expect(
        known.occurrences.reduce(
          (sum, occurrence) => sum + occurrence.targets.length,
          0,
        ),
      ).toBe(expectedTargets);
      const sourceEu = graph.input.occurrences.flatMap((occurrence) =>
        occurrence.targets.flatMap((target) =>
          target.path.type === "eu" ? [target.path.reference] : [],
        ),
      );
      const storedEu = known.occurrences.flatMap((occurrence) =>
        occurrence.targets.flatMap((target) =>
          target.path.type === "eu" ? [target.path.reference] : [],
        ),
      );
      expect(sourceEu.length).toBeGreaterThan(0);
      expect(
        sourceEu.every((reference) => reference.letter === "e\u0301"),
      ).toBe(true);
      expect(storedEu.map((reference) => reference.letter)).toEqual(
        sourceEu.map(() => "é"),
      );
      expect(known.strings).toContain("e\u0301");
      expect(known.identity.sourceId).toBe("source-e\u0301");
      expect(semanticOccurrences(known)).toEqual(graph.expected);
      expect(known.identity).toEqual(graph.input.identity);
      expect(known.coverage).toEqual(graph.input.coverage);
      expect(
        known.pieces.map((piece) => ({
          field: piece.field,
          pieceId: at(known.strings, piece.id),
          utf16Length: piece.utf16Length,
        })),
      ).toEqual(
        graph.input.coordinates.pieces.map((piece) => ({
          field: piece.field,
          pieceId: piece.pieceId,
          utf16Length: piece.text.length,
        })),
      );
    }),
    { numRuns: 60 },
  );
});
