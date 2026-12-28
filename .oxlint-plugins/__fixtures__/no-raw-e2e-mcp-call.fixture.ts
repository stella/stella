// Passive regression fixture for `no-raw-e2e-mcp-call/no-raw-e2e-mcp-call`.

declare const origin: string;
declare const callMcpTool: (name: string) => Promise<{ text: string }>;

// MUST flag: a failed tool answers this address with HTTP 200 too.
// oxlint-disable-next-line no-raw-e2e-mcp-call/no-raw-e2e-mcp-call -- fixture: the endpoint outside its owner
export const endpoint = `${origin}/mcp`;

export const throughOwner = async () =>
  // expect-clean: no-raw-e2e-mcp-call/no-raw-e2e-mcp-call
  await callMcpTool("list_tasks");
