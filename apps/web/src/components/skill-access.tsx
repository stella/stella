import { useState } from "react";

import {
  hashKey,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  reducesSkillAccess,
  SKILL_ACCESS_ERROR,
} from "@stll/api-contract/skill-access";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useExternalSyncEffect } from "@stll/ui/effects";

import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import {
  SkillAccessList,
  SkillAccessPending,
} from "@/components/skill-access-list";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { APIError, isVersionConflict } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { localizeStarterSkill } from "@/lib/knowledge/built-in-skills";
import { librarySkillsOptions } from "@/lib/knowledge/library-queries";
import {
  type GrantCommand,
  sharingOptions,
  skillAccessOptions,
  useManageSkillAccess,
  useSaveSkillAccess,
} from "@/lib/knowledge/skill-access";
import {
  organizationGroupsOptions,
  organizationOptions,
} from "@/lib/organization/queries";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import { queryView } from "@/lib/query-view.logic";
import { type SafeId, toSafeId } from "@/lib/safe-id";

import { SkillAccessFiles } from "./skill-access-files";
import {
  changedSkillAccess,
  groupSkillReview,
  pendingSkillAccess,
  reconcileSkillAccess,
  stageSkillAccess,
} from "./skill-access-selection.logic";

const useSkillAccess = (
  subject:
    { type: "skill"; skillId: string } | { type: "group"; groupId: string },
) => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const view = queryView(
    useQuery(skillAccessOptions({ organizationId, userId, ...subject })),
  );
  const mutation = useManageSkillAccess();
  const management =
    view.type === "items" &&
    view.items.canAdmin &&
    view.refetchError === undefined
      ? {
          pending: mutation.isPending,
          write: (command: GrantCommand, onSuccess?: () => void) =>
            mutation.mutate(command, { onSuccess: () => onSuccess?.() }),
        }
      : null;
  return { organizationId, userId, view, management };
};

type Changes = ReturnType<typeof stageSkillAccess>;
type AccessProps = {
  skillId: string;
  name: string;
  first: boolean;
  changes: Changes;
  setChanges: (next: Changes) => void;
  edit: ((path: string) => void) | string;
};

const fileEditor = (edit: AccessProps["edit"], close: () => void) =>
  typeof edit === "string"
    ? edit
    : (path: string) => {
        close();
        edit(path);
      };

const useShareFeedback = (
  error: unknown,
  remaining: number,
  failed: boolean,
) => {
  const t = useTranslations();
  const draftMessage =
    APIError.is(error) && error.code === SKILL_ACCESS_ERROR.pendingDraft
      ? t("errors.apiCodes.skillAccessPendingDraft")
      : undefined;
  const disabledReason =
    draftMessage ??
    (remaining > 0
      ? t("knowledge.agentSkills.share.reviewCount", { count: remaining })
      : undefined);
  return { draftMessage, disabledReason, showFailure: failed && !draftMessage };
};

const focusReview = (notice: HTMLParagraphElement | null) => {
  notice?.focus();
};

const needsFreshReview = (error: unknown) =>
  isVersionConflict(error) ||
  (APIError.is(error) && error.code === SKILL_ACCESS_ERROR.reviewRequired);

