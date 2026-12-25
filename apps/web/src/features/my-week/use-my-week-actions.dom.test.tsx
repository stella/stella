import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { isPanic, panic } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient } = await import("@tanstack/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const {
  openQuickEntryScope,
  seedTimeEntryForms,
  TIME_ENTRY_FORMS_CLIENT_CONFIG,
  TimeEntryFormsHost,
} = await import("@/__fixtures__/time-entry-forms");
const { APIError } = await import("@/lib/errors/api");
const { useMyWeekActions } = await import("./use-my-week-actions");

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
});
afterAll(unregisterDomEnvironment);

test.each([
  {
    name: "passes a panic on",
    write: async () => panic("A row cannot be written twice"),
    passedOn: [true],
  },
  {
    name: "leaves a refusal to the write that reported it",
    write: async () =>
      await Promise.reject(
        new APIError({
          code: "time_period_locked",
          message: "Period locked",
          status: 409,
        }),
      ),
    passedOn: [],
  },
])("a row $name", async ({ write, passedOn }) => {
  const settled: string[] = [];
  const failures: unknown[] = [];
  const Row = () => {
    const { fromRow } = useMyWeekActions({
      organizationId: openQuickEntryScope.organizationId,
      timezoneId: "UTC",
      editedEntryId: null,
    });
    return (
      <button
        onClick={() => {
          void fromRow(write())
            .catch((error: unknown) => {
              failures.push(error);
            })
            .finally(() => {
              settled.push("row");
            });
        }}
        type="button"
      >
        {messages.common.save}
      </button>
    );
  };
  const toasts = spyOn(stellaToast, "add");
  try {
    render(
      <TimeEntryFormsHost
        client={seedTimeEntryForms(
          new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
        )}
        messages={messages}
      >
        <Row />
      </TimeEntryFormsHost>,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: messages.common.save }),
    );
    await waitFor(() => expect(settled).toEqual(["row"]));
    expect(failures.map(isPanic)).toEqual([...passedOn]);
    expect(toasts).not.toHaveBeenCalled();
  } finally {
    toasts.mockRestore();
  }
});
