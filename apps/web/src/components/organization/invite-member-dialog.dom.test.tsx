import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import englishMessages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/admin/members" });
const originalFetch = globalThis.fetch;
const refusal = (code: string, message: string) =>
  Response.json({ code, message }, { status: 400 });
const memberRefusal = () =>
  refusal(
    "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
    "User is already a member of this organization",
  );
let answer: () => Promise<Response> | Response = memberRefusal;
globalThis.fetch = Object.assign(async () => answer(), {
  preconnect: originalFetch.preconnect,
});

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { roleOptions } = await import("@/lib/auth-queries");
const { organizationKeys } = await import("@/lib/organization/queries");
const { createAppQueryClient } = await import("@/lib/react-query");
const { InviteMemberDialog } = await import("./invite-member-dialog");

const dialogTree = (
  queryClient: ReturnType<typeof createAppQueryClient>,
  suggestedEmail?: string,
) => (
  <QueryClientProvider client={queryClient}>
    <AnalyticsContext value={noopAnalytics}>
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
        <InviteMemberDialog suggestedEmail={suggestedEmail} />
      </IntlProvider>
    </AnalyticsContext>
  </QueryClientProvider>
);

const renderDialog = (
  suggestedEmail?: string,
  queryClient = createAppQueryClient(),
) => {
  queryClient.setQueryData(roleOptions.queryKey, "owner");
  return render(dialogTree(queryClient, suggestedEmail));
};

const openDialog = async (view: ReturnType<typeof renderDialog>) => {
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: englishMessages.common.invite }),
    );
  });
  await view.findByRole("dialog");
};

const addressField = (view: ReturnType<typeof renderDialog>) => {
  const field = view.getByRole("textbox");
  if (!(field instanceof HTMLInputElement)) {
    throw new TypeError("Expected the address field to be an input");
  }
  return field;
};

const discardDialog = async (view: ReturnType<typeof renderDialog>) => {
  for (const closeAttempt of ["holds", "discards"]) {
    const close = view
      .getAllByRole("button", { name: englishMessages.common.cancel })
      .at(-1);
    if (close === undefined) {
      throw new TypeError(`Expected a close button: ${closeAttempt}`);
    }
    await act(async () => {
      fireEvent.click(close);
    });
  }
  await waitFor(() => {
    expect(view.queryByRole("dialog") === null).toBe(true);
  });
};

const sendInvite = async (view: ReturnType<typeof renderDialog>) => {
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", {
        name: englishMessages.organization.invitations.sendInvitation,
      }),
    );
  });
};

const submitInvite = async (view: ReturnType<typeof renderDialog>) => {
  await openDialog(view);
  fireEvent.change(view.getByRole("textbox"), {
    target: { value: "person@example.com" },
  });
  await sendInvite(view);
};

afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
  answer = memberRefusal;
  mock.restore();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("an address that is already a member is told once, beside the field", async () => {
  const addToast = spyOn(stellaToast, "add");
  const view = renderDialog();

  await submitInvite(view);

  await waitFor(() => {
    expect(
      view.getAllByText(
        englishMessages.errors.apiCodes.alreadyOrganizationMember,
      ).length,
    ).toBe(1);
  });
  expect(addToast).not.toHaveBeenCalled();
  expect(view.queryByText(englishMessages.errors.actionFailed)).toBeNull();
});

test("a refusal that arrives after the dialog closed reaches a toast", async () => {
  const { promise: released, resolve: release } =
    Promise.withResolvers<undefined>();
  answer = async () => {
    await released;
    return memberRefusal();
  };
  const addToast = spyOn(stellaToast, "add");
  const view = renderDialog();

  await submitInvite(view);
  // Unsaved changes hold back the first close; the second one discards.
  await discardDialog(view);

  await act(async () => {
    release(undefined);
    await released;
  });

  await waitFor(() => {
    expect(addToast).toHaveBeenCalled();
  });
});

