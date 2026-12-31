import { useState } from "react";

import { useTranslations } from "use-intl";

import { directedLine, isolatedText } from "@stll/api-contract/display-name";
import { assignableRoles } from "@stll/permissions";
import {
  DestructiveConfirm,
  DestructiveConfirmDialog,
} from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import type { Role } from "@/lib/auth-client";
import { describeUserError } from "@/lib/errors/user-toast";
import { roleTranslationKeys } from "@/lib/organization/consts";
import { memberNameToType } from "@/lib/organization/member-name.logic";
import { useUpdateMemberRole } from "@/lib/organization/mutations";
import {
  endsOrganizationManagement,
  isLastingRoleChange,
  roleAssignmentOptions,
} from "@/lib/organization/role-assignment.logic";

type RoleCellProps = {
  memberId: string;
  memberEmail: string;
  memberName: string;
  memberRole: Role;
  currentUserRole: Role;
  isSelf: boolean;
};

export const RoleCell = ({
  memberId,
  memberEmail,
  memberName,
  memberRole,
  currentUserRole,
  isSelf,
}: RoleCellProps) => {
  const t = useTranslations();
  const [asking, setAsking] = useState(false);
  // Both roles as they were asked about: the member's own changes under the
  // open question once the new one is saved.
  const [asked, setAsked] = useState({ from: memberRole, to: memberRole });

  const offeredRoles = assignableRoles(currentUserRole);
  const editable = !isSelf && offeredRoles.includes(memberRole);

  const updateRole = useUpdateMemberRole(memberId);

  if (!editable) {
    return (
      <span className="text-foreground inline-flex h-7 items-center px-2.5 text-sm">
        {t(roleTranslationKeys[memberRole].labelKey)}
      </span>
    );
  }

  const roleData = roleAssignmentOptions(currentUserRole).map(({ value }) => ({
    description: t(roleTranslationKeys[value].descriptionKey),
    label: t(roleTranslationKeys[value].labelKey),
    value,
  }));

  const nameToType = memberNameToType(memberName);
  const question = {
    cancelLabel: t("common.cancel"),
    confirmLabel: t("organization.members.changeRole"),
    describeFailure: (error: unknown) =>
      describeUserError(error, t("errors.actionFailed")),
    description: (
      <>
        {t("organization.members.confirmRoleChangeDescription", {
          email: memberEmail,
          oldRole: asked.from,
          newRole: asked.to,
        })}
        {endsOrganizationManagement(asked) && (
          <span className="mt-1 block">
            {t("organization.members.confirmRoleChangeEndsAi")}
          </span>
        )}
      </>
    ),
    onConfirm: async (): Promise<DestructiveConfirmOutcome> => {
      await updateRole.mutateAsync(asked.to);
      return "done";
    },
    onOpenChange: setAsking,
    open: asking,
    title: t("organization.members.confirmRoleChangeTitle", {
      member:
        nameToType === null
          ? directedLine(memberEmail, "ltr")
          : isolatedText(nameToType),
    }),
  };

  return (
    <>
      <Select
        disabled={updateRole.isPending}
        onValueChange={(value) => {
          if (value && offeredRoles.includes(value) && value !== memberRole) {
            setAsked({ from: memberRole, to: value });
            setAsking(true);
          }
        }}
        value={memberRole}
      >
        <SelectTrigger
          aria-label={t("common.role")}
          className="w-auto max-w-full max-sm:min-w-28"
          size="sm"
        >
          <SelectValue>
            {t(roleTranslationKeys[memberRole].labelKey)}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false} className="min-w-72">
          {roleData.map((item) => (
            <SelectItem key={item.value} label={item.label} value={item.value}>
              <div className="flex flex-col gap-0.5 py-0.5">
                <span>{item.label}</span>
                <span className="text-muted-foreground text-xs leading-tight">
                  {item.description}
                </span>
              </div>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>

      {nameToType !== null && isLastingRoleChange(asked) ? (
        <DestructiveConfirmDialog
          {...question}
          confirmation={nameToType}
          inputLabel={t("organization.members.typeNameToConfirm")}
          phrase="in-title"
        />
      ) : (
        <DestructiveConfirm {...question} />
      )}
    </>
  );
};
