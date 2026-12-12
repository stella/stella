import createLibraryWork from "@/api/handlers/library/create";
import deleteLibraryWork from "@/api/handlers/library/delete";
import getLibraryWork from "@/api/handlers/library/get";
import listLibraryWorks from "@/api/handlers/library/list";
import updateLibraryWork from "@/api/handlers/library/update";
import uploadLibraryEdition from "@/api/handlers/library/upload-edition";
import { routes } from "@/api/http/route";

export const libraryRoute = routes(
  {
    "/works": { GET: listLibraryWorks, PUT: createLibraryWork },
    "/works/:workId": {
      GET: getLibraryWork,
      POST: updateLibraryWork,
      DELETE: deleteLibraryWork,
    },
    "/works/:workId/editions": {
      POST: uploadLibraryEdition,
    },
  },
  { prefix: "/library" },
);
