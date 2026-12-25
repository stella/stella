// Passive regression fixture for a `member-call` row of
// `confine-owner/confine-owner` that names its receiver. The rows of
// `scripts/ownership/` apply to app paths only, so `oxlint.config.ts` gives this
// file one of its own. If the rule regresses, a directive goes unused and
// `--report-unused-disable-directives-severity=error` fails.

type Switchable = { setActive: (id: string) => void };

export const switchThroughClient = (client: { organization: Switchable }) => {
  // oxlint-disable-next-line confine-owner/confine-owner -- fixture proves a member of any object is matched by its last name
  client.organization.setActive("next");
};

export const switchOptionally = (client: { organization?: Switchable }) => {
  // oxlint-disable-next-line confine-owner/confine-owner -- fixture proves optional chaining does not hide the call
  client.organization?.setActive("next");
};

export const switchDestructured = ({
  organization,
}: {
  organization: Switchable;
}) => {
  // oxlint-disable-next-line confine-owner/confine-owner -- fixture proves a binding of that name is matched
  organization.setActive("next");
};

// Accepted: the same method of another object.
export const showTab = (tabs: Switchable) => {
  // expect-clean: confine-owner/confine-owner
  tabs.setActive("next");
};
