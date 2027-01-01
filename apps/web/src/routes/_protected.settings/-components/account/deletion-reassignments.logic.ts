type AccountDeletionReassignmentsOptions = {
  tasks: readonly { entityId: string; workspaceId: string }[];
  members: readonly { workspaceId: string; userId: string }[];
  /** Task entity id to the member taking it over; null leaves it unassigned. */
  reassignments: Readonly<Record<string, string | null>>;
};

/** The choices that still name an open task and a member of its matter. */
export const currentAccountDeletionReassignments = ({
  tasks,
  members,
  reassignments,
}: AccountDeletionReassignmentsOptions): Record<string, string> =>
  Object.fromEntries(
    tasks.flatMap(({ entityId, workspaceId }) => {
      const target = reassignments[entityId];
      return target &&
        members.some(
          (member) =>
            member.workspaceId === workspaceId && member.userId === target,
        )
        ? [[entityId, target]]
        : [];
    }),
  );

/** Whether every open task with a chosen member can still go to them. */
export const validAccountDeletionReassignments = (
  options: AccountDeletionReassignmentsOptions,
) => {
  const current = currentAccountDeletionReassignments(options);
  return options.tasks.every(
    ({ entityId }) => !options.reassignments[entityId] || entityId in current,
  );
};
