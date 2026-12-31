import { describe, expect, test } from "bun:test";

import {
  checkDocumentIdentitySources,
  missingRequiredSurfaces,
  REQUIRED_DOCUMENT_IDENTITY_SURFACES,
  undetectedBadgeRemovals,
} from "./document-identity-guard";

const OWNER = "packages/ui/src/components/document-identity-badge.tsx";
const fixture = (filename: string, source: string) =>
  new Map([
    [
      OWNER,
      "export const DocumentIdentityBadge = () => <span />; export const DocumentRailReference = () => <span />;",
    ],
    [filename, source],
  ]);

// These are synthetic renderers with the same JSX and row vocabulary as the
// producers. Removing a badge while retaining an unused import must fail.
const ROWS = {
  statute: `export const StatuteResults = ({ hits }: { hits: StatuteSearchHit[] }) => <ul>{hits.map(hit => <li><DocumentIdentityBadge identity={hit.identity} />{hit.title}</li>)}</ul>;`,
  decision: `export const ResultsTable = ({ rows }) => <TableRow>{rows.map(row => <TableCell><DocumentIdentityBadge identity={row.identity} />{row.caseNumber}</TableCell>)}</TableRow>;`,
  recents: `export const DocumentRecents = ({ items }) => <ul>{items.map(item => <li><DocumentIdentityBadge identity={item.identity} />{item.courtAbbreviation}</li>)}</ul>;`,
  rail: `export const StatuteRailIcon = ({ tab }: InspectorRailIconProps<StatuteViewPayload>) => <DocumentIdentityBadge identity={tab.payload.identity} />;`,
  railReference: `export const StatuteRailIcon = ({ tab }: InspectorRailIconProps<StatuteViewPayload>) => <DocumentRailReference identity={tab.payload.identity} />;`,
} as const;
const IMPORT =
  'import { DocumentIdentityBadge, DocumentRailReference } from "@stll/ui/document-identity-badge";\n';

