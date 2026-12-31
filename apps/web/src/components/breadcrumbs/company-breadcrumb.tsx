import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { isBusinessRegistryExplicitOnly } from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { BreadcrumbItem } from "@stll/ui/breadcrumb";
import { TruncatedText } from "@stll/ui/truncated-text";

import { BreadcrumbQueryContent } from "@/components/breadcrumbs/query-content";
import { BreadcrumbLink, TrailLink } from "@/components/breadcrumbs/shared";
import {
  companyRecordHit,
  companyRecordQueryOptions,
} from "@/components/company-record-query";
import type { LookupRegistryOption } from "@/components/templates/registry-options";
import { isLookupRegistry } from "@/components/templates/template-field-manifest";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { contactOptions } from "@/lib/contacts/queries";
import { queryView } from "@/lib/query-view.logic";

const companyRoute = getRouteApi(
  "/knowledge/company-formats/$registry/$companyId",
);

/** The company on screen, by the name its register gave the page. */
const CompanyNameBreadcrumb = ({
  companyId,
  registry,
}: {
  companyId: string;
  registry: LookupRegistryOption["slug"];
}) => {
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  // The page under the trail shows the wait and the failure; the trail names
  // the company by its number meanwhile.
  const view = queryView(
    useQuery({
      ...companyRecordQueryOptions({ companyId, organizationId, registry }),
      enabled: !isBusinessRegistryExplicitOnly(registry),
    }),
  );
  const hit =
    view.type === "items" ? companyRecordHit(view.items, companyId) : null;
  return (
    <BreadcrumbLink to="/knowledge/company-formats/$registry/$companyId">
      <BidiText>{hit?.name ?? companyId}</BidiText>
    </BreadcrumbLink>
  );
};

export const CompanyBreadcrumb = () => {
  const { companyId, registry } = companyRoute.useParams({
    select: (params) => ({
      companyId: params.companyId,
      registry: params.registry,
    }),
  });
  return isLookupRegistry(registry) ? (
    <CompanyNameBreadcrumb companyId={companyId} registry={registry} />
  ) : null;
};

const OriginContact = ({ contactId }: { contactId: string }) => {
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const view = queryView(useQuery(contactOptions(organizationId, contactId)));
  return (
    <BreadcrumbQueryContent view={view}>
      <BreadcrumbItem>
        <TrailLink
          isParent
          className="hover:text-foreground max-w-64 min-w-6 py-0.5"
          params={{ contactId }}
          to="/contacts/$contactId"
        >
          <TruncatedText>
            <BidiText>
              {view.type === "items" ? view.items.displayName : contactId}
            </BidiText>
          </TruncatedText>
        </TrailLink>
      </BreadcrumbItem>
    </BreadcrumbQueryContent>
  );
};

/** The contact whose page opened the company's record. */
export const CompanyOriginContactBreadcrumb = () => {
  const contactId = companyRoute.useSearch({
    select: (search) => search.contact,
  });
  return contactId === undefined ? null : (
    <OriginContact contactId={contactId} />
  );
};