const useShareReview = (
  organizationId: string,
  userId: string,
  skillId: string,
  reviewing: boolean,
) => {
  const preview = useQuery({
    ...sharingOptions(organizationId, userId, skillId),
    enabled: reviewing,
  });
  const review = queryView(preview);
  const save = useSaveSkillAccess(skillId);
  const [consent, setConsent] = useState<
    | {
        reviewId: string;
        paths: string[];
      }
    | undefined
  >(() =>
    preview.data ? { reviewId: preview.data.reviewId, paths: [] } : undefined,
  );
  const reviewId = reviewing ? preview.data?.reviewId : null;
  // Keep the first response even when no file needs acknowledgement.
  // A later draft may change who sees what without adding a file.
  const client = useQueryClient();
  useExternalSyncEffect(() => {
    if (!reviewing || consent) {
      return undefined;
    }
    const { queryKey } = sharingOptions(organizationId, userId, skillId);
    const hash = hashKey(queryKey);
    return client.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "success" &&
        event.query.queryHash === hash
      ) {
        const data = client.getQueryData(queryKey);
        if (data) {
          setConsent(
            (current) => current ?? { reviewId: data.reviewId, paths: [] },
          );
        }
      }
    });
  }, [client, reviewing, consent, organizationId, userId, skillId]);
  const accepted =
    consent && consent.reviewId === reviewId ? consent.paths : [];
  const remaining = reviewing
    ? (preview.data?.files.filter(
        (file) => file.status !== "clean" && !accepted.includes(file.path),
      ).length ?? 0)
    : 0;
  const needsReview = remaining > 0;
  const staleReview =
    reviewing &&
    ((needsFreshReview(save.error) && save.variables?.reviewId !== reviewId) ||
      (consent !== undefined &&
        reviewId !== undefined &&
        consent.reviewId !== reviewId));
  const hasDraft =
    reviewing && review.type === "items" && review.items.hasDraft;
  const { draftMessage, disabledReason, showFailure } = useShareFeedback(
    reviewing ? preview.error : undefined,
    remaining,
    save.isError && !staleReview,
  );
  return {
    preview,
    review,
    save,
    reviewId,
    accepted,
    setConsent,
    needsReview,
    staleReview: staleReview && preview.isSuccess,
    hasDraft,
    draftMessage,
    disabledReason,
    showFailure,
  };
};

const ShareFiles = ({
  files,
  reviewing,
  edit,
  close,
}: {
  files: ReturnType<typeof useShareReview>;
  reviewing: boolean;
  edit: AccessProps["edit"];
  close: ShareProps["close"];
}) => {
  const t = useTranslations();
  const {
    review,
    save,
    needsReview,
    accepted,
    setConsent,
    hasDraft,
    showFailure,
    staleReview,
  } = files;
  return (
    <>
      {reviewing && review.type === "items" && (
        <>
          {staleReview && (
            <p role="alert" tabIndex={-1} ref={focusReview} className="text-sm">
              {save.isError && (
                <span className="block">
                  {t("knowledge.agentSkills.accessNotChanged")}
                </span>
              )}
              {needsReview
                ? t("knowledge.agentSkills.share.reviewAgain")
                : t("knowledge.agentSkills.share.reviewUpdated")}
            </p>
          )}
          {staleReview && !needsReview && (
            <Button
              size="sm"
              variant="outline"
              className="self-end"
              disabled={save.isPending}
              disabledReason={t("common.saving")}
              onClick={() => {
                save.reset();
                setConsent({ reviewId: review.items.reviewId, paths: [] });
              }}
            >
              {t("common.confirm")}
            </Button>
          )}
          <div inert={save.isPending} className="empty:hidden">
            <SkillAccessFiles
              key={review.items.reviewId}
              review={review.items}
              accepted={accepted}
              accept={(path) => {
                if (save.isError) {
                  save.reset();
                }
                setConsent({
                  reviewId: review.items.reviewId,
                  paths: [...new Set([...accepted, path])],
                });
              }}
              edit={fileEditor(edit, close)}
            />
          </div>
        </>
      )}
      {reviewing &&
        review.type === "items" &&
        review.items.files.length > 0 && (
          <p className="text-muted-foreground text-sm">
            {t("knowledge.agentSkills.share.clientNames")}
          </p>
        )}
      <p className="text-muted-foreground text-sm">
        {hasDraft
          ? t("knowledge.agentSkills.accessPendingDraft")
          : t("knowledge.agentSkills.accessWarning")}
      </p>
      {showFailure && (
        <p role="alert">{t("knowledge.agentSkills.share.failed")}</p>
      )}
    </>
  );
};

