import { useMutation, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { ORGANIZATION_GROUP_ERROR } from "@stll/api-contract/organization-groups";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";

export type GroupCommand =
  | { type: "create"; name: string }
  | { type: "rename"; groupId: string; name: string }
  | { type: "delete"; groupId: string }
  | { type: "addMember" | "removeMember"; groupId: string; userId: string };

const sendGroupCommand = async (command: GroupCommand) => {
  if (command.type === "create") {
    return invokeCapability(
      "organization-settings.groups.create",
      async (request) =>
        unwrapApiResponse(
          await api["organization-settings"].groups.post(
            { name: command.name },
            request,
          ),
        ),
    );
  }
  switch (command.type) {
    case "rename":
      return invokeCapability(
        "organization-settings.groups.update",
        async (request) =>
          unwrapApiResponse(
            await api["organization-settings"]
              .groups({
                groupId: toSafeId<"organizationGroup">(command.groupId),
              })
              .patch({ name: command.name }, request),
          ),
      );
    case "delete":
      return invokeCapability(
        "organization-settings.groups.delete",
        async (request) =>
          unwrapApiResponse(
            await api["organization-settings"]
              .groups({
                groupId: toSafeId<"organizationGroup">(command.groupId),
              })
              .delete(undefined, request),
          ),
      );
    case "addMember":
      return invokeCapability(
        "organization-settings.groups.members.add",
        async (request) =>
          unwrapApiResponse(
            await api["organization-settings"]
              .groups({
                groupId: toSafeId<"organizationGroup">(command.groupId),
              })
              .members({ userId: command.userId })
              .put(undefined, request),
          ),
      );
    case "removeMember":
      return invokeCapability(
        "organization-settings.groups.members.remove",
        async (request) =>
          unwrapApiResponse(
            await api["organization-settings"]
              .groups({
                groupId: toSafeId<"organizationGroup">(command.groupId),
              })
              .members({ userId: command.userId })
              .delete(undefined, request),
          ),
      );
    default:
      command satisfies never;
      return panic("Unknown group command");
  }
};

export const useManageOrganizationGroups = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resourceMutation({
      mutation: "manageOrganizationGroups",
      queryClient,
      scope: { type: "organization" },
      mutationFn: sendGroupCommand,
    }),
    onError: (error, command: GroupCommand) => {
      // The delete dialog and the name form show these themselves.
      if (
        command.type === "delete" ||
        (APIError.is(error) &&
          error.code === ORGANIZATION_GROUP_ERROR.nameTaken)
      ) {
        return;
      }
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};
