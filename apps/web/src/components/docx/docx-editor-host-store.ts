/**
 * The hosted DOCX editor's registry, plus the DOM handles the host needs to
 * move the live editor between slots. The decisions live in
 * `docx-editor-host.logic.ts`; this module only holds them and owns the
 * sweep timer.
 */

import { Result } from "better-result";
import { create } from "zustand";

import { Temporal } from "@stll/time";

import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";

import {
  claimDocxEditorSlot,
  DOCX_EDITOR_RELEASE_GRACE_MS,
  DOCX_EDITOR_SLOT,
  docxEditorHostKey,
  EMPTY_DOCX_EDITOR_REGISTRY,
  finishDocxEditorRelease,
  nextDocxEditorSweepAt,
  releaseDocxEditorSlot,
  selectMountedDocxEditorClaim,
  sweepDocxEditorRegistry,
} from "./docx-editor-host.logic";
import type {
  DocxEditorClaim,
  DocxEditorDocument,
  DocxEditorHostEntry,
  DocxEditorHostRegistry,
  DocxEditorSlotName,
} from "./docx-editor-host.logic";

/** Assigned once per slot mount so a release names exactly what it claimed. */
let slotSequence = 0;
export const nextDocxEditorSlotSequence = (): number => {
  slotSequence += 1;
  return slotSequence;
};

const slotElementKey = (hostKey: string, slot: DocxEditorSlotName): string =>
  `${hostKey}#${slot}`;

type DocxEditorHostState = {
  registry: DocxEditorHostRegistry;
  /** Where each slot's empty target div is, once it has mounted. */
  slotElements: Readonly<Record<string, HTMLElement>>;
  /** Which slot each instance's DOM node currently sits in. A slot draws its
   *  loading shell until its editor or load notice has landed in it. */
  attachedSlots: Readonly<Record<string, DocxEditorSlotName>>;
};

type DocxEditorHostActions = {
  claimSlot: (hostKey: string, claim: DocxEditorClaim) => void;
  releaseSlot: (args: {
    hostKey: string;
    sequence: number;
    slot: DocxEditorSlotName;
  }) => void;
  /** `element: null` releases, and only if the slot still holds the element the
   *  caller registered — a fast remount otherwise clears the new one. */
  setSlotElement: (args: {
    element: HTMLElement | null;
    hostKey: string;
    released?: HTMLElement | null;
    slot: DocxEditorSlotName;
  }) => void;
  setAttachedSlot: (hostKey: string, slot: DocxEditorSlotName | null) => void;
};

export const useDocxEditorHostStore = create<
  DocxEditorHostState & DocxEditorHostActions
>()((set) => ({
  registry: EMPTY_DOCX_EDITOR_REGISTRY,
  slotElements: {},
  attachedSlots: {},

  claimSlot: (hostKey, claim) => {
    set((state) => ({
      registry: claimDocxEditorSlot(state.registry, { claim, hostKey }),
    }));
  },

  releaseSlot: ({ hostKey, sequence, slot }) => {
    set((state) => ({
      registry: releaseDocxEditorSlot(state.registry, {
        hostKey,
        now: Temporal.Now.instant().epochMilliseconds,
        sequence,
        slot,
      }),
    }));
    armSweep();
  },

  setSlotElement: ({ element, hostKey, released, slot }) => {
    const key = slotElementKey(hostKey, slot);
    set((state) => {
      if (element === null) {
        const held = state.slotElements[key];
        if (
          held === undefined ||
          (released !== null && released !== undefined && held !== released)
        ) {
          return state;
        }
        const { [key]: _dropped, ...rest } = state.slotElements;
        return { slotElements: rest };
      }
      if (state.slotElements[key] === element) {
        return state;
      }
      return { slotElements: { ...state.slotElements, [key]: element } };
    });
  },

  setAttachedSlot: (hostKey, slot) => {
    set((state) => {
      if (slot === null) {
        const { [hostKey]: _released, ...attachedSlots } = state.attachedSlots;
        return { attachedSlots };
      }
      return state.attachedSlots[hostKey] === slot
        ? state
        : { attachedSlots: { ...state.attachedSlots, [hostKey]: slot } };
    });
  },
}));

