import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { TemplateRowView } from "@/features/knowledge/views/templates/template-row-view";
import type { KnowledgeTemplate } from "@/features/knowledge/views/templates/templates-seam";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";

const noop = () => undefined;

// The place for who last changed the template, held even when no one is
// known.
const EDITOR_PLACE = 'data-slot="library-editor"';

const render = (template: KnowledgeTemplate) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <ul>
          <TemplateRowView
            actions={{ open: noop, menu: [] }}
            categoryName={null}
            density="comfortable"
            template={template}
          />
        </ul>
      </FormattingProvider>
    </IntlProvider>,
  );

/** What every source knows about a template: its content, nothing about use. */
const CONTENT_ONLY: KnowledgeTemplate = {
  id: "nda",
  name: "Nondisclosure agreement",
  fieldCount: 7,
  categoryId: null,
  tags: null,
  languages: ["en"],
  whenToUse: "Before sharing confidential information",
  whenNotToUse: null,
};

const LIBRARY_TEMPLATE: KnowledgeTemplate = {
  ...CONTENT_ONLY,
  updatedAt: "2026-02-01T00:00:00.000Z",
  usage: {
    uses: 3,
    people: 2,
    weekly: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 2],
    allTime: { uses: 40, lastUsedAt: null },
  },
  updatedBy: { id: "user-holubova", name: "Markéta Holubová", image: null },
};

describe("template row", () => {
  test("shows usage, times and who last changed it, as a library records", () => {
    const html = render(LIBRARY_TEMPLATE);
    expect(html).toContain("7 fields");
    expect(html).toContain(
      "3 uses by 2 people in the last 90 days; 40 uses in all",
    );
    expect(html).toContain('data-slot="sparkline"');
    expect(html).toContain("Updated");
    expect(html).toContain(EDITOR_PLACE);
    // A phone's row leaves the avatar out, as it does the Use action.
    expect(html).toMatch(
      /class="[^"]*\bmax-sm:hidden\b[^"]*" data-slot="library-editor"/u,
    );
  });

  // The use sentence is the tooltip's popup, kept mounted in the document as
  // a description target; a server render has no portal.
  test("the row's one keyboard stop is described by its use, where it has one", () => {
    expect(render(LIBRARY_TEMPLATE)).toMatch(/<button[^>]*aria-describedby="/u);
    expect(render(CONTENT_ONLY)).not.toContain("aria-describedby");
  });

  test("the row's one keyboard stop says who last changed it, the avatar nothing", () => {
    const html = render(LIBRARY_TEMPLATE);
    const ids =
      /<button[^>]*aria-describedby="([^"]*)"/u.exec(html)?.[1]?.split(" ") ??
      [];
    const descriptions = ids.map((id) => {
      const at = html.indexOf(`id="${id}"`);
      if (at === -1) {
        return null;
      }
      const start = html.indexOf(">", at) + 1;
      return html.slice(start, html.indexOf("<", start));
    });
    expect(descriptions).toContain("Last changed by Markéta Holubová");
    // The avatar stays out of the accessibility tree: no second name.
    const avatar = /<span[^>]*data-slot="avatar"[^>]*>/u.exec(html)?.[0];
    expect(avatar).toContain('aria-hidden="true"');
    expect(avatar).not.toContain("aria-label");
  });

  // A source that does not know how a template was used must not be shown
  // as "never used" or "updated just now".
  test("leaves out what the source does not know", () => {
    const html = render(CONTENT_ONLY);
    expect(html).toContain("7 fields");
    expect(html).toContain("Before sharing confidential information");
    expect(html).not.toContain("in the last 90 days");
    expect(html).not.toContain('data-slot="sparkline"');
    expect(html).not.toContain("Updated");
    expect(html).not.toContain(EDITOR_PLACE);
  });

  test("keeps the editor's place empty when the library knows no member", () => {
    const html = render({ ...LIBRARY_TEMPLATE, updatedBy: null });
    expect(html).toContain(EDITOR_PLACE);
    expect(html).not.toContain("Last changed by");
    expect(html).not.toContain('data-slot="avatar"');
  });
});
