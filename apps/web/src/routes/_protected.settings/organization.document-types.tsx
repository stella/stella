import { createFileRoute } from "@tanstack/react-router";

import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { OrganizationDocumentTypesPage } from "./-organization.document-types.page";
import { DocumentTypesPending } from "./-organization.document-types.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/document-types",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/document-types"),
  },
  head: () => ({
    meta: [
      { title: settingsPageTitle("/settings/organization/document-types") },
    ],
  }),
  component: OrganizationDocumentTypesPage,
  pendingComponent: DocumentTypesPending,
});