type ShareProps = AccessProps & {
  close: () => void;
  onSaved?: (() => void) | undefined;
};
const useShareState = ({
  skillId,
  first,
  changes,
  setChanges,
  close,
  onSaved,
}: ShareProps) => {
  const t = useTranslations();
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const access = useQuery(
    skillAccessOptions({
      organizationId,
      userId,
      type: "skill",
      skillId,
      sharing: first,
    }),
  );
  const view = queryView(access);
  const organization = queryView(useQuery(organizationOptions(organizationId)));
  const groups = queryView(
    useQuery(organizationGroupsOptions({ organizationId, userId })),
  );
  const admin = view.type === "items" && view.items.canAdmin;
  const reviewing = admin && (first || !changes.every(reducesSkillAccess));

  const files = useShareReview(organizationId, userId, skillId, reviewing);
  const { preview, review, save, reviewId, accepted, setConsent, needsReview } =
    files;
  const conflicts =
    first || view.type !== "items" || !admin
      ? []
      : changedSkillAccess(changes, view.items.grants);
  const conflict = conflicts.length > 0;
  // A background read leaves the current grants usable. Each change keeps
  // its original level for comparison here and again when the server saves.
  const accessAvailable = access.fetchStatus !== "paused";
  const ready =
    !conflict &&
    accessAvailable &&
    admin &&
    // The server compares the submitted review ID under the same rules as
    // the preview. Only the initial read needs to finish before Save.
    (!reviewing ||
      (preview.isFetchedAfterMount &&
        preview.fetchStatus !== "paused" &&
        !files.staleReview)) &&
    [view, organization, groups, ...(reviewing ? [review] : [])].every(
      (item) => item.type === "items" && item.refetchError === undefined,
    );
  const submit = useSingleFlight();
  const confirm = () => {
    if (!ready || reviewId === undefined || needsReview || !changes.length) {
      return;
    }
    detached(
      submit.runSettled((settled) => {
        save.mutate(
          { reviewId, acknowledged: accepted, changes },
          {
            onSettled: settled,
            onSuccess: () => {
              onSaved?.();
              setChanges([]);
              close();
            },
            onError: (error) => {
              if (!needsFreshReview(error)) {
                notifyUserError(
                  error,
                  t("knowledge.agentSkills.accessNotChanged"),
                );
              }
              // Retain the reviewed version when the grant decision clears the error.
              setConsent(reviewId ? { reviewId, paths: [] } : undefined);
              if (reviewing) {
                detached(preview.refetch(), "skill-share.review");
              }
              detached(access.refetch(), "skill-share.access");
            },
          },
        );
      }),
      "skill-share.save",
    );
  };
  const unresolved = new Set(conflicts.map((item) => item.change));
  const resolution =
    conflict && !save.isPending && accessAvailable && access.isSuccess
      ? {
          conflicts,
          projected: pendingSkillAccess(
            toSafeId<"agentSkill">(skillId),
            access.data.grants,
            changes.filter((change) => !unresolved.has(change)),
          ),
          choose: (
            item: (typeof conflicts)[number],
            choice: "mine" | "current",
          ) => {
            save.reset();
            setChanges(reconcileSkillAccess(changes, item, choice));
          },
        }
      : undefined;
  return {
    files,
    confirm,
    conflict,
    resolution,
    ready,
    admin,
    reviewing,
    userId,
    view,
    organization,
    groups,
  };
};