const finishRelease = async (hostKey: string, entry: DocxEditorHostEntry) => {
  const actions = entry.hostActionsRef.current;
  // A slot released before the lazy editor loaded has no session to finish.
  const result = await Result.tryPromise(async () =>
    actions ? await actions.leave() : true,
  );
  useDocxEditorHostStore.setState((state) => {
    const registry = finishDocxEditorRelease(state.registry, {
      hostKey,
      entry,
      saved: Result.isOk(result) && result.value,
    });
    if (state.registry === registry) {
      return state;
    }
    const { [hostKey]: _released, ...attachedSlots } = state.attachedSlots;
    return { registry, attachedSlots };
  });
  if (Result.isError(result)) {
    getAnalytics().captureError(result.error, {
      fingerprintKey: "docx-editor-host:finish-release",
      scope: { type: "handler", handlerId: "docx-editor-host.finish-release" },
    });
  }
};

/**
 * Goes on once the document is safe. The editor of a tab outlives the tab for
 * a moment, so without this a document that could not be stored would vanish
 * from view first and be found unsaved afterwards.
 */
export const requestDocxEditorLeave = ({
  document,
  proceed,
}: {
  document: Omit<DocxEditorDocument, "propertyId">;
  proceed: () => void;
}) => {
  const entry =
    useDocxEditorHostStore.getState().registry[docxEditorHostKey(document)];
  const actions = entry?.hostActionsRef.current;
  if (
    // Still shown on the page behind the panel: closing the panel ends nothing.
    entry?.claims.some(({ slot }) => slot === DOCX_EDITOR_SLOT.main) === true ||
    !actions?.holdsUnsavedWork()
  ) {
    proceed();
    return;
  }
  detached(
    actions.leave().then((left) => {
      if (left) {
        proceed();
      }
      return undefined;
    }),
    "docx-editor-host.request-leave",
  );
};

/** Whether the document was closed: the host finishes it by itself, and nobody
 *  has an editor left to go back to. */
export const isDocxEditorReleased = (
  document: Omit<DocxEditorDocument, "propertyId">,
): boolean => {
  const entry =
    useDocxEditorHostStore.getState().registry[docxEditorHostKey(document)];
  return entry !== undefined && entry.releasedAt !== null;
};

export const retryDocxEditorRelease = async (hostKey: string) => {
  const { registry } = useDocxEditorHostStore.getState();
  const entry = registry[hostKey];
  if (entry?.releasedAt !== "failed") {
    return;
  }
  const retry = { ...entry, releasedAt: "finishing" } as const;
  useDocxEditorHostStore.setState({
    registry: { ...registry, [hostKey]: retry },
  });
  await finishRelease(hostKey, retry);
};

export const finishReleasedDocxEditors = async (now: number) => {
  const pending: Promise<void>[] = [];
  const before = useDocxEditorHostStore.getState().registry;
  const registry = sweepDocxEditorRegistry(before, {
    graceMs: DOCX_EDITOR_RELEASE_GRACE_MS,
    now,
  });
  if (registry !== before) {
    useDocxEditorHostStore.setState({ registry });
    for (const [key, entry] of Object.entries(registry)) {
      if (entry !== before[key] && entry.releasedAt === "finishing") {
        pending.push(finishRelease(key, entry));
      }
    }
  }
  await Promise.all(pending);
};

let sweepTimer: ReturnType<typeof setTimeout> | null = null;

/** One timer for the whole registry, re-armed for the earliest deadline. */
const armSweep = () => {
  if (sweepTimer !== null) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
  const due = nextDocxEditorSweepAt(
    useDocxEditorHostStore.getState().registry,
    DOCX_EDITOR_RELEASE_GRACE_MS,
  );
  if (due === null) {
    return;
  }
  sweepTimer = setTimeout(
    () => {
      sweepTimer = null;
      const now = Temporal.Now.instant().epochMilliseconds;
      detached(
        finishReleasedDocxEditors(now),
        "docx-editor-host.finish-release",
      );
      armSweep();
    },
    Math.max(0, due - Temporal.Now.instant().epochMilliseconds),
  );
};

export const selectDocxEditorHostKeys = (
  state: DocxEditorHostState,
): readonly string[] => Object.keys(state.registry);

/**
 * The claim the instance renders under. Read against the slots that have
 * registered their element, so the claim and the DOM node the editor is moved
 * into always name the same slot.
 */
export const selectDocxEditorClaim = (
  state: DocxEditorHostState,
  hostKey: string,
): DocxEditorClaim | null =>
  selectMountedDocxEditorClaim(
    state.registry[hostKey],
    (slot) => state.slotElements[slotElementKey(hostKey, slot)] !== undefined,
  );

export const selectDocxEditorSlotElement = (
  state: DocxEditorHostState,
  hostKey: string,
  slot: DocxEditorSlotName | undefined,
): HTMLElement | null =>
  slot === undefined
    ? null
    : (state.slotElements[slotElementKey(hostKey, slot)] ?? null);
