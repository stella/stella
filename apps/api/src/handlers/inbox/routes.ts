import countInbox from "@/api/handlers/inbox/count";
import putOffInboxItem from "@/api/handlers/inbox/later/update";
import listInbox from "@/api/handlers/inbox/list";
import markInboxItemSeen from "@/api/handlers/inbox/seen/update";
import { routes } from "@/api/http/route";

export const inboxRoute = routes(
  {
    "/": { GET: listInbox },
    "/count": { GET: countInbox },
    "/later": { PUT: putOffInboxItem },
    "/seen": { PUT: markInboxItemSeen },
  },
  { prefix: "/inbox" },
);
