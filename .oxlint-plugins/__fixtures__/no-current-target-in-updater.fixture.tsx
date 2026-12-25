// expect-error-fixture
export const fixture = String.raw`
const [form, setForm] = useState({ name: "" });
// expect-error: no-current-target-in-updater/no-current-target-in-updater
const late = <input onChange={(event) => setForm((prev) => ({ ...prev, name: event.currentTarget.value }))} />;
// expect-error: no-current-target-in-updater/no-current-target-in-updater
const timed = <button onClick={(event) => { setTimeout(() => { event.currentTarget.focus(); }, 0); }} />;
// expect-clean: no-current-target-in-updater/no-current-target-in-updater
const early = <input onChange={(event) => { const name = event.currentTarget.value; setForm((prev) => ({ ...prev, name })); }} />;
// expect-clean: no-current-target-in-updater/no-current-target-in-updater
const own = <button onClick={() => setHandler(() => (event) => save(event.currentTarget))} />;
`;
