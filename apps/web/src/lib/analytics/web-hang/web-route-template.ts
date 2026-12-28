import { createWebRouteTemplateResolver } from "@/lib/analytics/web-hang/web-route-template-resolver";
import { WEB_ROUTE_TEMPLATES } from "@/route-templates.gen";

export const resolveWebRouteTemplate =
  createWebRouteTemplateResolver(WEB_ROUTE_TEMPLATES);