describe("document identity ownership guard", () => {
  test.each(Object.entries(ROWS))(
    "discovers %s and rejects a hand-rolled identity even with an unused shared import",
    (_name, row) => {
      const filename = "apps/web/src/features/statutes/new-results.tsx";
      const good = checkDocumentIdentitySources(
        fixture(filename, IMPORT + row),
      );
      expect(good.surfaces).toHaveLength(1);
      expect(good.violations).toEqual([]);
      const mutated = row.replace(
        /<Document(?:IdentityBadge|RailReference)[^>]*\/>/u,
        '<span data-kind="statute">172/26</span>',
      );
      expect(mutated).not.toBe(row);
      const bad = checkDocumentIdentitySources(
        fixture(filename, IMPORT + mutated),
      );
      expect(bad.surfaces).toEqual(good.surfaces);
      expect(bad.violations).toEqual(good.surfaces);
    },
  );

  test.each([
    {
      kind: "statute",
      markup: "<span>{entry.statuteNumber}/{entry.statuteYear}</span>",
    },
    {
      kind: "decision",
      markup: "<CourtBadge abbreviation={entry.courtAbbreviation} />",
    },
  ])(
    "law-home recents reject a hand-rolled $kind badge in a local adapter",
    ({ kind, markup }) => {
      const filename = "apps/web/src/routes/law/-law-home/law-recent.tsx";
      const row = `export const LawRecent = ({ entries }) => <ul>{entries.map(entry => <li><LocalIdentity entry={entry} />{entry.title}</li>)}</ul>;`;
      const shared = `const LocalIdentity = ({ entry }) => entry.kind === "${kind}" ? <DocumentIdentityBadge identity={entry.identity} /> : null;`;
      const good = checkDocumentIdentitySources(
        fixture(filename, IMPORT + row + shared),
      );
      expect(good.surfaces).toEqual([`${filename}#LawRecent`]);
      expect(good.violations).toEqual([]);
      // Mutation: retain the local per-kind adapter and import, replace its shared badge.
      const handRolled = shared.replace(
        /<DocumentIdentityBadge[^>]*\/>/u,
        () => markup,
      );
      expect(handRolled).not.toBe(shared);
      const bad = checkDocumentIdentitySources(
        fixture(filename, IMPORT + row + handRolled),
      );
      expect(bad.surfaces).toEqual(good.surfaces);
      expect(bad.violations).toEqual(good.surfaces);
    },
  );

  test.each([
    `entry.kind === "decision" ? <DocumentIdentityBadge identity={entry.identity} /> : entry.kind === "statute" ? <DocumentIdentityBadge identity={entry.identity} /> : null`,
    `{ switch (entry.kind) { case "decision": return <DocumentIdentityBadge identity={entry.identity} />; case "statute": return <DocumentIdentityBadge identity={entry.identity} />; default: return null; } }`,
    `{ if (entry.kind === "decision") return <DocumentIdentityBadge identity={entry.identity} />; return <DocumentIdentityBadge identity={entry.identity} />; }`,
    `{ if (entry.kind === "decision") { return <DocumentIdentityBadge identity={entry.identity} />; } else { return <DocumentIdentityBadge identity={entry.identity} />; } }`,
  ])(
    "mixed-kind adapters require the shared badge in every identity branch",
    (body) => {
      const filename = "apps/web/src/routes/law/-law-home/mixed-recents.tsx";
      const row = `export const LawRecent = ({ entries }) => <ul>{entries.map(entry => <li><LocalIdentity entry={entry} />{entry.title}</li>)}</ul>;`;
      const shared = `const LocalIdentity = ({ entry }) => ${body};`;
      const good = checkDocumentIdentitySources(
        fixture(filename, IMPORT + row + shared),
      );
      expect(good.surfaces).toEqual([`${filename}#LawRecent`]);
      expect(good.violations).toEqual([]);
      // Keep the decision branch shared; replace only the second (statute) mark.
      const statuteStart = shared.lastIndexOf("<DocumentIdentityBadge");
      expect(statuteStart).toBeGreaterThan(
        shared.indexOf("<DocumentIdentityBadge"),
      );
      const mutated =
        shared.slice(0, statuteStart) +
        shared
          .slice(statuteStart)
          .replace(
            /<DocumentIdentityBadge[^>]*\/>/u,
            "<span>{entry.statuteNumber}/{entry.statuteYear}</span>",
          );
      expect(mutated).not.toBe(shared);
      const bad = checkDocumentIdentitySources(
        fixture(filename, IMPORT + row + mutated),
      );
      expect(bad.surfaces).toEqual(good.surfaces);
      expect(bad.violations).toEqual(good.surfaces);
    },
  );

  test("mixed-kind function adapters cannot hide an unshared identity behind a helper", () => {
    const filename = "apps/web/src/routes/law/-law-home/mixed-functions.tsx";
    const source = `${IMPORT}
      export const LawRecent = ({ entries }) => <ul>{entries.map(entry => <li><LocalIdentity entry={entry} />{entry.title}</li>)}</ul>;
      const LocalIdentity = ({ entry }) => entry.kind === "decision" ? decisionIdentity(entry) : statuteIdentity(entry);
      const decisionIdentity = entry => <DocumentIdentityBadge identity={entry.identity} />;
      const statuteIdentity = entry => <DocumentIdentityBadge identity={entry.identity} />;`;
    const good = checkDocumentIdentitySources(fixture(filename, source));
    expect(good.surfaces).toEqual([`${filename}#LawRecent`]);
    expect(good.violations).toEqual([]);
    const mutated = source.replace(
      "const statuteIdentity = entry => <DocumentIdentityBadge identity={entry.identity} />",
      "const statuteIdentity = entry => <span>{entry.statuteNumber}/{entry.statuteYear}</span>",
    );
    expect(mutated).not.toBe(source);
    const bad = checkDocumentIdentitySources(fixture(filename, mutated));
    expect(bad.surfaces).toEqual(good.surfaces);
    expect(bad.violations).toEqual(good.surfaces);
  });

  test("unrelated document references beside a generic table do not classify its rows", () => {
    const filename = "apps/web/src/routes/dev/playground.tsx";
    const source = `export const Playground = () => <main><TableRow><TableCell>Matter</TableCell></TableRow><Mention value={value} /></main>;
      const Mention = ({ value }) => value.type === "decision" ? <a>{value.title}</a> : null;`;
    const result = checkDocumentIdentitySources(fixture(filename, source));
    expect(result.surfaces).toEqual([]);
    expect(result.violations).toEqual([]);
  });

  test("a row of chat text with an inline decision chip is not a document row", () => {
    const chip = "apps/web/src/components/references/reference-chip.tsx";
    const filename = "apps/web/src/components/chat/subtask-list.tsx";
    const sources = fixture(
      filename,
      `import { ReferenceChip } from "@/components/references/reference-chip";
      export const SubtaskList = ({ tasks }) => <ul>{tasks.map(task => <li><Answer text={task.text} /></li>)}</ul>;
      const Answer = ({ text }) => <p><ReferenceChip reference={text.reference} /></p>;`,
    );
    sources.set(
      chip,
      `export const ReferenceChip = ({ reference }) => reference.type === "decision" ? <a>{reference.label}</a> : <span>{reference.label}</span>;`,
    );
    const result = checkDocumentIdentitySources(sources);
    expect(result.surfaces).toEqual([]);
    expect(result.violations).toEqual([]);
  });

  describe("a citation chip's card", () => {
    const filename = "apps/web/src/features/statutes/rows.tsx";
    const chip =
      "apps/web/src/components/references/inline-decision-citation.tsx";
    const badge = "<DocumentIdentityBadge identity={hit.identity} />";
    const violations = (body: string, imported = "InlineDecisionCitation") => {
      const sources = fixture(
        filename,
        `${IMPORT}import { ${imported} } from "@/components/references/inline-decision-citation";
        export const StatuteResults = ({ hits }: { hits: StatuteSearchHit[] }) => { ${body} };`,
      );
      sources.set(
        chip,
        "export const InlineDecisionCitation = ({ check }) => <span>{check}</span>;",
      );
      return checkDocumentIdentitySources(sources).violations;
    };
    const row = (content: string) =>
      `return <ul>{hits.map(hit => <li>${content}{hit.title}</li>)}</ul>`;
    const inner = (content: string) =>
      `<ul>{hits.map(hit => <li>${content}{hit.title}</li>)}</ul>`;

    test("a badge on it does not cover the row, under any import name", () => {
      expect(
        violations(row(`<InlineDecisionCitation check={${badge}} />`)),
      ).toEqual([`${filename}#StatuteResults`]);
      expect(
        violations(
          row(`<Citation check={${badge}} />`),
          "InlineDecisionCitation as Citation",
        ),
      ).toEqual([`${filename}#StatuteResults`]);
      expect(
        violations(row(`<InlineDecisionCitation check={null} />${badge}`)),
      ).toEqual([]);
      // Another component's prop of that name is no card.
      expect(violations(row(`<StatuteLine check={${badge}} />`))).toEqual([]);
    });

    test("a list on it needs badges of its own", () => {
      const card = `${filename}#StatuteResults/card1`;
      const covered = violations(
        row(`${badge}<InlineDecisionCitation check={${inner("")}} />`),
      );
      expect(covered).toHaveLength(1);
      expect(covered.at(0)).toBe(card);
      expect(
        violations(
          row(`${badge}<InlineDecisionCitation check={${inner(badge)}} />`),
        ),
      ).toEqual([]);
      // Nor does the list's badge cover the row around the chip.
      expect(
        violations(row(`<InlineDecisionCitation check={${inner(badge)}} />`)),
      ).toEqual([`${filename}#StatuteResults`]);
      const named = violations(
        `const list = ${inner("")}; ${row(`${badge}<InlineDecisionCitation check={list} />`)}`,
      );
      expect(named).toHaveLength(1);
      expect(named.at(0)).toBe(card);
    });
  });

  test("follows a rendered adapter, rather than accepting an imported but unused badge", () => {
    const sources = fixture(
      "apps/web/src/features/statutes/rows.tsx",
      `import { StatuteBadge } from "./adapter";\nexport const StatuteResults = ({ hits }: { hits: StatuteSearchHit[] }) => <ul>{hits.map(hit => <li><StatuteBadge identity={hit.identity} />{hit.title}</li>)}</ul>`,
    );
    sources.set(
      "apps/web/src/features/statutes/adapter.tsx",
      `${
        IMPORT
      }export const StatuteBadge = ({ identity }) => <DocumentIdentityBadge identity={identity} />;`,
    );
    expect(checkDocumentIdentitySources(sources).violations).toEqual([]);
    sources.set(
      "apps/web/src/features/statutes/adapter.tsx",
      `${IMPORT}export const StatuteBadge = () => <svg />;`,
    );
    expect(checkDocumentIdentitySources(sources).violations).toHaveLength(1);
  });

  test.each([
    "type ListProps = { hits: StatuteSearchHit[] }; export const RenamedAliasList = ({ hits }: ListProps) => <ul>{hits.map(hit => <li>{hit.title}</li>)}</ul>;",
    "export const RenamedList = ({ hits }: { hits: StatuteSearchHit[] }) => <ul>{hits.map(hit => <li>{hit.title}</li>)}</ul>;",
    "export const WrappedList = memo(({ hits }: { hits: StatuteSearchHit[] }) => <ul>{hits.map(hit => <li>{hit.title}</li>)}</ul>);",
    "export const RefList = forwardRef(({ hits }: { hits: StatuteSearchHit[] }, ref) => <ul>{hits.map(hit => <li>{hit.title}</li>)}</ul>);",
    "export default ({ hits }: { hits: StatuteSearchHit[] }) => <ul>{hits.map(hit => <li>{hit.title}</li>)}</ul>;",
    "export default function ({ hits }: { hits: StatuteSearchHit[] }) { return <ul>{hits.map(hit => <li>{hit.title}</li>)}</ul>; }",
  ])(
    "a new document list cannot evade discovery through its name or component wrapper",
    (source) => {
      const result = checkDocumentIdentitySources(
        fixture("apps/web/src/features/statutes/another-list.tsx", source),
      );
      expect(result.surfaces).toHaveLength(1);
      expect(result.violations).toEqual(result.surfaces);
    },
  );

  test.each([
    "const unused = <DocumentIdentityBadge identity={hit.identity} />;",
    "const unused = DocumentIdentityBadge({ identity: hit.identity });",
    "if (false) return <DocumentIdentityBadge identity={hit.identity} />;",
  ])(
    "discarded and unreachable badge output does not protect a document row",
    (discarded) => {
      const source = `${IMPORT}export const DecisionRow = ({ hit }) => { ${discarded} return <li>{hit.caseNumber}</li>; };`;
      const result = checkDocumentIdentitySources(
        fixture("apps/web/src/features/case-law/another-row.tsx", source),
      );
      expect(result.surfaces).toHaveLength(1);
      expect(result.violations).toEqual(result.surfaces);
    },
  );

  test.each(["panic", "failInvariant"])(
    "a never-returning %s branch renders no identity",
    (name) => {
      const filename = "apps/web/src/components/decision-row.tsx";
      const sources = fixture(
        filename,
        `${IMPORT}
      import { panic as ${name} } from "better-result";
      export const DecisionRow = ({ row }) => {
        if (row.kind !== "decision") return ${name}("Expected decision");
        return <li><DocumentIdentityBadge identity={row.identity} />{row.caseNumber}</li>;
      }`,
      );
      const result = checkDocumentIdentitySources(sources);
      expect(result.surfaces).toEqual([`${filename}#DecisionRow`]);
      expect(result.violations).toEqual([]);
      sources.set(
        filename,
        sources.get(filename)?.replaceAll("<DocumentIdentityBadge", "<span") ??
          "",
      );
      expect(checkDocumentIdentitySources(sources).violations).toEqual(
        result.surfaces,
      );
    },
  );

  test("reader package component imports follow the rendered badge", () => {
    const filename = "apps/web/src/components/decision-row.tsx";
    const reader = "packages/decision-reader/src/court-name.tsx";
    const sources = fixture(
      filename,
      `
      import { CourtName } from "@stll/decision-reader/court-name";
      export const DecisionRow = ({ row }) => <li><CourtName identity={row.identity} />{row.caseNumber}</li>;
    `,
    );
    sources.set(
      reader,
      `${IMPORT}export const CourtName = ({ identity }) => <DocumentIdentityBadge identity={identity} />;`,
    );
    expect(checkDocumentIdentitySources(sources).violations).toEqual([]);
    sources.set(reader, `${IMPORT}export const CourtName = () => <span />;`);
    expect(checkDocumentIdentitySources(sources).violations).toEqual([
      `${filename}#DecisionRow`,
    ]);
  });

  const courtLoaders = [
    'async () => { const module = await import("./court-name"); return { default: module.CourtName }; }',
    '() => import("./court-name").then((module) => ({ default: module.CourtName }))',
  ];
  test.each(
    courtLoaders.flatMap((loader) => [
      {
        declaration: `const LazyCourtName = lazy(${loader});`,
        element:
          "<Suspense fallback={<span />}><LazyCourtName identity={row.identity} /></Suspense>",
      },
      {
        declaration: `import { LazyPart } from "@/components/lazy-part"; const loadCourt = ${loader};`,
        element:
          "<LazyPart load={loadCourt} props={{ identity: row.identity }} />",
      },
    ]),
  )(
    "code-split components follow the export their loader resolves to: $declaration",
    ({ declaration, element }) => {
      const filename = "apps/web/src/components/decision-row.tsx";
      const target = "apps/web/src/components/court-name.tsx";
      const sources = fixture(
        filename,
        `${declaration}\nexport const DecisionRow = ({ row }) => <li>${element}{row.caseNumber}</li>;`,
      );
      sources.set(
        "apps/web/src/components/lazy-part.tsx",
        "export const LazyPart = () => null;",
      );
      sources.set(
        target,
        `${IMPORT}export const CourtName = ({ identity }) => <DocumentIdentityBadge identity={identity} />;`,
      );
      expect(checkDocumentIdentitySources(sources).violations).toEqual([]);
      sources.set(target, `${IMPORT}export const CourtName = () => <span />;`);
      expect(checkDocumentIdentitySources(sources).violations).toEqual([
        `${filename}#DecisionRow`,
      ]);
    },
  );

  test("reports no required surfaces missing when every fixture surface is present", () => {
    expect(
      missingRequiredSurfaces(
        { surfaces: [...REQUIRED_DOCUMENT_IDENTITY_SURFACES] },
        REQUIRED_DOCUMENT_IDENTITY_SURFACES,
      ),
    ).toEqual([]);
  });

  test("reports the required surface removed from fixture discovery", () => {
    const removed = REQUIRED_DOCUMENT_IDENTITY_SURFACES[5];
    const surfaces = REQUIRED_DOCUMENT_IDENTITY_SURFACES.filter(
      (surface) => surface !== removed,
    );

    expect(
      missingRequiredSurfaces(
        { surfaces },
        REQUIRED_DOCUMENT_IDENTITY_SURFACES,
      ),
    ).toEqual([removed]);
  });

  test.each(Object.entries(ROWS))(
    "reports removing the shared badge from a discovered %s",
    (_name, row) => {
      const sources = fixture(
        "apps/web/src/features/statutes/new-results.tsx",
        IMPORT + row,
      );
      const { surfaces } = checkDocumentIdentitySources(sources);
      expect(surfaces).toHaveLength(1);
      expect(undetectedBadgeRemovals(sources, surfaces)).toEqual([]);
    },
  );

  test("names a discovered surface whose badge removal goes unreported", () => {
    const sources = fixture(
      "apps/web/src/features/statutes/new-results.tsx",
      IMPORT + ROWS.statute,
    );
    const unreported = "apps/web/src/features/statutes/elsewhere.tsx#Elsewhere";
    expect(undetectedBadgeRemovals(sources, [unreported])).toEqual([
      unreported,
    ]);
  });
});