const ShareContent = (props: ShareProps) => {
  const { skillId, name, changes, first, setChanges, edit, close } = props;
  const t = useTranslations();
  const id = toSafeId<"agentSkill">(skillId);
  const {
    files,
    confirm,
    conflict,
    resolution,
    ready,
    admin,
    reviewing,
    userId,
    view,
    organization,
    groups,
  } = useShareState(props);
  const { review, save, draftMessage, needsReview, disabledReason } = files;
  const reads = [view, organization, groups, ...(reviewing ? [review] : [])];
  const failedRead = reads.some(
    (item) =>
      item.type === "error" ||
      (item.type === "items" && item.refetchError !== undefined),
  );

  const readReason = failedRead ? t("common.loadFailed") : t("common.loading");
  const saveReason = files.staleReview
    ? t("knowledge.agentSkills.share.reviewUpdated")
    : readReason;
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {t("knowledge.agentSkills.share.title", { name })}
        </DialogTitle>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-3 max-sm:after:block max-sm:after:h-3 max-sm:after:shrink-0">
        <SettledQueryViewFeedback view={view} />
        <SettledQueryViewFeedback view={organization} />
        <SettledQueryViewFeedback view={groups} />
        {reviewing && (
          <SettledQueryViewFeedback view={review} message={draftMessage} />
        )}
        {reads.some((item) => item.type === "pending") && (
          <SkillAccessPending mode="skill" />
        )}
        {view.type === "items" &&
          organization.type === "items" &&
          groups.type === "items" && (
            <SkillAccessList
              resolution={resolution}
              currentUserId={userId}
              mode="skill"
              groups={groups.items.groups}
              grants={pendingSkillAccess(
                id,
                first
                  ? [
                      {
                        skillId: id,
                        granteeType: "user",
                        granteeUserId: userId,
                        granteeGroupId: null,
                        tier: "admin",
                        skillName: null,
                        granteeName: null,
                      },
                      ...view.items.grants,
                    ]
                  : view.items.grants,
                changes,
              )}
              management={
                view.items.canAdmin
                  ? {
                      staged: true,
                      organizationManager: organization.items.members.some(
                        (member) =>
                          member.userId === userId &&
                          hasOrganizationManagementAccess(member.role),
                      ),
                      pending: save.isPending || conflict,
                      write: (command) =>
                        setChanges(
                          stageSkillAccess(changes, view.items.grants, command),
                        ),
                    }
                  : null
              }
              options={[
                {
                  target: {
                    skillId: id,
                    granteeType: "organization",
                    granteeGroupId: null,
                    granteeUserId: null,
                  },
                  name: t("knowledge.agentSkills.settingsPage.whoTeam"),
                },
                ...groups.items.groups.map((group) => ({
                  target: {
                    skillId: id,
                    granteeType: "group" as const,
                    granteeGroupId: group.id,
                    granteeUserId: null,
                  },
                  name: group.name,
                  description: t("workspaces.overview.membersCount", {
                    count: group.userIds.length,
                  }),
                })),
                ...organization.items.members.map(
                  ({ userId: memberId, user, role }) => ({
                    target: {
                      skillId: id,
                      granteeType: "user" as const,
                      granteeGroupId: null,
                      granteeUserId: memberId,
                    },
                    name:
                      userId === memberId && !conflict
                        ? t("common.you")
                        : user.name || user.email,
                    fixed: first && userId === memberId,
                    implicitAdmin: hasOrganizationManagementAccess(role),
                    description: userId === memberId ? undefined : user.email,
                    image: user.image,
                  }),
                ),
              ]}
            />
          )}
        {!conflict && (
          <ShareFiles
            files={files}
            reviewing={reviewing}
            edit={edit}
            close={close}
          />
        )}
      </DialogPanel>
      <DialogFooter>
        {admin && !conflict && !save.isPending && needsReview && (
          <span className="text-muted-foreground order-last self-center text-sm sm:order-first sm:me-auto">
            {disabledReason}
          </span>
        )}
        <Button
          variant="outline"
          disabled={save.isPending}
          disabledReason={t("common.saving")}
          onClick={() => {
            setChanges([]);
            close();
          }}
        >
          {t("common.cancel")}
        </Button>
        {admin && !conflict && (
          <Button
            disabled={!ready || needsReview || !changes.length}
            disabledReason={
              disabledReason ??
              (changes.length ? saveReason : t("common.noChangesToSave"))
            }
            loading={save.isPending}
            onClick={confirm}
          >
            {first ? t("chat.share.action") : t("common.save")}
          </Button>
        )}
      </DialogFooter>
    </>
  );
};

