import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { KnowledgeTemplate } from "@/features/knowledge/views/templates/templates-seam";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TemplateLibraryView } =
  await import("@/features/knowledge/views/templates/template-list-view");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const template = (name: string, tags: string[] | null): KnowledgeTemplate => ({
  id: name,
  name,
  fieldCount: 3,
  categoryId: null,
  tags,
  languages: [],
  whenToUse: null,
  whenNotToUse: null,
});

type ShowOptions = {
  hasNextPage?: boolean;
  hasFailedRead?: boolean;
  loadMore?: () => void;
  retry?: () => void;
  selectedCategoryId?: string | null;
  status?: "loading" | "error" | "ready";
};

const TEMPLATES = [
  template("Nájemní smlouva", ["bydlení"]),
  template("Share purchase", null),
];

const page = ({
  hasNextPage = false,
  hasFailedRead = false,
  loadMore = () => undefined,
  retry,
  selectedCategoryId = null,
  status = "ready",
}: ShowOptions = {}) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    <FormattingProvider locale="en" timeZone="UTC">
      <TooltipProvider>
        <TemplateLibraryView
          actions={{ loadMore, retry }}
          mobileFilters={({ selectedTag, selectTag, tags }) =>
            tags.map((tag) => (
              <button
                aria-pressed={selectedTag === tag}
                key={tag}
                onClick={() => selectTag(tag)}
                type="button"
              >
                {tag}
              </button>
            ))
          }
          renderRow={({ id, name }) => <li key={id}>{name}</li>}
          source={{
            status,
            templates: status === "ready" ? TEMPLATES : [],
            categories: [],
            selectedCategoryId,
            hasNextPage,
            hasFailedRead,
            isFetchingNextPage: false,
          }}
        />
      </TooltipProvider>
    </FormattingProvider>
  </IntlProvider>
);

const show = (options?: ShowOptions) => render(page(options));

const search = (value: string) =>
  fireEvent.change(screen.getByRole("searchbox"), { target: { value } });

describe("searching templates", () => {
  test("narrows by name and tag, whatever the accents and case", () => {
    show();
    search("NAJEMNI");
    expect(screen.queryByText("Nájemní smlouva")).not.toBeNull();
    expect(screen.queryByText("Share purchase")).toBeNull();
    search("bydleni");
    expect(screen.queryByText("Nájemní smlouva")).not.toBeNull();
  });

  test("a search with no match gives every template back once cleared", () => {
    show();
    search("arbitration");
    expect(screen.queryByText("Nájemní smlouva")).toBeNull();
    const clears = screen.getAllByRole("button", { name: "Clear search" });
    fireEvent.click(clears.at(-1) ?? document.body);
    expect(screen.queryByText("Share purchase")).not.toBeNull();
  });

  // The match runs over what is loaded, so "nothing matches" may be said
  // only once every template is.
  test("a search reads the remaining pages before it says nothing matches", () => {
    const loadMore = mock(() => undefined);
    show({ hasNextPage: true, loadMore });
    expect(loadMore).not.toHaveBeenCalled();
    search("arbitration");
    expect(loadMore).toHaveBeenCalled();
    expect(
      screen.getAllByRole("button", { name: "Clear search" }),
    ).toHaveLength(1);
  });
});

test("the chosen tag is named in full and shown on keyboard focus", async () => {
  show();
  fireEvent.click(screen.getByRole("button", { name: "bydlení" }));
  const chip = screen.getByRole("button", { name: "Remove: bydlení" });
  act(() => chip.focus());
  await waitFor(() =>
    expect(
      document.querySelector('[data-slot="tooltip-popup"]')?.textContent,
    ).toBe("bydlení"),
  );
});

describe("a list whose rows are away", () => {
  test.each([{ status: "loading" as const }, { status: "error" as const }])(
    "another category keeps the search and the tag while it is $status",
    ({ status }) => {
      const { rerender } = show();
      search("smlouva");
      fireEvent.click(screen.getByRole("button", { name: "bydlení" }));
      rerender(page({ status, selectedCategoryId: "corporate" }));
      expect(screen.getByRole("searchbox")).toHaveProperty("value", "smlouva");
      expect(
        screen
          .getByRole("button", { name: "bydlení" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
      rerender(page({ selectedCategoryId: "corporate" }));
      expect(screen.queryByText("Nájemní smlouva")).not.toBeNull();
      expect(screen.queryByText("Share purchase")).toBeNull();
    },
  );

  test("a failed later page keeps the rows and is asked for again in place", () => {
    const loadMore = mock(() => undefined);
    const retry = mock(() => undefined);
    show({ hasNextPage: true, hasFailedRead: true, loadMore, retry });
    search("smlouva");
    expect(screen.queryByText("Nájemní smlouva")).not.toBeNull();
    expect(screen.getByRole("status").textContent).toContain(
      messages.templates.loadFailed,
    );
    // A page that failed is not asked for again unasked.
    expect(loadMore).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.retry }),
    );
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
