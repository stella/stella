import { panic } from "better-result";

import { LetterheadSettingsSection } from "@/components/letterhead/letterhead-settings-section";

const inertAction = () => panic("The stationery preview is read-only");

export const OrganizationLetterheadPlayground = () => (
  <div className="mx-auto flex max-w-3xl flex-col gap-8 p-6" inert>
    {["empty", "configured"].map((revision) => (
      <LetterheadSettingsSection
        key={revision}
        status={{ configured: revision === "configured", revision }}
        failed={false}
        canEdit
        busy={false}
        retry={inertAction}
        onUpload={inertAction}
        onRemove={inertAction}
      />
    ))}
  </div>
);
