import type { OpinionRow } from "./opinion-row";
import type { CourtListenerTextFormat } from "./select";

type Columns = Partial<Record<CourtListenerTextFormat, string>>;

export const opinionRow = (columns: Columns, id = "1"): OpinionRow => ({
  id,
  cluster_id: "9",
  date_created: "",
  date_modified: "",
  author_str: "",
  author_id: "",
  per_curiam: "f",
  joined_by_str: "",
  type: "020lead",
  sha1: "",
  page_count: "",
  download_url: "",
  local_path: "",
  extracted_by_ocr: "f",
  xml_scan: "",
  plain_text: "",
  html: "",
  html_lawbox: "",
  html_columbia: "",
  html_anon_2020: "",
  html_with_citations: "",
  xml_harvard: "",
  ...columns,
});
