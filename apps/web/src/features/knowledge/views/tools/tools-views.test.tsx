import { createElement } from "react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { CatalogueRow } from "@/components/catalogue/catalogue-row";
import { ToolDetailPanelView } from "@/features/knowledge/views/tools/tool-detail-panel-view";
import { ToolsCatalogueView } from "@/features/knowledge/views/tools/tools-catalogue-view";
import type {
  KnowledgeTool,
  KnowledgeToolDetail,
} from "@/features/knowledge/views/tools/tools-seam";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";

const render = (node: ReactNode) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        {node}
      </FormattingProvider>
    </IntlProvider>,
  );

/** What a catalogue without an organization knows about a tool. */
const TOOL: KnowledgeTool = {
  slug: "registry",
  kind: "mcp",
  displayName: "Registry",
  description: "Company registry lookups",
  author: "someone",
  cost: "free",
  setup: "none",
  icon: null,
  jurisdictions: ["EU"],
  tags: [],
};

const DETAIL: KnowledgeToolDetail = { ...TOOL, license: "MIT" };

const BODY_TEXT = "long-form-body";
const FOOTER_TEXT = "footer-action";

const catalogue = (
  tools: readonly KnowledgeTool[],
  practiceJurisdictions?: readonly PracticeJurisdiction[],
) =>
  render(
    <ToolsCatalogueView
      practiceJurisdictions={practiceJurisdictions}
      renderEntry={(tool) => <p key={tool.slug}>{tool.slug}</p>}
      source={{ entries: tools }}
    />,
  );

describe("tools catalogue", () => {
  test("groups tools by what a person comes for, each with its line", () => {
    const html = catalogue([
      { ...TOOL, kind: "native-tool", slug: "ares" },
      { ...TOOL, kind: "native-tool", slug: "create-docx" },
      { ...TOOL, kind: "skill", slug: "summarise" },
    ]);
    const { uses } = messages.catalogue;
    for (const { title, description } of [uses.lookup, uses.document]) {
      expect(html).toContain(title);
      expect(html).toContain(description);
    }
    // No connected program, so no heading for one.
    expect(html).not.toContain(uses.connection.title);
    expect(html.indexOf("ares")).toBeLessThan(html.indexOf("create-docx"));
    expect(html.indexOf(uses.document.title)).toBeLessThan(
      html.indexOf("summarise"),
    );
  });
});

describe("tools catalogue controls", () => {
  test("the jurisdiction filter is a closed disclosure before hydration", () => {
    const name = messages.onboarding.stepJurisdiction;
    // An early click is replayed only on a control that says it opens one.
    const trigger = new RegExp(`<button[^>]*aria-label="${name}"[^>]*>`, "u")
      .exec(catalogue([TOOL]))
      ?.at(0);
    expect(trigger).toContain('aria-expanded="false"');
  });

  test("the jurisdiction filter is named with the chosen jurisdictions", () => {
    const html = catalogue([TOOL], [{ countryCode: "CZ", isPrimary: true }]);
    const trigger = /<button[^>]*aria-haspopup="dialog"[^>]*>/u
      .exec(html)
      ?.at(0);
    expect(trigger).toContain(
      `aria-label="${messages.onboarding.stepJurisdiction}: CZ, EU"`,
    );
  });

  test("a row that links to its tool's page is a link, not a toggle", () => {
    const html = render(
      <QueryClientProvider client={new QueryClient()}>
        <CatalogueRow
          display={TOOL}
          link={createElement("a", { href: "/knowledge/tools/registry" })}
        />
      </QueryClientProvider>,
    );
    const link = /<a[^>]*href="\/knowledge\/tools\/registry"[^>]*>/u
      .exec(html)
      ?.at(0);
    expect(link).toBeDefined();
    expect(link).not.toContain("aria-pressed");
    expect(html).toContain(TOOL.displayName);
  });
});

describe("tool detail panel", () => {
  test("names the tool once, at the level its place gives it", () => {
    const titled = (titleLevel?: 1) =>
      render(
        <ToolDetailPanelView
          onClose={() => undefined}
          titleLevel={titleLevel}
          tool={DETAIL}
        />,
      );
    expect(titled()).toMatch(/<h2[^>]*>.*Registry.*<\/h2>/u);
    expect(titled()).not.toContain("<h1");
    expect(titled(1)).toMatch(/<h1[^>]*>.*Registry.*<\/h1>/u);
  });

  test("shows long-form content and the footer only when given", () => {
    const bare = render(
      <ToolDetailPanelView onClose={() => undefined} tool={DETAIL} />,
    );
    expect(bare).not.toContain("<footer");
    expect(bare).not.toContain(BODY_TEXT);

    const full = render(
      <ToolDetailPanelView
        body={<p>{BODY_TEXT}</p>}
        footer={<button type="button">{FOOTER_TEXT}</button>}
        onClose={() => undefined}
        tool={DETAIL}
      />,
    );
    expect(full).toContain(BODY_TEXT);
    expect(full).toContain(FOOTER_TEXT);
    expect(full).toContain("<footer");
  });

  test("shows a server's settings only when the tool is connected", () => {
    expect(
      render(<ToolDetailPanelView onClose={() => undefined} tool={DETAIL} />),
    ).not.toContain("Configuration");
    expect(
      render(
        <ToolDetailPanelView
          onClose={() => undefined}
          tool={{
            ...DETAIL,
            connection: { url: "https://mcp.example.com", authType: "none" },
          }}
        />,
      ),
    ).toContain("Configuration");
  });
});
