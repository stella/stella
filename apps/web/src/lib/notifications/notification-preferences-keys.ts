/** The session user's notification preferences, per organization: whether a
 *  phone is registered is per organization. */
export const notificationPreferencesKeys = {
  all: () => ["notification-preferences"] as const,
  detail: (organizationId: string, userId: string) =>
    [...notificationPreferencesKeys.all(), organizationId, userId] as const,
};
