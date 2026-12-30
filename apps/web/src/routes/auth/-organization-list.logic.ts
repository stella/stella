import type { Organization } from "better-auth/plugins/organization";

type Named = Pick<Organization, "id" | "name" | "slug">;

/**
 * What the list says under an organization's name: its address, and only where
 * another one has the same name. Elsewhere the name already tells it apart.
 */
export const organizationListDetail = (
  organization: Named,
  organizations: readonly Named[],
): string | null =>
  organizations.some(
    ({ id, name }) => id !== organization.id && name === organization.name,
  )
    ? organization.slug
    : null;
