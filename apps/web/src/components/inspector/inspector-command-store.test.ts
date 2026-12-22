import { beforeEach, describe, expect, test } from "bun:test";

import { requestInspectorRename } from "@/components/inspector/inspector-actions";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import {
  selectInspectorTab,
  toggleInspectorPane,
} from "@/components/inspector/inspector-tab-selection";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { createChatThreadId } from "@/lib/chat-thread-ref";

beforeEach(() => {
  useInspectorCommandStore.setState({
    desktopOpenAttention: null,
    pendingRenameTabId: null,
    pendingComposerFocus: null,
    pendingBlockScroll: null,
    blockScrollSeq: 0,
    pendingPdfPageScroll: null,
    pdfPassage: null,
    pendingDocxEditTabId: null,
  });
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
});

describe("inspector commands", () => {
  test("a rename request activates its tab and queues one command", () => {
    const store = useInspectorTabsStore.getState();
    store.openTask({ taskId: "tab-1", workspaceId: "matter-1" });
    store.openTask({ taskId: "tab-2", workspaceId: "matter-1" });
    const activationSeq = useInspectorTabsStore.getState().activationSeq;
    requestInspectorRename("tab-1");

    expect(useInspectorTabsStore.getState().activeId).toBe("tab-1");
    expect(useInspectorTabsStore.getState().activationSeq).toBe(
      activationSeq + 1,
    );
    expect(useInspectorCommandStore.getState().pendingRenameTabId).toBe(
      "tab-1",
    );
  });

  describe("the caret for a docked chat", () => {
    const requestedFor = () =>
      useInspectorCommandStore.getState().pendingComposerFocus?.tabId;
    const openChat = (
      focus: (typeof INSPECTOR_FOCUS_INTENT)[keyof typeof INSPECTOR_FOCUS_INTENT],
    ) => {
      const id = createChatThreadId();
      useInspectorTabsStore.getState().openChat({ id, focus });
      return id;
    };

    test("is asked for by opening, picking and unfolding, never by a page", () => {
      const seeded = openChat(INSPECTOR_FOCUS_INTENT.ifIdle);
      expect(requestedFor()).toBeUndefined();
      const revealed = openChat(INSPECTOR_FOCUS_INTENT.reveal);
      expect(useInspectorTabsStore.getState().activeId).toBe(revealed);
      expect(requestedFor()).toBeUndefined();

      const opened = openChat(INSPECTOR_FOCUS_INTENT.claim);
      expect(requestedFor()).toBe(opened);
      selectInspectorTab(seeded);
      expect(requestedFor()).toBe(seeded);
      toggleInspectorPane();
      expect(requestedFor()).toBeUndefined();
      toggleInspectorPane();
      expect(requestedFor()).toBe(seeded);
    });

    test("is no longer asked for once another tab is in front", () => {
      const first = openChat(INSPECTOR_FOCUS_INTENT.ifIdle);
      const second = openChat(INSPECTOR_FOCUS_INTENT.claim);
      useInspectorTabsStore.setState({ activeId: first });
      expect(requestedFor()).toBeUndefined();
      useInspectorTabsStore.setState({ activeId: second });
      expect(requestedFor()).toBeUndefined();
    });
  });

  test("reconciliation clears only commands owned by missing tabs", () => {
    const commands = useInspectorCommandStore.getState();
    commands.requestRename("missing-tab");
    commands.requestDocxEdit("missing-tab");
    commands.requestDesktopOpenAttention("missing-tab");
    commands.requestBlockScroll({ tabId: "open-tab", blockId: "block-1" });
    commands.requestPdfPageScroll({ tabId: "open-tab", pageNumber: 7 });

    commands.clearCommandsForMissingTabs(new Set(["open-tab"]));

    expect(useInspectorCommandStore.getState().pendingRenameTabId).toBeNull();
    expect(useInspectorCommandStore.getState().pendingDocxEditTabId).toBeNull();
    expect(useInspectorCommandStore.getState().desktopOpenAttention).toBeNull();
    expect(useInspectorCommandStore.getState().pendingBlockScroll).toEqual({
      tabId: "open-tab",
      blockId: "block-1",
      text: undefined,
      seq: 1,
    });
    expect(useInspectorCommandStore.getState().pendingPdfPageScroll).toEqual({
      tabId: "open-tab",
      pageNumber: 7,
    });
  });

  test("a PDF passage stays while its tab is open and leaves when it closes", () => {
    const tabs = useInspectorTabsStore.getState();
    tabs.openTask({ taskId: "pdf-tab", workspaceId: "matter-1" });
    tabs.openTask({ taskId: "other-tab", workspaceId: "matter-1" });
    const commands = useInspectorCommandStore.getState();
    commands.requestPdfPassage({ tabId: "pdf-tab", text: "first passage" });
    commands.requestPdfPassage({ tabId: "pdf-tab", text: "first passage" });
    expect(useInspectorCommandStore.getState().pdfPassage).toEqual({
      tabId: "pdf-tab",
      text: "first passage",
      seq: 2,
    });

    useInspectorTabsStore.getState().closeTab("other-tab");
    expect(useInspectorCommandStore.getState().pdfPassage?.seq).toBe(2);

    useInspectorTabsStore.getState().closeTab("pdf-tab");
    expect(useInspectorCommandStore.getState().pdfPassage).toBeNull();
  });

  test("a page citation replaces the passage highlighted in the same file", () => {
    const commands = useInspectorCommandStore.getState();
    commands.requestPdfPassage({ tabId: "pdf-tab", text: "first passage" });
    commands.requestPdfPageScroll({ tabId: "other-tab", pageNumber: 2 });
    expect(useInspectorCommandStore.getState().pdfPassage?.tabId).toBe(
      "pdf-tab",
    );

    commands.requestPdfPageScroll({ tabId: "pdf-tab", pageNumber: 3 });
    expect(useInspectorCommandStore.getState().pdfPassage).toBeNull();
  });

  test("asking for the same block twice is two distinguishable requests", () => {
    const commands = useInspectorCommandStore.getState();
    commands.requestBlockScroll({ tabId: "field-1", blockId: "block-1" });
    const first = useInspectorCommandStore.getState().pendingBlockScroll;
    commands.clearPendingBlockScroll(first?.seq ?? -1);
    expect(useInspectorCommandStore.getState().pendingBlockScroll).toBeNull();

    commands.requestBlockScroll({ tabId: "field-1", blockId: "block-1" });
    const second = useInspectorCommandStore.getState().pendingBlockScroll;

    expect(second?.blockId).toBe("block-1");
    expect(second?.seq).toBe((first?.seq ?? 0) + 1);
  });

  test("a stale acknowledgement never swallows a newer block-scroll request", () => {
    const commands = useInspectorCommandStore.getState();
    commands.requestBlockScroll({ tabId: "field-1", blockId: "block-1" });
    const stale = useInspectorCommandStore.getState().pendingBlockScroll;
    commands.requestBlockScroll({ tabId: "field-1", blockId: "block-2" });

    commands.clearPendingBlockScroll(stale?.seq ?? -1);

    expect(
      useInspectorCommandStore.getState().pendingBlockScroll?.blockId,
    ).toBe("block-2");
  });

  test("a PDF page request remains bound to its exact file tab", () => {
    const commands = useInspectorCommandStore.getState();
    commands.requestPdfPageScroll({ tabId: "field-2", pageNumber: 12 });

    expect(useInspectorCommandStore.getState().pendingPdfPageScroll).toEqual({
      tabId: "field-2",
      pageNumber: 12,
    });

    commands.clearPendingPdfPageScroll();
    expect(useInspectorCommandStore.getState().pendingPdfPageScroll).toBeNull();
  });

  test("desktop-open attention clears only the matching pulse", () => {
    const commands = useInspectorCommandStore.getState();
    commands.requestDesktopOpenAttention("file-1");
    const firstSequence =
      useInspectorCommandStore.getState().desktopOpenAttention?.sequence;
    commands.requestDesktopOpenAttention("file-1");

    if (firstSequence === undefined) {
      throw new Error("Expected a desktop-open attention sequence");
    }
    commands.clearDesktopOpenAttention(firstSequence);

    expect(useInspectorCommandStore.getState().desktopOpenAttention).toEqual({
      fieldId: "file-1",
      sequence: firstSequence + 1,
    });

    commands.clearDesktopOpenAttention(firstSequence + 1);
    expect(useInspectorCommandStore.getState().desktopOpenAttention).toBeNull();
  });
});
