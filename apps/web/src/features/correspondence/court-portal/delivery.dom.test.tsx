import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { Dialog, DialogPopup } = await import("@stll/ui/dialog");
const messages = (await import("@/i18n/langs/en.json")).default;
const { COURT_PORTAL_NAME } = await import("../delivery-upload");
const { CourtPortalDelivery } = await import("./delivery");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const UploadForMatter = ({ matterId }: { matterId: string }) => {
  const [draft, setDraft] = useState("");
  return (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <Dialog open>
        <DialogPopup>
          <CourtPortalDelivery
            key={matterId}
            disabled={false}
            disabledReason=""
            draft={draft}
            onDraftChange={setDraft}
            onUpload={() => undefined}
          />
        </DialogPopup>
      </Dialog>
    </IntlProvider>
  );
};

test("pasted details stay visible when another matter is chosen", () => {
  const view = render(<UploadForMatter matterId="matter-a" />);
  fireEvent.click(view.getByRole("button", { name: COURT_PORTAL_NAME }));
  const label = messages.correspondence.courtPortal.details;
  const pasted = "Sygnatura: I C 12/26";
  fireEvent.change(view.getByLabelText(label), { target: { value: pasted } });

  view.rerender(<UploadForMatter matterId="matter-b" />);

  expect(view.getByLabelText(label)).toHaveProperty("value", pasted);
});
