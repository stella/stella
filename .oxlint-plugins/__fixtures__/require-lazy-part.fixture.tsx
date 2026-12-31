// expect-error-fixture
export const fixture = String.raw`
import { lazy as defer } from "react";
import { LazyPart } from "@/components/lazy-part";
// expect-error: require-lazy-part/require-lazy-part
const Sidebar = defer(() => import("./sidebar"));
// expect-error: require-lazy-part/require-lazy-part
const Local = <LazyPart load={() => import("./sidebar")} props={{}} failure={() => null} />;
const loadSidebar = () => import("./sidebar");
// expect-clean: require-lazy-part/require-lazy-part
const Stable = <LazyPart load={loadSidebar} props={{}} failure={() => null} />;
`;
