// The image installs this with the worker's uid and gid, never root's.
// Keep the caller's real uid so it can signal the worker on timeout or
// memory pressure. Lock the effective and filesystem ids before exec.
#define _GNU_SOURCE
#include <errno.h>
#include <seccomp.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
    const uid_t worker = 10002;
    if (argc < 2 || getegid() != worker || geteuid() != worker ||
        setresgid(worker, worker, worker) || setresuid(-1, worker, worker) ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0))
        return 125;

    // Bun uses local socket pairs for IPC. The document formats need no
    // network sockets. Keep the filter across exec and child processes.
    scmp_filter_ctx filter = seccomp_init(SCMP_ACT_ALLOW);
    const unsigned int deny = SCMP_ACT_ERRNO(EPERM);
    const int blocked[] = {
        SCMP_SYS(setuid), SCMP_SYS(setreuid), SCMP_SYS(setresuid),
        SCMP_SYS(setfsuid), SCMP_SYS(setgid), SCMP_SYS(setregid),
        SCMP_SYS(setresgid), SCMP_SYS(setfsgid), SCMP_SYS(setgroups),
        SCMP_SYS(ptrace), SCMP_SYS(process_vm_readv), SCMP_SYS(process_vm_writev),
        SCMP_SYS(pidfd_getfd), SCMP_SYS(pidfd_send_signal), SCMP_SYS(kill),
        SCMP_SYS(tkill), SCMP_SYS(tgkill), SCMP_SYS(rt_sigqueueinfo),
        SCMP_SYS(rt_tgsigqueueinfo), SCMP_SYS(io_uring_setup),
    };
    if (!filter)
        return 125;
    for (size_t i = 0; i < sizeof(blocked) / sizeof(blocked[0]); ++i)
        if (seccomp_rule_add(filter, deny, blocked[i], 0))
            return 125;
    if (seccomp_rule_add(filter, deny, SCMP_SYS(socket), 1,
                         SCMP_A0(SCMP_CMP_NE, AF_UNIX)) ||
        seccomp_rule_add(filter, deny, SCMP_SYS(connect), 0) ||
        seccomp_load(filter))
        return 125;
    seccomp_release(filter);
    argv[0] = "/usr/local/bin/bun";
    execv(argv[0], argv);
    return 126;
}
