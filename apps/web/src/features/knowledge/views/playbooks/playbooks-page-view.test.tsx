import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import type {
  KnowledgeActions,
  KnowledgeSource,
} from "@/features/knowledge/views/knowledge-seam";
import { PlaybooksPageView } from "@/features/knowledge/views/playbooks/playbooks-page-view";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";

const noop = () => undefined;

const ACTIONS: KnowledgeActions<"playbooks"> = { open: noop };

const STARTERS: KnowledgeSource<"playbooks">["starters"] = {
  status: "ready",
  items: [
    {
      starterId: "nda",
      name: "NDA",
      description: "Mutual NDA",
      positionCount: 12,
    },
  ],
  pendingStarterId: null,
};

const render = (
  source: KnowledgeSource<"playbooks">,
  actions: KnowledgeActions<"playbooks"> = ACTIONS,
) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <PlaybooksPageView actions={actions} source={source} />
      </FormattingProvider>
    </IntlProvider>,
  );

describe("playbooks page", () => {
  test("shows the ready-made playbooks only where they can be started", () => {
    expect(render({ starters: STARTERS })).not.toContain("Mutual NDA");
    expect(
      render({ starters: STARTERS }, { ...ACTIONS, startFrom: noop }),
    ).toContain("Mutual NDA");
  });

  test("the build card shows only with its action", () => {
    expect(
      render(
        { starters: STARTERS },
        { ...ACTIONS, startFrom: noop, buildWithAi: noop },
      ),
    ).toContain(messages.knowledge.playbooks.buildWithAi.title);
    expect(
      render({ starters: STARTERS }, { ...ACTIONS, startFrom: noop }),
    ).not.toContain(messages.knowledge.playbooks.buildWithAi.title);
  });

  // Where there is no library there is nothing recent and no full list; the
  // page must not show their empty states as if the library were empty.
  test("shows no library sections without a library", () => {
    const html = render(
      { starters: STARTERS },
      { ...ACTIONS, startFrom: noop },
    );
    expect(html).not.toContain("Recently used");
    expect(html).not.toContain(messages.knowledge.playbooks.all);
  });

  test("a contract can be checked against a playbook where the page offers it", () => {
    const library = {
      starters: STARTERS,
      library: {
        playbooks: [
          { id: "p1", name: "NDA review", description: null, status: "draft" },
        ],
      },
    } as const;
    const renderCheck = ({ name }: { name: string }) => `Check with ${name}`;
    expect(render(library, { ...ACTIONS, renderCheck })).toContain(
      "Check with NDA review",
    );
    expect(render(library)).not.toContain("Check with");
  });

  test("a playbook without a description or known edit time shows neither", () => {
    const html = render({
      starters: STARTERS,
      library: {
        playbooks: [
          { id: "p1", name: "NDA review", description: null, status: "draft" },
        ],
      },
    });
    expect(html).toContain("NDA review");
    expect(html).not.toContain("Updated");
  });

  test("ready-made playbooks that could not be read say so, with a retry where there is one", () => {
    const failed = {
      status: "error",
      items: [],
      pendingStarterId: null,
    } as const;
    const withRetry = render(
      { starters: { ...failed, retry: noop } },
      { ...ACTIONS, startFrom: noop },
    );
    expect(withRetry).toContain("The catalogue is not available right now.");
    expect(withRetry).toContain(messages.common.retry);

    const withoutRetry = render(
      { starters: failed },
      { ...ACTIONS, startFrom: noop },
    );
    expect(withoutRetry).toContain("The catalogue is not available right now.");
    expect(withoutRetry).not.toContain(messages.common.retry);
  });
});
