import { openRequestContext } from "@/api/lib/observability/request-context";
import { runWithHttpRequestScope } from "@/api/lib/observability/request-scope";

// These handlers are called directly. Each dispatch needs the same fresh
// request scope as the HTTP pipeline, including its streaming continuations.
export const dispatchChatRequest = async <
  Context extends { request: Request },
  Answer,
>(
  route: { handler: (context: Context) => Answer },
  context: Context,
) =>
  await runWithHttpRequestScope(async () => {
    openRequestContext(undefined, context.request);
    return await route.handler(context);
  });
