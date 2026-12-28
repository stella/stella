import type { ReactNode } from "react";

import { useSearch } from "@tanstack/react-router";

import { InputFace } from "@stll/ui/control-face";
import { SearchIcon } from "@stll/ui/icons";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";
import { InlineSkeleton, SKELETON_ROW_KEYS } from "@stll/ui/skeleton";

import { InviteMemberTriggerFace } from "@/components/organization/invite-member-trigger.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";
import { PendingInvitations } from "@/routes/_protected.settings/organization/-components/members-invitations.pending";

import { SettingsFoldLine } from "./-components/settings-fold.pending";

export type SortKey = "name" | "role" | "joined";
export type Sort = { key: SortKey; dir: "asc" | "desc" };

export const INITIAL_MEMBERS_SORT: Sort = { key: "name", dir: "asc" };

/** Shared frame and controls of the members toolbar. */
export const MembersToolbarFace = ({
  search,
  invite,
}: {
  search: ReactNode;
  invite: ReactNode;
}) => (
  <div className="flex items-center justify-between gap-2">
    <div className="flex min-w-0 flex-1">{search}</div>
    {invite}
  </div>
);

export const MembersShell = ({
  aiClientPolicy,
  groups,
  toolbar,
  count,
  sort,
  children,
  invitations,
  busy,
}: {
  aiClientPolicy?: ReactNode;
  groups?: ReactNode;
  toolbar: ReactNode;
  count: ReactNode;
  sort?: ReactNode;
  children: ReactNode;
  invitations: ReactNode;
  busy?: boolean;
}) => (
  <>
    <SettingsPageHeader page="/settings/organization/members" />
    {toolbar}
    <SettingsSection
      data-slot="member-directory"
      aria-busy={busy}
      title={count}
      action={sort}
    >
      {children}
    </SettingsSection>
    {aiClientPolicy}
    {groups}
    {invitations}
  </>
);

const MemberPlaceholder = () => (
  <SettingsPanel inset="flush">
    <SettingsFoldLine status={<InlineSkeleton className="h-4 w-14" />}>
      <span className="flex items-center gap-2">
        <span className="inline-flex size-8 shrink-0 overflow-hidden rounded-full">
          <InlineSkeleton className="size-full" />
        </span>
        <span className="flex flex-col">
          <span className="flex h-5 items-center">
            <InlineSkeleton className="h-4 w-32" />
          </span>
          <span className="flex h-4 items-center">
            <InlineSkeleton className="h-3 w-40" />
          </span>
        </span>
      </span>
    </SettingsFoldLine>
  </SettingsPanel>
);
const placeholders = SKELETON_ROW_KEYS.slice(0, 8).map((key) => (
  <MemberPlaceholder key={key} />
));

export const MembersPending = framePendingView(() => {
  const q = useSearch({
    strict: false,
    select: (search) => (typeof search.q === "string" ? search.q : undefined),
  });
  return (
    <SettingsPagePending area="organization">
      <MembersShell
        sort={<InlineSkeleton className="block size-8 sm:size-7" />}
        count={<InlineSkeleton className="block h-5 w-24" />}
        busy
        invitations={<PendingInvitations />}
        toolbar={
          <MembersToolbarFace
            invite={<InviteMemberTriggerFace />}
            search={
              <InputFace icon={<SearchIcon />}>
                {q ?? (
                  <PendingText id="common.searchMembers" barClassName="w-14" />
                )}
              </InputFace>
            }
          />
        }
      >
        {placeholders}
      </MembersShell>
    </SettingsPagePending>
  );
});
