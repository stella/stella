import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { pageNotices } from "@/lib/account/page-notices";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { UnconfirmedDocumentNotice } = await import("./kept-document-notice");
const { DocxSuggestionsQueryStatus } =
  await import("./docx-suggestions-query-status");

const { common, errors, folio } = messages;

const setHeld = (held: boolean) =>
  act(() =>
    pageNotices.setState({
      held: held ? { title: "Held", description: undefined } : null,
    }),
  );

const show = (element: ReactElement) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      {element}
    </IntlProvider>,
  );

afterEach(() => {
  cleanup();
  setHeld(false);
});
afterAll(async () => await unregisterDomEnvironment());

const press = () => undefined;
const other = messages.session.otherOrganization;

test.each([
  {
    state: "with the way back",
    notice: {
      title: other.title,
      description: undefined,
      action: {
        label: other.switchBack,
        onClick: press,
        alternative: { label: other.continueIn, onClick: press },
      },
    },
  },
  {
    state: "whose way back was refused",
    notice: {
      title: other.title,
      description: undefined,
      action: { label: other.continueIn, onClick: press },
    },
  },
  {
    state: "that needs another sign-in",
    notice: {
      title: other.title,
      description: other.signInToSaveUnnamed,
      action: { label: messages.session.signIn, onClick: press },
    },
  },
  {
    state: "without any way on yet",
    notice: { title: other.title, description: undefined },
  },
])("a held page $state offers a copy of the unsaved text", ({ notice }) => {
  show(
    <UnconfirmedDocumentNotice
      copy={{ isDownloading: false, onDownload: async () => undefined }}
      retry={async () => undefined}
    />,
  );
  act(() => pageNotices.setState({ held: notice }));
  expect(
    screen.getByRole("button", { name: common.downloadCopy }),
  ).toBeDefined();
  expect(screen.queryByRole("button", { name: common.tryAgain })).toBeNull();
});

test("a held page keeps the warning about unsaved text and offers a copy in place of a retry", async () => {
  const onDownload = mock(async () => await Promise.resolve());
  const retry = mock(async () => await Promise.resolve());
  show(
    <UnconfirmedDocumentNotice
      copy={{ isDownloading: false, onDownload }}
      retry={retry}
    />,
  );
  expect(screen.getByText(folio.unsavedCopyNotKeptDescription)).toBeDefined();
  expect(screen.getByRole("button", { name: common.tryAgain })).toBeDefined();
  expect(
    screen.queryByRole("button", { name: common.downloadCopy }),
  ).toBeNull();

  setHeld(true);
  expect(screen.getByText(folio.unsavedCopyOnlyInWindow)).toBeDefined();
  expect(screen.queryByText(folio.unsavedCopyNotKeptDescription)).toBeNull();
  expect(screen.queryByRole("button", { name: common.tryAgain })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: common.downloadCopy }));
  await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
  expect(retry).not.toHaveBeenCalled();

  setHeld(false);
  expect(screen.getByRole("button", { name: common.tryAgain })).toBeDefined();
});

test("a held page leaves a refused read of the suggestions to its notice", () => {
  show(
    <DocxSuggestionsQueryStatus
      view={{
        type: "error",
        error: new TypeError("Refused"),
        retry: () => panic("Nothing asks for the suggestions again here"),
      }}
    />,
  );
  expect(screen.getByRole("alert").textContent).toContain(errors.actionFailed);

  setHeld(true);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: common.retry })).toBeNull();

  setHeld(false);
  expect(screen.getByRole("button", { name: common.retry })).toBeDefined();
});
