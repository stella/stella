import { useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { browserSiteGrantHost } from "@stll/api-contract/browser-site-grants";
import type { BrowserSiteNoteKind } from "@stll/api-contract/browser-site-notes";
import { stripDirectionalControls } from "@stll/ui/bidi-text";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { GlobeIcon, StickyNoteIcon } from "@stll/ui/icons";
import {
  ItemRow,
  type RowAction,
  RowsSection,
  type RowStatusTone,
} from "@stll/ui/rows";

import {
  type BrowserSiteGrant,
  browserSiteGrantsOptions,
  deleteBrowserSiteGrant,
} from "@/features/chat/browser-control/browser-site-grants";
import {
  type BrowserSiteNote,
  browserSiteNotesOptions,
  deleteBrowserSiteNote,
  deleteBrowserSiteNotesForSite,
} from "@/features/chat/browser-control/browser-site-notes";
import { chatKeys } from "@/features/chat/chat-query-contract";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceMutation } from "@/lib/workspace-realtime";

/**
 * One website chat's browser works on for the member: its standing approval,
 * when they gave one, and the research notes the agent keeps about how it
 * works. Either may exist without the other.
 */
type BrowserSite = {
  origin: string;
  grant: BrowserSiteGrant | null;
  notes: readonly BrowserSiteNote[];
};

type BrowserSitesData = { visible: readonly BrowserSite[] };

/** The websites matching the page's search, by host and origin. */
export const useBrowserSites = (query: string): BrowserSitesData => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const grantsView = queryView(
    useQuery(browserSiteGrantsOptions({ activeOrganizationId, userId })),
  );
  const notesView = queryView(
    useQuery(browserSiteNotesOptions({ activeOrganizationId, userId })),
  );
  useQueryViewError(grantsView, "BrowserSitesGroup:query");
  useQueryViewError(notesView, "BrowserSitesGroup:notes-query");
  const grants = grantsView.type === "items" ? grantsView.items.grants : [];
  const noted = notesView.type === "items" ? notesView.items.sites : [];
  const sites = new Map<string, BrowserSite>();
  for (const grant of grants) {
    sites.set(grant.origin, { origin: grant.origin, grant, notes: [] });
  }
  for (const site of noted) {
    sites.set(site.origin, {
      origin: site.origin,
      grant: sites.get(site.origin)?.grant ?? null,
      notes: site.notes,
    });
  }
  return {
    visible: [...sites.values()]
      .toSorted((a, b) => (a.origin < b.origin ? -1 : 1))
      .filter((site) =>
        matchesConnectionQuery(query, [
          browserSiteGrantHost(site.origin),
          site.origin,
        ]),
      ),
  };
};

/**
 * The websites chat's browser works on: where its actions run without
 * asking (added from a browser approval card), and where the agent keeps
 * research notes. Hidden while none match: this list is where an approval is
 * taken back and notes are reviewed and removed.
 */
