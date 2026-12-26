import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import englishMessages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/admin/members" });
const originalFetch = globalThis.fetch;
const USER = {
  activeOrganizationId: "organization_invites",
  email: "owner@firm.example",
  id: "user_owner",
  image: null,
  name: "Owner",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

/** What the server says to one address; everyone else is invited. */
type Answer = () => Promise<Response> | Response;
let answers = new Map<string, Answer>();
const askedSchema = v.object({
  email: v.string(),
  resend: v.optional(v.boolean()),
  role: v.string(),
});
let asked: v.InferOutput<typeof askedSchema>[] = [];
let directory: { invitations: unknown[]; members: unknown[] };

const refusal =
  (code: string, status = 400): Answer =>
  () =>
    Response.json({ code, message: code }, { status });
const MEMBER = refusal("USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION");
const INVITED = refusal("USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION");
const LATER = "2100-01-01T00:00:00.000Z";
const EARLIER = "2020-01-01T00:00:00.000Z";
const NO_ANSWER: Answer = async () =>
  await Promise.reject(new TypeError("Failed to fetch"));

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.includes("get-full-organization")) {
      return Response.json(directory);
    }
    const body = v.parse(askedSchema, await request.json());
    asked.push(body);
    return (
      (await answers.get(body.email)?.()) ?? Response.json({ id: body.email })
    );
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { createAppQueryClient } = await import("@/lib/react-query");
const { InviteMemberDialog } = await import("./invite-member-dialog");

const words = englishMessages.organization.invitations;
const codes = englishMessages.errors.apiCodes;

const renderDialog = (suggestedEmail?: string) => {
  const queryClient = createAppQueryClient();
  queryClient.setQueryData(roleOptions.queryKey, "owner");
  return render(
    <QueryClientProvider client={queryClient}>
      <AnalyticsContext value={noopAnalytics}>
        <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
          <AuthenticatedUserProvider user={USER}>
            <InviteMemberDialog suggestedEmail={suggestedEmail} />
          </AuthenticatedUserProvider>
        </IntlProvider>
      </AnalyticsContext>
    </QueryClientProvider>,
  );
};
type View = ReturnType<typeof renderDialog>;

const press = async (view: View, name: string | RegExp) => {
  const button = view.getAllByRole("button", { name }).at(-1);
  if (button === undefined) {
    throw new TypeError(`No button: ${String(name)}`);
  }
  await act(async () => {
    fireEvent.click(button);
  });
};
const openDialog = async (view: View) => {
  await press(view, englishMessages.common.invite);
  await view.findByRole("dialog");
};
const field = (view: View) => {
  const input = view.getByRole("textbox", { name: words.emailAddressesLabel });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected the address field to be an input");
  }
  return input;
};
const type = (view: View, value: string) =>
  fireEvent.change(field(view), { target: { value } });
const send = async (view: View) => await press(view, /^Send/u);
const listed = (view: View) =>
  within(view.getByRole("dialog"))
    .queryAllByRole("listitem")
    .map(({ textContent }) => textContent);
const gone = async (view: View) =>
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
const outcome = async (view: View, email: string, said: string) =>
  await waitFor(() =>
    expect(
      listed(view).some((row) => row.includes(email) && row.includes(said)),
    ).toBe(true),
  );

beforeEach(() => {
  answers = new Map();
  asked = [];
  directory = { invitations: [], members: [] };
});

afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
  mock.restore();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("a pasted list is invited in one go, one after another, in one role", async () => {
  const addToast = spyOn(stellaToast, "add");
  const first = Promise.withResolvers<Response>();
  answers.set("ana@firm.example", async () => await first.promise);
  const view = renderDialog();
  await openDialog(view);

  fireEvent.paste(field(view), {
    clipboardData: {
      getData: () => "Ana <ana@firm.example>; ben@firm.example",
    },
  });
  type(view, "carl@firm.example");
  await press(view, "Send 3 invitations");

  await waitFor(() => expect(asked).toHaveLength(1));
  await outcome(view, "ben@firm.example", words.outcomeNotSent);
  await act(async () => first.resolve(Response.json({ id: "ana" })));

  await gone(view);
  expect(asked.map(({ email, role }) => [email, role])).toEqual([
    ["ana@firm.example", "member"],
    ["ben@firm.example", "member"],
    ["carl@firm.example", "member"],
  ]);
  expect(addToast).toHaveBeenCalledTimes(1);
  expect(addToast).toHaveBeenCalledWith({
    title: "3 people invited",
    type: "success",
  });
});

