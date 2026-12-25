import { panic } from "better-result";

import { SettingsSection } from "@stll/ui/settings";

import { LetterheadSettingsRow } from "@/components/letterhead/letterhead-settings-row";

const inertAction = () => panic("The stationery preview is read-only");

export const OrganizationLetterheadPlayground = () => (
  <div className="mx-auto flex max-w-3xl flex-col gap-8 p-6" inert>
    {["empty", "configured"].map((revision) => (
      <SettingsSection key={revision}>
        <LetterheadSettingsRow
          status={{ configured: revision === "configured", revision }}
          failed={false}
          canEdit
          busy={false}
          retry={inertAction}
          onUpload={inertAction}
          onRemove={inertAction}
        />
      </SettingsSection>
    ))}
  </div>
);