test("an address already invited says where to resend, without a toast", async () => {
  answer = () =>
    refusal(
      "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION",
      "User is already invited to this organization",
    );
  const addToast = spyOn(stellaToast, "add");
  const view = renderDialog();

  await submitInvite(view);

  await waitFor(() => {
    expect(
      view.getAllByText(
        englishMessages.errors.apiCodes.invitationAlreadyPending,
      ).length,
    ).toBe(1);
  });
  expect(addToast).not.toHaveBeenCalled();
});

test.each([
  ["  person@example.com ", "person@example.com"],
  ["Person@Example.com", "person@example.com"],
  ["person", ""],
  ["", ""],
])(
  "the search text %p opens the dialog with the address %p",
  async (search, expected) => {
    const view = renderDialog(search);

    await openDialog(view);

    expect(addressField(view).value).toBe(expected);
  },
);

test("a prefilled address closes without asking to discard it", async () => {
  const view = renderDialog("person@example.com");

  await openDialog(view);
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: englishMessages.common.cancel }),
    );
  });

  await waitFor(() => {
    expect(view.queryByRole("dialog") === null).toBe(true);
  });
});

test("each opening takes the search text of that moment", async () => {
  const view = renderDialog("first@example.com");
  await openDialog(view);
  fireEvent.change(addressField(view), {
    target: { value: "typed@example.com" },
  });
  await discardDialog(view);

  view.rerender(dialogTree(createAppQueryClient(), "second@example.com"));
  await openDialog(view);

  expect(addressField(view).value).toBe("second@example.com");
});

test("rerendering a pending invitation keeps its refusal beside the original email", async () => {
  const invite = Promise.withResolvers<Response>();
  answer = async () => await invite.promise;
  const addToast = spyOn(stellaToast, "add");
  const client = createAppQueryClient();
  const view = renderDialog(undefined, client);
  await submitInvite(view);
  view.rerender(dialogTree(client, "different-search@example.com"));
  await act(async () => {
    invite.resolve(memberRefusal());
    await invite.promise;
  });
  await view.findByText(
    englishMessages.errors.apiCodes.alreadyOrganizationMember,
  );
  expect(addressField(view).value).toBe("person@example.com");
  expect(addToast).not.toHaveBeenCalled();
});

test.each(
  ["success", "refusal"].flatMap((result) =>
    ["edited", "reopened", "reselected"].map((visit) => [result, visit]),
  ),
)("an earlier invitation %s preserves the %s draft", async (result, visit) => {
  const first = Promise.withResolvers<Response>();
  let requests = 0;
  answer = async () => {
    requests += 1;
    if (requests === 1) {
      return await first.promise;
    }
    return Response.json({ id: "new-invitation" });
  };
  const addToast = spyOn(stellaToast, "add");
  const client = createAppQueryClient();
  const organization = organizationKeys.byOrganization("org");
  client.setQueryData(organization, { invitations: [] });
  const view = renderDialog(undefined, client);
  await submitInvite(view);
  await waitFor(() => expect(requests).toBe(1));
  if (visit === "reopened") {
    await discardDialog(view);
    await openDialog(view);
  }
  fireEvent.change(addressField(view), {
    target: { value: "next@example.com" },
  });
  if (visit === "reselected") {
    fireEvent.change(addressField(view), {
      target: { value: "person@example.com" },
    });
  }
  const next =
    visit === "reselected" ? "person@example.com" : "next@example.com";
  expect(addressField(view).value).toBe(next);

  await act(async () => {
    first.resolve(
      result === "success"
        ? Response.json({ id: "first-invitation" })
        : memberRefusal(),
    );
    await first.promise;
  });
  await waitFor(() => expect(addToast).toHaveBeenCalledTimes(1));
  expect(addToast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: result === "success" ? "success" : "error",
    }),
  );
  expect(
    view.queryByText(englishMessages.errors.apiCodes.alreadyOrganizationMember),
  ).toBeNull();
  expect(addressField(view).value).toBe(next);

  expect(client.getQueryState(organization)?.isInvalidated).toBe(
    result === "success",
  );
  await sendInvite(view);
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
  expect(requests).toBe(2);
});