test("an address that is none keeps the list back until it is put right", async () => {
  const view = renderDialog();
  await openDialog(view);

  type(view, "ana@firm.example, ben@firm");
  await send(view);
  expect(asked).toEqual([]);
  expect(field(view).value).toBe("ben@firm");
  expect(field(view).getAttribute("aria-invalid")).toBe("true");
  view.getByText("Not a valid email: ben@firm");

  type(view, "ben@firm.example, ana@firm.example");
  fireEvent.keyDown(field(view), { key: "Enter" });
  view.getByText("Already on the list: ana@firm.example");
  await send(view);
  await gone(view);
  expect(asked.map(({ email }) => email)).toEqual([
    "ana@firm.example",
    "ben@firm.example",
  ]);
});

test("members and people already invited are named and not asked again", async () => {
  directory = {
    invitations: [
      { email: "ben@firm.example", expiresAt: LATER, status: "pending" },
      { email: "carl@firm.example", expiresAt: LATER, status: "canceled" },
      { email: "dana@firm.example", expiresAt: EARLIER, status: "pending" },
    ],
    members: [{ user: { email: "Ana@firm.example" } }],
  };
  const view = renderDialog();
  await openDialog(view);
  type(view, "ana@firm.example, ben@firm.example");
  fireEvent.keyDown(field(view), { key: "Enter" });

  await outcome(view, "ana@firm.example", words.alreadyMember);
  await outcome(view, "ben@firm.example", words.alreadyInvited);
  await send(view);
  expect(asked).toEqual([]);

  // A canceled invitation and one that ran out leave room for a new one.
  type(view, "carl@firm.example, dana@firm.example");
  await send(view);
  await gone(view);
  expect(asked.map(({ email }) => email)).toEqual([
    "carl@firm.example",
    "dana@firm.example",
  ]);
});

test("each address says what became of it, and only the unsent are retried", async () => {
  answers = new Map([
    ["ben@firm.example", MEMBER],
    ["carl@firm.example", INVITED],
    ["dana@firm.example", refusal("DISPOSABLE_EMAIL_NOT_ALLOWED")],
    ["eva@firm.example", NO_ANSWER],
  ]);
  const view = renderDialog();
  await openDialog(view);
  type(
    view,
    "ana@firm.example ben@firm.example carl@firm.example dana@firm.example eva@firm.example fay@firm.example",
  );
  await send(view);

  await outcome(view, "ana@firm.example", words.outcomeInvited);
  await outcome(view, "ben@firm.example", words.alreadyMember);
  await outcome(view, "carl@firm.example", words.alreadyInvited);
  await outcome(view, "dana@firm.example", codes.disposableEmailNotAllowed);
  await outcome(view, "eva@firm.example", words.unconfirmedReason);
  // Without an answer nothing more is asked.
  await outcome(view, "fay@firm.example", words.outcomeNotSent);

  // The lost answer had come through: the server knows the address already.
  answers = new Map([["eva@firm.example", INVITED]]);
  asked = [];
  await press(view, "Retry 2 addresses");
  await outcome(view, "fay@firm.example", words.outcomeInvited);
  await outcome(view, "eva@firm.example", words.alreadyInvited);
  // The address the server will not take is no part of a retry.
  await outcome(view, "dana@firm.example", codes.disposableEmailNotAllowed);
  expect(asked.map(({ email }) => email)).toEqual([
    "eva@firm.example",
    "fay@firm.example",
  ]);
  // Never a resend: that is what lets the server refuse a second mail.
  expect(asked.every(({ resend }) => resend === undefined)).toBe(true);
  expect(view.queryByRole("button", { name: /^Retry/u })).toBeNull();
});

test.each([
  ["INVITATION_LIMIT_REACHED", 403, codes.invitationLimitReached],
  ["TOO_MANY", 429, englishMessages.errors.api.rateLimited],
])(
  "%s ends the list and leaves the rest unsent",
  async (code, status, said) => {
    answers.set("ana@firm.example", refusal(code, status));
    const view = renderDialog();
    await openDialog(view);
    type(view, "ana@firm.example, ben@firm.example");
    await send(view);
    await outcome(view, "ana@firm.example", said);
    await outcome(view, "ben@firm.example", words.outcomeNotSent);
    expect(asked).toHaveLength(1);
  },
);

