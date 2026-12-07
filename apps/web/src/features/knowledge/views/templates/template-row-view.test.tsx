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
  },
  updatedBy: { id: "user-holubova", name: "Markéta Holubová", image: null },
};

describe("template row", () => {
  test("shows usage, times and who last changed it, as a library records", () => {
    const html = render(LIBRARY_TEMPLATE);
    expect(html).toContain("7 fields");
    expect(html).toContain("3 uses by 2 people in the last 90 days");
    expect(html).toContain('data-slot="sparkline"');
    expect(html).toContain("Updated");
    expect(html).toContain(EDITOR_PLACE);
    expect(html).toContain('aria-label="Last changed by Markéta Holubová"');
    expect(html).toContain('role="img"');
  });

  // The sentence itself is the tooltip's popup, kept mounted in the
  // document as the description target; a server render has no portal.
  test("the row's one keyboard stop is described by its use, where it has one", () => {
    expect(render(LIBRARY_TEMPLATE)).toMatch(/<button[^>]*aria-describedby="/u);
    expect(render(CONTENT_ONLY)).not.toContain("aria-describedby");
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
