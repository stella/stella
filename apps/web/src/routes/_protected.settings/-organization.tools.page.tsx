import { NativeToolsList } from "@/routes/_protected.settings/organization/-components/native-tools-list";

import { ToolsShell } from "./-organization.tools.pending";

export function OrganizationToolsPage() {
  return (
    <ToolsShell>
      <NativeToolsList />
    </ToolsShell>
  );
}