test("a refused address goes back to the field with the rest of the list", async () => {
  answers = new Map([
    ["dana@firm.example", refusal("DISPOSABLE_EMAIL_NOT_ALLOWED")],
    ["eva@firm.example", refusal("DISPOSABLE_EMAIL_NOT_ALLOWED")],
    ["fay@firm.example", refusal("SOMETHING_ELSE", 403)],
  ]);
  const view = renderDialog();
  await openDialog(view);
  type(
    view,
    "ana@firm.example dana@firm.example eva@firm.example fay@firm.example gil@firm.example",
  );
  await send(view);
  // One person's refusal does not hold the next one back.
  await outcome(view, "gil@firm.example", words.outcomeInvited);
  await press(view, "Edit eva@firm.example");
  expect(field(view).value).toBe("eva@firm.example, dana@firm.example");
  expect(listed(view)).toEqual(["fay@firm.example"]);

  // Put right only in part: the other one is not asked for a second time, and
  // still says why.
  answers = new Map();
  asked = [];
  type(view, "eva@office.example, dana@firm.example");
  await press(view, "Send 2 invitations");
  await outcome(view, "eva@office.example", words.outcomeInvited);
  await outcome(view, "dana@firm.example", codes.disposableEmailNotAllowed);
  expect(asked.map(({ email }) => email)).toEqual([
    "fay@firm.example",
    "eva@office.example",
  ]);

  asked = [];
  await press(view, "Edit dana@firm.example");
  type(view, "dana@office.example");
  await send(view);
  await gone(view);
  expect(asked.map(({ email }) => email)).toEqual(["dana@office.example"]);
});

test("two presses in one moment send the list once", async () => {
  const view = renderDialog();
  await openDialog(view);
  type(view, "ana@firm.example");
  const button = view.getByRole("button", { name: /^Send/u });
  await act(async () => {
    button.click();
    button.click();
  });
  await gone(view);
  expect(asked).toHaveLength(1);
});

test("a wrong address does not run into the next one", async () => {
  const view = renderDialog();
  await openDialog(view);
  type(view, "bad");
  fireEvent.keyDown(field(view), { key: "," });
  expect(field(view).value).toBe("bad, ");
  type(view, `${field(view).value}ana@firm.example`);
  await send(view);
  expect(asked).toEqual([]);
  expect(field(view).value).toBe("bad");
});

test("a list pasted over selected text takes its place", async () => {
  const view = renderDialog();
  await openDialog(view);
  type(view, "wrong@firm.example");
  field(view).setSelectionRange(0, "wrong@firm.example".length);
  fireEvent.paste(field(view), {
    clipboardData: { getData: () => "right@firm.example" },
  });
  expect(listed(view)).toEqual(["right@firm.example"]);
  expect(field(view).value).toBe("");
});

test("a list closed on its way goes on and ends in a toast", async () => {
  const addToast = spyOn(stellaToast, "add");
  const first = Promise.withResolvers<Response>();
  answers.set("ana@firm.example", async () => await first.promise);
  answers.set("ben@firm.example", refusal("DISPOSABLE_EMAIL_NOT_ALLOWED"));
  const view = renderDialog();
  await openDialog(view);
  type(view, "ana@firm.example, ben@firm.example");
  await send(view);
  await waitFor(() => expect(asked).toHaveLength(1));
  await press(view, englishMessages.common.close);
  await gone(view);

  await act(async () => first.resolve(Response.json({ id: "ana" })));
  await waitFor(() => expect(addToast).toHaveBeenCalledTimes(1));
  expect(addToast).toHaveBeenCalledWith({
    description: "ben@firm.example",
    title: words.checkThese,
    type: "warning",
  });

  // What became of the list is still there to be read.
  await openDialog(view);
  await outcome(view, "ana@firm.example", words.outcomeInvited);
  await outcome(view, "ben@firm.example", codes.disposableEmailNotAllowed);
});

test.each([
  ["  person@example.com ", ["person@example.com"]],
  ["Person@Example.com", ["person@example.com"]],
  ["person", []],
  ["", []],
])("the search text %p opens the dialog with %p", async (search, expected) => {
  const view = renderDialog(search);
  await openDialog(view);
  expect(listed(view)).toEqual(expected);
  expect(field(view).value).toBe("");
  // What the dialog opened with is no unsaved change.
  await press(view, englishMessages.common.cancel);
  await gone(view);
});

test("typed addresses are not thrown away by one press on cancel", async () => {
  const view = renderDialog();
  await openDialog(view);
  type(view, "ana@firm.example");
  await press(view, englishMessages.common.cancel);
  expect(view.queryAllByRole("dialog").length).toBeGreaterThan(0);
});
