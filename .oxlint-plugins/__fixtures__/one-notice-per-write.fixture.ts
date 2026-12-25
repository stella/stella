// expect-error-fixture
export const fixture = String.raw`
import { useMutation } from "@tanstack/react-query";
import { notifyUserError } from "@/lib/errors/user-toast";
const useReported = () => useMutation({ mutationFn: send, onError: (error) => notifyUserError(error, "Failed") });
const useSilent = () => useMutation({ mutationFn: send });
type Props = { reported: ReturnType<typeof useReported> };
export const useCaller = ({ reported }: Props) => {
  const own = useReported();
  const silent = useSilent();
  own.mutate(undefined, {
    // expect-error: one-notice-per-write/one-notice-per-write
    onError: (error) => notifyUserError(error, "Failed"),
  });
  reported.mutate(undefined, {
    // expect-error: one-notice-per-write/one-notice-per-write
    onError: (error) => notifyUserError(error, "Failed"),
  });
  silent.mutate(undefined, {
    // expect-clean: one-notice-per-write/one-notice-per-write
    onError: (error) => notifyUserError(error, "Failed"),
  });
};
`;