export const BrowserSitesGroup = ({
  sites: { visible: sites },
}: {
  sites: BrowserSitesData;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  if (sites.length === 0) {
    return null;
  }

  return (
    <RowsSection
      title={t("settings.connections.browserSitesTitle")}
      description={t("settings.connections.browserSitesDescription")}
      count={format.number(sites.length)}
    >
      {sites.map((site) => (
        <BrowserSiteRow key={site.origin} site={site} />
      ))}
    </RowsSection>
  );
};

const NOTE_KIND_LABEL_KEYS = {
  works: "settings.connections.browserSiteNoteKinds.works",
  failed: "common.failed",
  fixed: "settings.connections.browserSiteNoteKinds.fixed",
} as const satisfies Record<BrowserSiteNoteKind, TranslationKey>;

const NOTE_KIND_TONES = {
  works: "ok",
  failed: "attention",
  fixed: "inactive",
} as const satisfies Record<BrowserSiteNoteKind, RowStatusTone>;

const BrowserSiteRow = ({ site }: { site: BrowserSite }) => {
  const t = useTranslations();
  const format = useFormatter();
  const queryClient = useQueryClient();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const [notesOpen, setNotesOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deletion, setDeletion] = useState<"notes" | "approval-and-notes">(
    "notes",
  );
  const host = browserSiteGrantHost(site.origin);
  const remove = useMutation({
    mutationFn: async ({
      grantId,
    }: {
      grantId: string;
      errorOwner: "toast" | "dialog";
    }) => await deleteBrowserSiteGrant(grantId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: chatKeys.browserSiteGrants(activeOrganizationId, userId),
      });
    },
    onError: (error, { errorOwner }) => {
      if (errorOwner === "toast") {
        notifyUserError(error, t("errors.actionFailed"));
      }
    },
  });
  const removeNotes = useMutation({
    mutationFn: resourceMutation({
      mutation: "removeBrowserSiteNotesForSite",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (origin: string) =>
        await deleteBrowserSiteNotesForSite(origin),
    }),
  });
  const removeApproval = () => {
    if (site.grant !== null) {
      remove.mutate({ grantId: site.grant.id, errorOwner: "toast" });
    }
  };
  const hasNotes = site.notes.length > 0;
  const askToDelete = (next: typeof deletion) => {
    setDeletion(next);
    setConfirmOpen(true);
  };
  const askToDeleteNotes = () => askToDelete("notes");
  const runDeletion = async (): Promise<DestructiveConfirmOutcome> => {
    await removeNotes.mutateAsync(site.origin);
    if (deletion === "approval-and-notes" && site.grant !== null) {
      await remove.mutateAsync({
        grantId: site.grant.id,
        errorOwner: "dialog",
      });
    }
    return "done";
  };
  const removeLabel = t(
    site.grant === null
      ? "settings.connections.browserSiteDeleteNotesFor"
      : "settings.connections.browserSiteRemove",
    { site: host },
  );
  const removeAction =
    site.grant !== null && hasNotes
      ? ({
          kind: "menu",
          label: t("common.remove"),
          ariaLabel: removeLabel,
          items: [
            {
              label: t("settings.connections.browserSiteRemoveApproval"),
              onSelect: removeApproval,
            },
            {
              label: t("settings.connections.browserSiteDeleteNotes"),
              onSelect: askToDeleteNotes,
            },
            {
              label: t(
                "settings.connections.browserSiteRemoveApprovalAndNotes",
              ),
              onSelect: () => askToDelete("approval-and-notes"),
            },
          ],
        } as const satisfies RowAction)
      : ({
          kind: "button",
          label: t("common.remove"),
          ariaLabel: removeLabel,
          onPress: site.grant === null ? askToDeleteNotes : removeApproval,
        } as const satisfies RowAction);

  return (
    <>
      <ItemRow
        media={{ type: "icon", icon: GlobeIcon }}
        title={stripDirectionalControls(host)}
        description={site.origin}
        status={
          site.grant === null
            ? undefined
            : {
                tone: "ok",
                label: t("settings.connections.browserSiteAllowed"),
              }
        }
        state={
          remove.isPending || removeNotes.isPending
            ? { type: "pending" }
            : undefined
        }
        actions={
          hasNotes
            ? [
                {
                  kind: "button",
                  expanded: notesOpen,
                  label: t("settings.connections.browserSiteNotesCount", {
                    count: format.number(site.notes.length),
                  }),
                  onPress: () => setNotesOpen((open) => !open),
                },
                removeAction,
              ]
            : [removeAction]
        }
      />
      <DestructiveConfirm
        cancelLabel={t("common.cancel")}
        confirmLabel={t(
          deletion === "approval-and-notes"
            ? "settings.connections.browserSiteRemoveApprovalAndNotes"
            : "settings.connections.browserSiteDeleteNotes",
        )}
        description={t("common.cannotBeUndone")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        onConfirm={runDeletion}
        onOpenChange={setConfirmOpen}
        open={confirmOpen}
        title={t(
          deletion === "approval-and-notes"
            ? "settings.connections.browserSiteRemoveApprovalAndNotesTitle"
            : "settings.connections.browserSiteDeleteNotesTitle",
          { site: host },
        )}
      />
      {/* The notes follow their website's row in the same list, so they
          keep its row anatomy; closed, they leave the page. */}
      {hasNotes &&
        notesOpen &&
        site.notes.map((note) => (
          <BrowserSiteNoteRow host={host} key={note.id} note={note} />
        ))}
    </>
  );
};

const BrowserSiteNoteRow = ({
  host,
  note,
}: {
  host: string;
  note: BrowserSiteNote;
}) => {
  const t = useTranslations();
  const [confirming, setConfirming] = useState(false);
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: resourceMutation({
      mutation: "removeBrowserSiteNote",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (noteId: string) => await deleteBrowserSiteNote(noteId),
    }),
  });

  return (
    <>
      <ItemRow
        media={{ type: "icon", icon: StickyNoteIcon }}
        title={stripDirectionalControls(note.step)}
        description={stripDirectionalControls(note.text)}
        status={{
          tone: NOTE_KIND_TONES[note.kind],
          label: t(NOTE_KIND_LABEL_KEYS[note.kind]),
        }}
        actions={[
          {
            kind: "button",
            label: t("common.remove"),
            ariaLabel: t("settings.connections.browserSiteDeleteNote", {
              step: `${host}: ${note.step}`,
            }),
            pending: remove.isPending,
            onPress: () => setConfirming(true),
          },
        ]}
      />
      <DestructiveConfirm
        cancelLabel={t("common.cancel")}
        confirmLabel={t("settings.connections.browserSiteNoteDelete")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        description={t("common.cannotBeUndone")}
        onConfirm={async () => {
          await remove.mutateAsync(note.id);
          return "done";
        }}
        onOpenChange={setConfirming}
        open={confirming}
        title={t("settings.connections.browserSiteNoteDeleteTitle", {
          step: stripDirectionalControls(note.step),
        })}
      />
    </>
  );
};
