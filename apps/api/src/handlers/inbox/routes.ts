import countInbox from "@/api/handlers/inbox/count";
import readInboxItem from "@/api/handlers/inbox/item";
import putOffInboxItem from "@/api/handlers/inbox/later/update";
import listInbox from "@/api/handlers/inbox/list";
import passOnInboxItem from "@/api/handlers/inbox/passed-on/update";
import listInboxRecipients from "@/api/handlers/inbox/recipients";
import markInboxItemSeen from "@/api/handlers/inbox/seen/update";
import { routes } from "@/api/http/route";

export const inboxRoute = routes(
  {
    "/": { GET: listInbox },
    "/count": { GET: countInbox },
    "/item": { GET: readInboxItem },
    "/later": { PUT: putOffInboxItem },
    "/passed-on": { PUT: passOnInboxItem },
    "/recipients": { GET: listInboxRecipients },
    "/seen": { PUT: markInboxItemSeen },
  },
  { prefix: "/inbox" },
);
