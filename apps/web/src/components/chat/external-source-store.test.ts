import { afterEach, expect, test } from "bun:test";

import { useExternalSourceStore } from "./external-source-store";
import {
  collectExternalSources,
  dedupeExternalSources,
} from "./source-chips.logic";
import type { ExternalSourceEntry } from "./source-chips.logic";

afterEach(() => useExternalSourceStore.setState({ sourcesByUrl: {} }));

test("primary and publisher hrefs resolve to the same citation after extraction and registration", () => {
  const sources: ExternalSourceEntry[] = [];
  const url = "https://app.example.test/law/cze/statutes/89-2012-sb#par_1729";
  const source_url = "https://publisher.example.test";
  collectExternalSources({ url, source_url, title: "§ 1729" }, sources);
  collectExternalSources(
    { url, sourceUrl: source_url, title: "§ 1729" },
    sources,
  );
  const entries = dedupeExternalSources(sources);
  useExternalSourceStore.setState({ sourcesByUrl: {} });
  useExternalSourceStore.getState().registerSources(entries);
  const state = useExternalSourceStore.getState();
  const primary = state.getSource(url);
  expect(primary?.url).toBe(url);
  expect(primary?.sourceUrl).toBe(source_url);
  expect(state.getSource(new URL(source_url).href)).toEqual(primary);
});

test("relative corpus routes survive extraction without becoming publisher identities", () => {
  const sources: ExternalSourceEntry[] = [];
  const url = "/law/cze/statutes/89-2012-sb#par_1729";
  collectExternalSources(
    { url, source_url: "https://publisher.example.test/act", title: "§ 1729" },
    sources,
  );
  expect(sources).toHaveLength(1);
  expect(sources.at(0)).toMatchObject({
    url,
    sourceUrl: "https://publisher.example.test/act",
  });
});

for (const readerFirst of [true, false]) {
  test(`publisher refreshes preserve the primary reader URL (reader first: ${String(readerFirst)})`, () => {
    const url = "https://app.example.test/law/cze/statutes/89-2012-sb#par_1729";
    const sourceUrl = "https://publisher.example.test";
    const reader = { url, sourceUrl, title: "§ 1729" };
    const publisher = { url: new URL(sourceUrl).href, title: "§ 1729" };
    const sources = readerFirst ? [reader, publisher] : [publisher, reader];
    const state = useExternalSourceStore.getState();
    for (const [index, source] of sources.entries()) {
      const previous = useExternalSourceStore.getState().sourcesByUrl;
      const before = { ...previous };
      state.registerSources([source]);
      expect(previous).toEqual(before);
      const next = useExternalSourceStore.getState().sourcesByUrl;
      if (readerFirst && index === 1) {
        expect(next).toBe(previous);
      } else {
        expect(next).not.toBe(previous);
      }
    }
    expect(state.getSource(url)?.url).toBe(url);
    expect(state.getSource(sourceUrl)).toBe(state.getSource(url));
  });
}

test("equivalent source records preserve state and nested changes refresh it", () => {
  const sources = [
    {
      url: "https://example.test/registry",
      title: "Registry",
      businessRegistry: { registry: "ares" as const, companyId: "1" },
    },
    {
      url: "https://example.test/decision",
      title: "Decision",
      caseLawDecision: {
        caseNumber: "1",
        decisionId: "decision",
        citation: { court: "Court", courtShortCode: "C", decisionDate: null },
      },
    },
  ] as const;
  const { registerSources } = useExternalSourceStore.getState();
  registerSources([...sources]);
  const before = useExternalSourceStore.getState();
  registerSources(structuredClone([...sources]));
  expect(useExternalSourceStore.getState()).toBe(before);
  const [registry, decision] = sources;
  const updates = [
    {
      ...registry,
      businessRegistry: { ...registry.businessRegistry, companyId: "2" },
    },
    {
      ...decision,
      caseLawDecision: {
        ...decision.caseLawDecision,
        citation: {
          ...decision.caseLawDecision.citation,
          decisionDate: "2026-01-01",
        },
      },
    },
  ];
  registerSources(updates);
  for (const updated of updates) {
    expect(
      useExternalSourceStore.getState().getSource(updated.url),
    ).toMatchObject(updated);
  }
});

test("replaying conflicting publisher aliases preserves subscribers and decision lookup order", () => {
  const { registerSources, getDecisionSource } =
    useExternalSourceStore.getState();
  const [firstSource, secondSource] = ["first", "second"].map((title) => ({
    title,
    url: `/${title}`,
    sourceUrl: "https://publisher.example.test/shared",
    caseLawDecision: { decisionId: "shared", caseNumber: title },
  }));
  if (firstSource === undefined || secondSource === undefined) {
    throw new Error("Expected two test sources");
  }
  const sources = [firstSource, secondSource];
  registerSources(sources);
  const before = useExternalSourceStore.getState();
  expect(getDecisionSource("shared")?.title).toBe("first");
  registerSources(structuredClone(sources));
  expect(useExternalSourceStore.getState()).toBe(before);
  registerSources([{ ...firstSource, title: "updated" }]);
  expect(getDecisionSource("shared")?.title).toBe("updated");
});
