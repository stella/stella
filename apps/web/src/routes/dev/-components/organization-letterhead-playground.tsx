import { panic } from "better-result";

import { List } from "@stll/ui/list-shell";

import { OrganizationLetterheadRowFrame } from "@/components/letterhead/organization-letterhead-row";

const inertAction = () => panic("The stationery preview is read-only");

export const OrganizationLetterheadPlayground = () => (
  <div className="mx-auto flex max-w-3xl flex-col gap-8 p-6" inert>
    {["empty", "configured"].map((revision) => (
      <List key={revision}>
        <OrganizationLetterheadRowFrame
          status={{ configured: revision === "configured", revision }}
          failed={false}
          canEdit
          busy={false}
          retry={inertAction}
          onUpload={inertAction}
          onRemove={inertAction}
        />
      </List>
    ))}
  </div>
);
