import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { useState } = await import("react");
const { apiFieldIssueMessage, toAPIError } = await import("@/lib/errors/api");

const TOO_LONG = toAPIError({
  status: 422,
  value: {
    message: "Invalid request",
    code: "validation",
    issues: [
      {
        field: "name",
        constraint: "maxLength",
        limit: DEFAULT_VARCHAR_MAX_LENGTH,
      },
    ],
  },
});
const TOO_LONG_MESSAGE = messages.errors.apiCodes.validationTooLong.replace(
  "{limit, number}",
  () => String(DEFAULT_VARCHAR_MAX_LENGTH),
);

const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { InlineEdit } = await import("@/components/inline-edit");
const { SaveAsTemplateDialogView } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/view/save-as-template-dialog");
const { CreateRateTableForm } =
  await import("@/components/billing/rate-management-dialog");

const inputMaxLength = (element: HTMLElement) => {
  expect(element).toBeInstanceOf(HTMLInputElement);
  return element instanceof HTMLInputElement ? element.maxLength : undefined;
};

const withIntl = (node: React.ReactNode) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    {node}
  </IntlProvider>
);

afterEach(() => {
  // Spies created in a test stay attached if it fails before restoring them.
  mock.restore();
  cleanup();
});
afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

test("an inline rename stops at the shared name limit", () => {
  render(
    withIntl(
      <InlineEdit
        inputAriaLabel="Name"
        maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
        onCancel={() => undefined}
        onChange={() => undefined}
        onCommit={() => undefined}
        value="Draft"
      />,
    ),
  );

  expect(inputMaxLength(screen.getByRole("textbox", { name: "Name" }))).toBe(
    DEFAULT_VARCHAR_MAX_LENGTH,
  );
});

test("saving a view template shows the server's length verdict under the name", async () => {
  spyOn(stellaToast, "add").mockReturnValue("toast-id");
  const createTemplateCalls: string[] = [];
  const Harness = () => {
    const [nameIssue, setNameIssue] = useState<string | undefined>();
    return (
      <SaveAsTemplateDialogView
        defaultName="Review"
        nameIssue={nameIssue}
        onNameIssueClear={() => setNameIssue(undefined)}
        onOpenChange={() => undefined}
        open
        pending={false}
        save={(name, handlers) => {
          createTemplateCalls.push(name);
          setNameIssue(apiFieldIssueMessage(TOO_LONG, "name"));
          handlers.onSettled();
        }}
      />
    );
  };
  render(withIntl(<Harness />));

  const input = await screen.findByPlaceholderText(
    messages.workspaces.views.templates.namePlaceholder,
  );
  expect(inputMaxLength(input)).toBe(DEFAULT_VARCHAR_MAX_LENGTH);
  fireEvent.submit(input.closest("form") ?? input);

  await screen.findByText(TOO_LONG_MESSAGE);
  expect(createTemplateCalls).toEqual(["Review"]);

  // Editing the name clears the stale verdict.
  fireEvent.change(input, { target: { value: "Shorter" } });
  await waitFor(() => {
    expect(screen.queryByText(TOO_LONG_MESSAGE) === null).toBe(true);
  });
});

test("creating a rate table shows the server's length verdict under the name", async () => {
  const submitted: string[] = [];
  render(
    withIntl(
      <CreateRateTableForm
        hasDefaultTable
        scope="matter"
        onCancel={() => undefined}
        onSubmit={async (values) => {
          submitted.push(values.name);
          return TOO_LONG_MESSAGE;
        }}
      />,
    ),
  );

  const input = screen.getByPlaceholderText(
    messages.billing.rates.tableNamePlaceholder,
  );
  expect(inputMaxLength(input)).toBe(DEFAULT_VARCHAR_MAX_LENGTH);
  fireEvent.change(input, { target: { value: "Standard" } });
  fireEvent.submit(input.closest("form") ?? input);

  await screen.findByText(TOO_LONG_MESSAGE);
  expect(submitted).toEqual(["Standard"]);
});

test.each([
  {
    hasDefaultTable: false,
    shownChecked: true,
    hint: messages.billing.rates.firstTableIsDefault,
  },
  {
    hasDefaultTable: true,
    shownChecked: false,
    hint: messages.billing.rates.onlyDefaultApplies,
  },
])(
  // The server makes a matter's first table its default, so the form never
  // forces the flag from a table list that may be incomplete.
  "a rate table form with hasDefaultTable=$hasDefaultTable shows checked=$shownChecked and submits only the reader's choice",
  async ({ hasDefaultTable, shownChecked, hint }) => {
    const submitted: { isDefault?: boolean | undefined }[] = [];
    render(
      withIntl(
        <CreateRateTableForm
          hasDefaultTable={hasDefaultTable}
          scope="matter"
          onCancel={() => undefined}
          onSubmit={async (values) => {
            submitted.push({ isDefault: values.isDefault });
            return undefined;
          }}
        />,
      ),
    );

    screen.getByText(hint);
    const checkbox = screen.getByRole("checkbox");
    expect(checkbox.getAttribute("aria-checked")).toBe(String(shownChecked));
    const input = screen.getByPlaceholderText(
      messages.billing.rates.tableNamePlaceholder,
    );
    fireEvent.change(input, { target: { value: "Standard" } });
    fireEvent.submit(input.closest("form") ?? input);

    await waitFor(() => expect(submitted).toEqual([{ isDefault: false }]));
  },
);
