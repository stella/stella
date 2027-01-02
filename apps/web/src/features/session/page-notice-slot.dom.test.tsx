import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { type PageNotice, pageNotices } from "@/lib/account/page-notices";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { Sheet, SheetFooter, SheetHeader, SheetPopup, SheetTitle } =
  await import("@stll/ui/sheet");
const { PageNoticeSlot } = await import("./page-notice-slot");

const NONE = pageNotices.getInitialState();
type NoticeKind = Exclude<keyof typeof NONE, "heldBusy">;

/** Total over the notices, so one added later has to stand here as well. */
const KINDS = {
  expired: "Sign in to continue",
  held: "Another organization is open",
  sso: "Sign in through your organization",
  twoFactor: "Set up the second step",
  step: "No connection",
} as const satisfies Record<NoticeKind, string>;

const CASES = Object.entries(KINDS).flatMap(([kind, title]) => [
  { kind, title, layer: "without a footer", hasFooter: false },
  { kind, title, layer: "with a footer", hasFooter: true },
]);

const SHEET = {
  title: "Document",
  content: "Text",
  edit: "Edit",
  save: "Save",
};

afterEach(() => {
  cleanup();
  act(() => pageNotices.setState(NONE, true));
});
afterAll(async () => await unregisterDomEnvironment());

test("a sheet that opens under a notice starts on its main action, not on the way out", async () => {
  const onClick = () => undefined;
  act(() =>
    pageNotices.setState({
      held: {
        title: KINDS.held,
        description: undefined,
        action: {
          label: "Switch back",
          onClick,
          alternative: { label: "Continue elsewhere", onClick },
        },
      },
    }),
  );
  render(
    <>
      <PageNoticeSlot />
      <Sheet defaultOpen>
        <SheetPopup showCloseButton={false}>
          <SheetHeader>
            <SheetTitle>{SHEET.title}</SheetTitle>
          </SheetHeader>
          <button type="button">{SHEET.edit}</button>
        </SheetPopup>
      </Sheet>
    </>,
  );
  const sheet = await screen.findByRole("dialog", { name: "Document" });
  const main = within(sheet).getByRole("button", { name: "Switch back" });
  await waitFor(() => expect(document.activeElement).toBe(main));
  expect(
    within(sheet)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["Switch back", "Continue elsewhere", "Edit"]);
});

test("a slow step leaves the page and its current banner in place", () => {
  render(
    <PageNoticeSlot>
      <div>{SHEET.content}</div>
    </PageNoticeSlot>,
  );
  const banner = screen.getByText(SHEET.content);
  expect(screen.queryByRole("status")).toBeNull();
  act(() =>
    pageNotices.setState({
      step: { title: "Loading", description: undefined },
    }),
  );
  expect(screen.getByText(SHEET.content)).toBe(banner);
  expect(screen.queryByRole("alert")).toBeNull();
  const status = screen.getByRole("status");
  expect(status.textContent).toBe("Loading");
  expect(status.closest(".fixed")).not.toBeNull();
  act(() => pageNotices.setState({ step: null }));
  expect(screen.queryByRole("status")).toBeNull();
  expect(status.isConnected).toBe(true);
  expect(status.textContent).toBe("");
  expect(screen.getByText(SHEET.content)).toBe(banner);
});

test("progress stays visible alongside the second factor notice", () => {
  render(<PageNoticeSlot />);
  act(() =>
    pageNotices.setState({
      twoFactor: { title: KINDS.twoFactor, description: undefined },
      step: { title: "Loading", description: undefined },
    }),
  );
  expect(screen.getByRole("status").textContent).toBe("Loading");
  expect(screen.getByRole("alert").textContent).toContain(KINDS.twoFactor);
});

test("a long name is cut inside its button, and the button still says all of it", () => {
  const name = "Harbrook, Lindqvist & Partners International";
  const label = `Continue in ${name}`;
  render(<PageNoticeSlot />);
  act(() =>
    pageNotices.setState({
      held: {
        title: KINDS.held,
        description: undefined,
        action: { label, name, onClick: () => undefined },
      },
    }),
  );
  const button = screen.getByRole("button", { name: label });
  expect(button.textContent).toBe(label);
  expect(within(button).getByText(name).className).toContain("truncate");
  expect(within(button).getByText("Continue in").className).toBe("shrink-0");
  // Beside the main action the button itself has to give way.
  expect(button.classList.contains("shrink")).toBe(true);
  expect(button.classList.contains("shrink-0")).toBe(false);
});

test("a name that also occurs in the words before it is found at the end", () => {
  render(<PageNoticeSlot />);
  act(() =>
    pageNotices.setState({
      held: {
        title: KINDS.held,
        description: undefined,
        action: {
          label: "Continue in in",
          name: "in",
          onClick: () => undefined,
        },
      },
    }),
  );
  const button = screen.getByRole("button", { name: "Continue in in" });
  expect(within(button).getByText("in").className).toContain("truncate");
  expect(within(button).getByText("Continue in").className).toBe("shrink-0");
});

test.each(CASES)(
  "the $kind notice stands in an open sheet $layer, its action within reach",
  async ({ kind, title, hasFooter }) => {
    const onClick = mock(() => undefined);
    const notice: PageNotice = {
      title,
      description: undefined,
      action: { label: "Go on", onClick },
    };
    render(
      <>
        <PageNoticeSlot />
        <Sheet defaultOpen>
          <SheetPopup showCloseButton={false}>
            <SheetHeader>
              <SheetTitle>{SHEET.title}</SheetTitle>
            </SheetHeader>
            <div data-testid="content">{SHEET.content}</div>
            {hasFooter && <SheetFooter>{SHEET.save}</SheetFooter>}
          </SheetPopup>
        </Sheet>
      </>,
    );
    act(() => pageNotices.setState({ [kind]: notice }));

    const sheet = await screen.findByRole("dialog", { name: "Document" });
    const alert = within(sheet).getByRole("alert");
    expect(alert.textContent).toContain(title);
    const content = within(sheet).getByTestId("content");
    expect(alert.compareDocumentPosition(content)).toBe(
      hasFooter
        ? Node.DOCUMENT_POSITION_PRECEDING
        : Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(alert.classList.contains(hasFooter ? "border-t" : "border-b")).toBe(
      true,
    );

    fireEvent.click(within(alert).getByRole("button", { name: "Go on" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  },
);
