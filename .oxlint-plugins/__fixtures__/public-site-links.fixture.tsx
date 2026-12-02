import { Link } from "@tanstack/react-router";

import {
  PUBLIC_SITE_ORIGIN,
  publicSiteUrl,
} from "@stll/api-contract/public-site";

// oxlint-disable-next-line public-site-links/no-public-site-literal -- Negative fixture: a site address spelled outside the owner.
export const TERMS = "https://stll.app/terms/";
// oxlint-disable-next-line public-site-links/no-public-site-literal -- Negative fixture: a site address inside prose.
export const PROSE = `official website: https://stll.app, docs at ${PUBLIC_SITE_ORIGIN}`;

export const Matter = ({ id }: { id: string }) => (
  // oxlint-disable-next-line public-site-links/no-raw-in-app-href -- Negative fixture: an in-app path in a raw anchor.
  <a href={`/workspaces/${id}`}>Matter</a>
);
// oxlint-disable-next-line public-site-links/no-raw-in-app-href -- Negative fixture: an in-app path literal in a raw anchor.
export const Settings = () => <a href="/settings">Settings</a>;

// expect-clean: public-site-links/no-public-site-literal
export const OWNED = publicSiteUrl("terms");
export const APP = "https://my.stll.app";
export const CONTACT = "mailto:hello@stll.app";
// expect-clean: public-site-links/no-raw-in-app-href
export const Typed = () => <Link to="/settings">Settings</Link>;
export const External = () => <a href="https://example.org">Example</a>;
export const Fragment = () => <a href="#section">Section</a>;
