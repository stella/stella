import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { stripDirectionalControls } from "@stll/ui/bidi-text";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts" });
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { roleOptions } = await import("@/lib/auth-queries");
// Loaded after the DOM exists: its import graph reaches UI modules that
// decide at load time whether a document is present to portal into.
const { ContactRowActions } = await import("./contact-row-actions");

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderRow = async (role: "owner" | null) => {
  // The role is seeded, not read: an idle query leaves no state update to land
  // after the assertions.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  if (role !== null) {
    queryClient.setQueryData(roleOptions.queryKey, role);
  }
  await act(async () => {
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={queryClient}>
          <ContactRowActions
            contact={{
              clientMatterCount: 0,
              displayName: "Example Contact",
              id: "contact-one",
            }}
          />
        </QueryClientProvider>
      </IntlProvider>,
    );
  });
};

test("names the delete button before any hover and asks before deleting", async () => {
  await renderRow("owner");

  expect(screen.queryByRole("tooltip")).toBeNull();
  const button = screen.getByRole("button", {
    name: messages.contacts.deleteContact,
  });
  expect(button.getAttribute("aria-label")).toBe(
    messages.contacts.deleteContact,
  );
  await act(async () => {
    fireEvent.click(button);
  });
  expect(
    stripDirectionalControls(
      screen.getByRole("alertdialog", { name: /Example Contact/u }).textContent,
    ),
  ).toStartWith("Delete contact “Example Contact”?");
});

test("offers nothing to a member whose role is not known to allow deleting", async () => {
  await renderRow(null);

  expect(screen.queryByRole("button")).toBeNull();
});
