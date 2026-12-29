/** The page and its pending view read the same member's preview list. */
export const featureEnrolmentsKey = ({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}) => ["feature-enrolments", userId, organizationId] as const;
