import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";
import { useEntityDeletionStore } from "@/lib/workspaces/entity-deletion-store";
import { useQuickEntryStore } from "@/lib/workspaces/quick-entry-store";

// No popup mounted, so no closing animation will call finishClosing.
const pendingForm = (store: {
  returnFocus: { readonly current: HTMLElement | null };
  closeDialog: () => void;
  finishClosing: () => void;
}) => ({
  finalFocus: () => store.returnFocus.current,
  close: () => {
    store.closeDialog();
    store.finishClosing();
  },
});

export const pendingTimeEntry = () => ({
  ...pendingForm(useQuickEntryStore.getState()),
  partLabel: "common.logTime" as const,
});

export const pendingMatter = () => ({
  ...pendingForm(useCreateMatterStore.getState()),
  partLabel: "common.newMatter" as const,
});

export const pendingDeletion = () => {
  const { requests, close, finishClosing } = useEntityDeletionStore.getState();
  const first = requests.at(0);
  return first
    ? {
        partLabel: "settings.organization.auditLogsActionDelete" as const,
        finalFocus: () => first.returnFocus ?? null,
        close: () => {
          close(first.id);
          finishClosing(first.id);
        },
      }
    : null;
};
