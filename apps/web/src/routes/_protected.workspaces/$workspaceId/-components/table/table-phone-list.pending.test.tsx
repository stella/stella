import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import { TablePhoneListFace } from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-phone-list.pending";

test("a table loading on an upright phone draws the list, and keeps the table for a turned one", () => {
  const markup = renderToStaticMarkup(
    <TablePhoneListFace view={{ workspaceId: "ws-1", viewId: "view-1" }}>
      <p data-table-skeleton="" />
    </TablePhoneListFace>,
  );
  expect(markup).toContain('data-slot="table-phone-list-face"');
  expect(markup).toContain("data-table-skeleton");
  expect(markup).toContain("max-md:portrait:pointer-coarse:hidden");
  // A loading view offers nothing to press.
  expect(markup).not.toContain("<button");
});
