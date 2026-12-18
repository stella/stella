// expect-error-fixture
export const fixture = String.raw`
import { Form } from "@stll/ui/form";
import { BlockingForm } from "@/components/blocking-form";
const save = useMutation({onSuccess: () => onClose()});
// expect-error: no-stale-form-reset/no-stale-form-reset
const bad = <Form onSubmit={() => save.mutate()}><Input onChange={edit} /></Form>;
// expect-clean: no-stale-form-reset/no-stale-form-reset
const locked = <Form onSubmit={() => save.mutate()}><Input disabled={save.isPending} onChange={edit} /></Form>;
// expect-clean: no-stale-form-reset/no-stale-form-reset
const owned = <BlockingForm onSubmit={() => save.mutateAsync()}><Input onChange={edit} /></BlockingForm>;
`;
