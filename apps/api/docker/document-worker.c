// The image installs this with the worker's uid and gid, never root's.
// Keep the caller's real uid so it can signal the worker on timeout or
// memory pressure. Lock the effective and filesystem ids before exec.
#define _GNU_SOURCE
#include <errno.h>
#include <seccomp.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <unistd.h>

static int startup_error(void) {
    fputs("document-worker: could not initialize worker identity or syscall filter\n", stderr);
    return 125;
}

int main(int argc, char **argv) {
    const uid_t worker = 10002;
    if (argc < 2)
        return startup_error();

    // Compose sets no-new-privileges before starting the API. Linux
    // ignores both file ID bits there. Keep the deployment's non-root
    // identity in that mode and install the same syscall filter.
    if (geteuid() == worker && getegid() == worker) {
        if (setresgid(worker, worker, worker) || setresuid(-1, worker, worker))
            return startup_error();
    } else if (getuid() == 0 || geteuid() != getuid() ||
               getegid() != getgid() ||
               prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1) {
        return startup_error();
    }
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0))
        return startup_error();

    // Bun uses local socket pairs for IPC. The document formats need no
    // network sockets. Keep the filter across exec and child processes.
    scmp_filter_ctx filter = seccomp_init(SCMP_ACT_ALLOW);
    const unsigned int deny = SCMP_ACT_ERRNO(EPERM);
    const int blocked[] = {
        // The worker owns its read-only executable. Keep its mode and
        // access ACL fixed even on images with a writable filesystem.
#ifdef __NR_chmod
        SCMP_SYS(chmod),
#endif
        SCMP_SYS(fchmod), SCMP_SYS(fchmodat), SCMP_SYS(fchmodat2),
        // Ownership changes can also clear the executable's file ID bits.
#ifdef __NR_chown
        SCMP_SYS(chown),
#endif
#ifdef __NR_lchown
        SCMP_SYS(lchown),
#endif
        SCMP_SYS(fchown), SCMP_SYS(fchownat),
        SCMP_SYS(setxattr), SCMP_SYS(fsetxattr), SCMP_SYS(lsetxattr),
        SCMP_SYS(removexattr), SCMP_SYS(fremovexattr), SCMP_SYS(lremovexattr),
        SCMP_SYS(setuid), SCMP_SYS(setreuid), SCMP_SYS(setresuid),
        SCMP_SYS(setfsuid), SCMP_SYS(setgid), SCMP_SYS(setregid),
        SCMP_SYS(setresgid), SCMP_SYS(setfsgid), SCMP_SYS(setgroups),
        SCMP_SYS(ptrace), SCMP_SYS(process_vm_readv), SCMP_SYS(process_vm_writev),
        SCMP_SYS(pidfd_getfd), SCMP_SYS(pidfd_send_signal), SCMP_SYS(kill),
        SCMP_SYS(tkill), SCMP_SYS(rt_sigqueueinfo),
        SCMP_SYS(rt_tgsigqueueinfo), SCMP_SYS(io_uring_setup),
    };
    if (!filter)
        return startup_error();
    for (size_t i = 0; i < sizeof(blocked) / sizeof(blocked[0]); ++i)
        if (seccomp_rule_add(filter, deny, blocked[i], 0))
            return startup_error();
    // setxattrat is newer than some of the image's syscall tables.
    // Linux x86-64 and arm64 both assign it number 463.
    if (seccomp_rule_add(filter, deny, 463, 0))
        return startup_error();
    // Let the runtime signal its own threads during collection.
    if (seccomp_rule_add(filter, deny, SCMP_SYS(tgkill), 1,
                         SCMP_A0(SCMP_CMP_NE, getpid())) ||
        seccomp_rule_add(filter, deny, SCMP_SYS(socket), 1,
                         SCMP_A0(SCMP_CMP_NE, AF_UNIX)) ||
        seccomp_rule_add(filter, deny, SCMP_SYS(connect), 0) ||
        seccomp_load(filter))
        return startup_error();
    seccomp_release(filter);
    // Exec in place so the supervisor watches the renderer's own PID.
    if (!strcmp(argv[1], "/usr/local/bin/darkline")) {
        execv("/usr/local/bin/darkline", argv + 1);
        return 126;
    }
    argv[0] = "/usr/local/bin/bun";
    execv(argv[0], argv);
    return 126;
}
