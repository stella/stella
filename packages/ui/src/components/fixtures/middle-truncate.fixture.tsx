import { createRoot } from "react-dom/client";

import { MiddleTruncate } from "../middle-truncate";
import "./middle-truncate.fixture.css";

const params = new URLSearchParams(location.search);
const rtl = params.get("rtl") === "true";
document.documentElement.dir = rtl ? "rtl" : "ltr";
document.documentElement.lang = rtl ? "ar" : "en";

const value = rtl
  ? "عقد الخدمات النهائي - مراجعة العميل.docx"
  : "Smlouva o dílo – revize klienta.docx";

const names = params.getAll("name");

const Fixture = () => (
  <main>
    {(names.length > 0 ? names : [value]).map((name) => (
      <div data-testid="frame" key={name}>
        <MiddleTruncate value={name} />
      </div>
    ))}
  </main>
);

const root = document.querySelector("#root");
if (root) {
  createRoot(root).render(<Fixture />);
}
