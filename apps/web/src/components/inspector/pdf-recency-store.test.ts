import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { usePdfRecencyStore } from "@/components/inspector/pdf-recency-store";

const pdfTab = (id: string) =>
  ({
    entityId: `entity-${id}`,
    fileName: `${id}.pdf`,
    id,
    label: `${id}.pdf`,
    pdfFileId: null,
    type: "pdf",
    workspaceId: "matter-1",
  }) as const;

const activate = (activeId: string | null) => {
  useInspectorTabsStore.setState({ activeId });
};

beforeEach(() => {
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
  usePdfRecencyStore.setState({ ids: [] });
  useInspectorTabsStore.setState({
    tabs: ["a", "b", "c", "d"].map(pdfTab),
    activeId: null,
  });
});

// Both stores are module singletons other suites in the same process read.
afterEach(() => {
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
  usePdfRecencyStore.setState(usePdfRecencyStore.getInitialState(), true);
});

describe("PDF recency store", () => {
  test("follows activations, most recent first, capped at the mounted limit", () => {
    for (const id of ["a", "b", "c", "d"]) {
      activate(id);
    }
    expect(usePdfRecencyStore.getState().ids).toEqual(["d", "c", "b"]);

    activate("b");
    expect(usePdfRecencyStore.getState().ids).toEqual(["b", "d", "c"]);
  });

  test("drops a closed tab and keeps the order when no PDF is active", () => {
    for (const id of ["a", "b", "c"]) {
      activate(id);
    }
    useInspectorTabsStore.setState({
      tabs: ["a", "c", "d"].map(pdfTab),
      activeId: null,
    });
    expect(usePdfRecencyStore.getState().ids).toEqual(["c", "a"]);
  });

  test("keeps the same list when an update changes nothing it reads", () => {
    activate("a");
    const before = usePdfRecencyStore.getState().ids;
    useInspectorTabsStore.setState({ activationSeq: 99 });
    activate("a");
    expect(usePdfRecencyStore.getState().ids).toBe(before);
  });
});
