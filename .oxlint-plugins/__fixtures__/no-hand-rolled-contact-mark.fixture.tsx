// These declarations keep the fixture independent of project module
// resolution.
declare const UserIcon: () => unknown;
declare const BuildingIcon: () => unknown;
declare const ContactMark: (props: {
  name: string;
  type: "person" | "organization";
}) => unknown;

type Contact = { displayName: string; type: "person" | "organization" };

// Choosing a glyph on the contact's type must be rejected.
export const HandRolledContactMarkFixture = ({
  contact,
}: {
  contact: Contact;
}) =>
  // oxlint-disable-next-line no-hand-rolled-contact-mark/no-hand-rolled-contact-mark
  contact.type === "person" ? <UserIcon /> : <BuildingIcon />;

export const SharedContactMarkFixture = ({ contact }: { contact: Contact }) => (
  <>
    {/* expect-clean: no-hand-rolled-contact-mark/no-hand-rolled-contact-mark */}
    <ContactMark name={contact.displayName} type={contact.type} />
    <UserIcon />
    <BuildingIcon />
  </>
);
