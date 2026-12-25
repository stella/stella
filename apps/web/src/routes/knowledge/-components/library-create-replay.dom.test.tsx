import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ClauseFormDialog } =
  await import("@/routes/knowledge/-components/clause-form-dialog");
const { CategoryFormDialog } =
  await import("@/routes/knowledge/-components/template-category-sidebar");
const messages = (await import("@/i18n/langs/en.json")).default;
const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const closed: boolean[] = [];
const close = (open: boolean) => {
  closed.push(open);
};
const creates: {
  name: string;
  path: string;
  dialog: ReactElement;
  label: string;
}[] = [
  {
    name: "clause",
    path: "/v1/clauses",
    dialog: <ClauseFormDialog categories={[]} onOpenChange={close} open />,
    label: messages.clauses.titleLabel,
  },
  {
    name: "template category",
    path: "/v1/template-categories",
    dialog: <CategoryFormDialog onOpenChange={close} open />,
    label: messages.common.categoryName,
  },
];

test.each(creates)(
  "a $name saved again after its answer was lost repeats the same request",
  async ({ path, dialog, label }) => {
    closed.length = 0;
    const sent: { key: string | null; body: unknown }[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname !== path) {
          return Response.json({ items: [], nextCursor: null });
        }
        sent.push({
          key: request.headers.get("Idempotency-Key"),
          body: await request.json(),
        });
        if (sent.length === 1) {
          throw new TypeError("The answer was lost");
        }
        return Response.json({ id: Bun.randomUUIDv7(), name: "Leases" });
      },
      { preconnect: originalFetch.preconnect },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages}>
          {dialog}
        </IntlProvider>
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByLabelText(label), {
      target: { value: "Leases" },
    });
    const save = () =>
      screen.getByRole("button", { name: messages.common.save });
    fireEvent.click(save());
    await waitFor(() => {
      expect(sent).toHaveLength(1);
      expect(isDisabledControl(save())).toBe(false);
    });
    expect(closed).toEqual([]);
    fireEvent.click(save());
    await waitFor(() => expect(closed).toEqual([false]));
    expect(sent).toHaveLength(2);
    expect(sent.at(0)?.key).toBeString();
    expect(sent.at(1)).toEqual(sent.at(0));
  },
);
