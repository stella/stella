import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { cleanup, render } = await import("@testing-library/react");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { DocumentPanelFacet } = await import("./document-panel-facet");

const FIELD_ID = "field-contract";

const facet = () => {
  const tab = useInspectorTabsStore
    .getState()
    .tabs.find(({ id }) => id === FIELD_ID);
  return tab?.type === "pdf" ? tab.facet : undefined;
};

beforeEach(() => {
  useInspectorTabsStore.getState().openFile({
    id: FIELD_ID,
    entityId: "entity-contract",
    label: "Supply agreement",
    fileName: "supply-agreement.pdf",
    mimeType: "application/pdf",
    pdfFileId: null,
    workspaceId: "workspace-1",
    facet: "metadata",
  });
});

afterEach(() => {
  cleanup();
  useInspectorTabsStore.getState().closeAll();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("an address that names the versions opens on them", () => {
  render(<DocumentPanelFacet fieldId={FIELD_ID} panel="versions" />);
  expect(facet()).toBe("versions");
});

test("a page already open turns to the versions once its address names them", () => {
  const page = render(
    <DocumentPanelFacet fieldId={FIELD_ID} panel={undefined} />,
  );
  expect(facet()).toBe("metadata");
  page.rerender(<DocumentPanelFacet fieldId={FIELD_ID} panel="versions" />);
  expect(facet()).toBe("versions");
});

test("a facet chosen since stays when the page renders again", () => {
  const page = render(
    <DocumentPanelFacet fieldId={FIELD_ID} panel="versions" />,
  );
  useInspectorTabsStore.getState().setFileFacet(FIELD_ID, "metadata");
  page.rerender(<DocumentPanelFacet fieldId={FIELD_ID} panel="versions" />);
  page.rerender(<DocumentPanelFacet fieldId={FIELD_ID} panel={undefined} />);
  expect(facet()).toBe("metadata");
});
