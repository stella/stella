import {
  openRequestContext,
  runWithRequestIdScope,
} from "@/api/lib/observability/request-context";

// A direct handler call needs the HTTP pipeline's request identity for its
// callback tree. Keep the harness's enclosing query measurements intact.
export const dispatchChatRequest = async <
  Context extends { request: Request },
  Answer,
>(
  route: { handler: (context: Context) => Answer },
  context: Context,
) =>
  await runWithRequestIdScope(async () => {
    openRequestContext(undefined, context.request);
    return await route.handler(context);
  });