export const SkillAccess = (props: AccessProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          props.setChanges([]);
        }
        setOpen(next);
      }}
    >
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        {props.first ? t("chat.share.action") : t("common.whoHasAccess")}
      </Button>
      <DialogPopup size="lg">
        {open && <ShareContent {...props} close={() => setOpen(false)} />}
      </DialogPopup>
    </Dialog>
  );
};
export const GroupSkillAccess = ({
  groupId,
}: {
  groupId: SafeId<"organizationGroup">;
}) => {
  const t = useTranslations();
  const { organizationId, userId, view, management } = useSkillAccess({
    type: "group",
    groupId,
  });
  const [review, setReview] = useState<{
    skillId: string;
    name: string;
    changes: Changes;
    onSaved: (() => void) | undefined;
  }>();
  const skills = useInfiniteQuery(librarySkillsOptions(organizationId, userId));
  const directory = queryView(skills);
  const teamSkills =
    directory.type === "items"
      ? directory.items.pages.flatMap((page) =>
          page.items
            .filter((skill) => skill.scope === "team")
            .map((skill) => ({
              id: skill.id,
              slug: skill.slug,
              name:
                skill.origin === "default"
                  ? localizeStarterSkill(skill, t).name
                  : skill.name,
            })),
        )
      : [];
  const skillsByName = Map.groupBy(teamSkills, ({ name }) => name);
  const target = {
    granteeType: "group",
    granteeGroupId: groupId,
    granteeUserId: null,
  } as const;
  return (
    <div className="flex flex-col gap-2">
      <SettledQueryViewFeedback view={view} />
      <SettledQueryViewFeedback view={directory} />
      {(view.type === "pending" || directory.type === "pending") && (
        <SkillAccessPending mode="group" />
      )}
      {view.type === "items" && directory.type === "items" && (
        <SkillAccessList
          key={groupId}
          mode="group"
          grants={view.items.grants}
          management={
            directory.refetchError === undefined && management
              ? {
                  pending: management.pending,
                  write: (command, onSaved) => {
                    const staged = groupSkillReview(view.items.grants, command);
                    if (!staged) {
                      management.write(command, onSaved);
                      return;
                    }
                    const name =
                      teamSkills.find((skill) => skill.id === staged.skillId)
                        ?.name ??
                      view.items.grants.find(
                        (row) => row.skillId === staged.skillId,
                      )?.skillName;
                    if (!name) {
                      notifyUserError(
                        new Error("Skill unavailable"),
                        t("knowledge.agentSkills.accessNotChanged"),
                      );
                      return;
                    }
                    setReview({ ...staged, name, onSaved });
                  },
                }
              : null
          }
          options={[
            {
              target: { ...target, skillId: null },
              name: t("knowledge.agentSkills.accessAll"),
            },
            ...teamSkills.map(({ id, slug, name }) => ({
              target: { ...target, skillId: id },
              name,
              // Only skills of the same name need their command to tell apart.
              description:
                (skillsByName.get(name)?.length ?? 0) > 1 ? slug : undefined,
            })),
          ]}
        />
      )}
      {review && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setReview(undefined);
            }
          }}
        >
          <DialogPopup size="lg">
            <ShareContent
              {...review}
              first={false}
              setChanges={(changes) => setReview({ ...review, changes })}
              close={() => setReview(undefined)}
              edit={review.skillId}
            />
          </DialogPopup>
        </Dialog>
      )}
      {skills.hasNextPage && (
        <Button
          className="self-start"
          variant="ghost"
          size="sm"
          loading={skills.isFetchingNextPage}
          onClick={() =>
            detached(skills.fetchNextPage(), "group-skill-access.load-more")
          }
        >
          {t("common.loadMore")}
        </Button>
      )}
    </div>
  );
};
