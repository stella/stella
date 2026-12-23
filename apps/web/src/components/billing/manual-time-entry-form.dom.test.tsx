import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });
const { useState } = await import("react");
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { Dialog, DialogPopup, DialogTitle, DialogClose } =
  await import("@stll/ui/dialog");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ManualTimeEntryForm } = await import("./manual-time-entry-form");
const { localISODate } = await import("@/lib/local-iso-date");
const { organizationSettingsOptions } =
  await import("@/lib/organization/settings-queries");
const { citationCheckSettings } =
  await import("@/__fixtures__/citation-check-settings");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-0000000000b1",
  email: "member@example.test",
  id: "00000000-0000-7000-8000-0000000000a1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const { saveAndNew, saveAndAddExpense } = messages.billing.quickEntry;
for (const label of [messages.common.save, saveAndNew, saveAndAddExpense]) {
  test(`time entry keeps the dialog and submitted narrative through ${label} settlement`, async () => {
    const client = new QueryClient();
    client.setQueryData(roleOptions.queryKey, "owner");
    client.setQueryData(
      organizationSettingsOptions({
        organizationId: user.activeOrganizationId,
        userId: user.id,
      }).queryKey,
      citationCheckSettings("hidden"),
    );
    const request = Promise.withResolvers<undefined>();
    const calls: string[] = [];
    const changes: boolean[] = [];
    const Host = () => {
      const [pending, setPending] = useState(false);
      const save =
        (action: string) =>
        async ({ narrative }: { narrative: string }) => {
          calls.push(`${action} ${narrative}`);
          setPending(true);
          await request.promise;
          setPending(false);
        };
      return (
        <Dialog
          open
          onOpenChange={(open) => {
            changes.push(open);
          }}
        >
          <DialogPopup showCloseButton={false}>
            <DialogTitle>{messages.billing.addEntry}</DialogTitle>
            <ManualTimeEntryForm
              recordedDay={null}
              timezoneId="UTC"
              defaultValues={{
                dateWorked: localISODate(),
                durationMinutes: 30,
                narrative: "Draft",
                narrativeLanguage: null,
                billable: false,
              }}
              workspaceId="00000000-0000-7000-8000-0000000000c1"
              userId={user.id}
              pending={pending}
              onCancel={() => {
                changes.push(false);
              }}
              onSubmit={save(messages.common.save)}
              onSaveAndNew={save(saveAndNew)}
              onSaveAndAddExpense={save(saveAndAddExpense)}
            />
            <DialogClose>{messages.common.close}</DialogClose>
          </DialogPopup>
        </Dialog>
      );
    };
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <TooltipProvider>
                <Host />
              </TooltipProvider>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    const field = await screen.findByDisplayValue("Draft");
    fireEvent.change(field, { target: { value: "Revised" } });
    const close = screen.getByRole("button", { name: messages.common.close });
    const submit = screen.getByRole("button", { name: label });
    const alternate = screen.getByRole("button", {
      name: label === saveAndNew ? saveAndAddExpense : saveAndNew,
    });
    act(() => {
      fireEvent.click(submit);
      fireEvent.click(alternate);
    });
    try {
      expect(calls).toEqual([`${label} Revised`]);
      fireEvent.click(close);
      fireEvent.click(close);
      expect(changes).toEqual([]);
      expect(field).toHaveProperty("value", "Revised");
    } finally {
      await act(async () => {
        request.resolve(undefined);
        await request.promise;
      });
    }
    fireEvent.change(field, { target: { value: "Corrected" } });
    await act(async () => {
      fireEvent.click(submit);
    });
    expect(calls).toEqual([`${label} Revised`, `${label} Corrected`]);
    client.clear();
  });
}
