import { createDetailNavStore } from "@/components/breadcrumbs/detail-nav-store";

// Publishes the open internal library work to the app shell breadcrumb
// (Intelligence › Library › Work Title) so the reader never stacks a second
// breadcrumb bar below the top bar.
export const useLibraryNavStore = createDetailNavStore();
