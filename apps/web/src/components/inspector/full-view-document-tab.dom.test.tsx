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

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { StrictMode } = await import("react");
const { cleanup, render } = await import("@testing-library/react");
const { startPageLoadForTest } =
  await import("@/components/inspector/full-view-document");
const { FullViewDocumentLifecycle, InspectorFileOpenLifecycle } =
  await import("@/components/inspector/full-view-document-tab");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");

const LETTER = { entityId: "letter", fieldId: "letter-v1" };
const CONTRACT = { entityId: "contract", fieldId: "contract-v1" };

const FullView = ({ entityId, fieldId }: typeof LETTER) => (
  <>
    <FullViewDocumentLifecycle entityId={entityId} key={entityId} />
    <InspectorFileOpenLifecycle
      entityId={entityId}
      fieldId={fieldId}
      fileLabel={`${entityId}.docx`}
      key={fieldId}
      mimeType={DOCX_MIME_TYPE}
      pdfFileId={null}
      propertyId="property"
      workspaceId="matter"
    />
  </>
);

const activeTab = () => useInspectorTabsStore.getState().activeId;

const MATTER = "/workspaces/matter";

const goTo = (path: string) => {
  window.history.replaceState(null, "", path);
};

/** How the browser says this page was loaded, and at which document. */
const loadPage = (type: NavigationTimingType, entityId: string) => {
  startPageLoadForTest();
  goTo(`${MATTER}/view/document?entity=${entityId}`);
  spyOn(performance, "getEntriesByType").mockReturnValue([
    Object.assign(performance.mark(window.location.href), { type }),
  ]);
};

beforeEach(() => {
  loadPage("navigate", LETTER.entityId);
});
afterEach(() => {
  cleanup();
  mock.restore();
  useInspectorTabsStore.setState({ tabs: [], activeId: null });
});
afterAll(unregisterDomEnvironment);

test("opening a document brings the tab it already has forward", () => {
  const view = render(<FullView {...LETTER} />);
  view.rerender(<FullView {...CONTRACT} />);
  expect(activeTab()).toBe(CONTRACT.fieldId);

  view.rerender(<FullView {...LETTER} />);
  expect(activeTab()).toBe(LETTER.fieldId);

  // Leaving the page and coming back opens the document again.
  useInspectorTabsStore.getState().setActive(CONTRACT.fieldId);
  goTo(MATTER);
  view.unmount();
  render(<FullView {...LETTER} />);
  expect(activeTab()).toBe(LETTER.fieldId);
});

test("a new page load on another document brings its tab forward", () => {
  render(<FullView {...CONTRACT} />).unmount();
  render(<FullView {...LETTER} />);
  useInspectorTabsStore.getState().setActive(CONTRACT.fieldId);
  cleanup();

  loadPage("navigate", LETTER.entityId);
  render(<FullView {...LETTER} />);
  expect(activeTab()).toBe(LETTER.fieldId);
});

test("a reload keeps the tab beside the document", () => {
  const view = render(<FullView {...CONTRACT} />);
  view.rerender(<FullView {...LETTER} />);
  useInspectorTabsStore.getState().setActive(CONTRACT.fieldId);
  view.unmount();

  loadPage("reload", LETTER.entityId);
  // Strict mode mounts the page twice, as development does.
  render(
    <StrictMode>
      <FullView {...LETTER} />
    </StrictMode>,
  );
  expect(activeTab()).toBe(CONTRACT.fieldId);
});

test("a new file of the open document keeps the tab beside it", () => {
  const view = render(<FullView {...CONTRACT} />);
  view.rerender(<FullView {...LETTER} />);
  useInspectorTabsStore.getState().setActive(CONTRACT.fieldId);

  view.rerender(<FullView {...LETTER} fieldId="letter-v2" />);
  expect(activeTab()).toBe(CONTRACT.fieldId);
});
