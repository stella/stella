import previewExternalSource, {
  previewExternalFile,
} from "@/api/handlers/external-preview/preview";
import { routes } from "@/api/http/route";

export const externalPreviewRoute = routes(
  {
    "/": { POST: previewExternalSource },
    "/file": { POST: previewExternalFile },
  },
  { prefix: "/external-preview" },
);
