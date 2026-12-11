#!/usr/bin/env python3
"""Minimal `strace -c -f` stand-in (x86_64 Linux, ptrace): runs a command, counts its syscalls by
name and prints the table to stderr when it exits. stdin/stdout are passed through untouched.
Used where strace is not installed. Usage: syscount.py <cmd> [args...]"""
import ctypes, os, signal, sys

libc = ctypes.CDLL(None, use_errno=True)
libc.ptrace.restype = ctypes.c_long
libc.ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
TRACEME, SYSCALL, GETREGS, SETOPTIONS = 0, 24, 12, 0x4200
O_TRACESYSGOOD, O_TRACECLONE, O_EXITKILL = 1, 8, 0x100000
WALL = 0x40000000
ORIG_RAX = 15  # index in struct user_regs_struct

NAMES = {56: "clone", 435: "clone3", 7: "poll", 230: "clock_nanosleep", 24: "sched_yield", 28: "madvise", 0: "read", 1: "write", 3: "close", 5: "fstat", 8: "lseek", 9: "mmap", 10: "mprotect",
         11: "munmap", 12: "brk", 13: "rt_sigaction", 14: "rt_sigprocmask", 16: "ioctl",
         17: "pread64", 18: "pwrite64", 21: "access", 25: "mremap", 39: "getpid", 60: "exit",
         72: "fcntl", 74: "fsync", 75: "fdatasync", 76: "truncate", 77: "ftruncate", 89: "readlink",
         158: "arch_prctl", 202: "futex", 218: "set_tid_address", 228: "clock_gettime",
         231: "exit_group", 257: "openat", 262: "newfstatat", 273: "set_robust_list",
         302: "prlimit64", 318: "getrandom", 334: "rseq", 4: "stat", 6: "lstat", 87: "unlink",
         263: "unlinkat", 102: "getuid", 104: "getgid", 107: "geteuid", 108: "getegid",
         262144: "?"}


def main():
    pid = os.fork()
    if pid == 0:
        libc.ptrace(TRACEME, 0, None, None)
        os.kill(os.getpid(), signal.SIGSTOP)
        os.execvp(sys.argv[1], sys.argv[1:])
    os.waitpid(pid, 0)
    libc.ptrace(SETOPTIONS, pid, None, O_TRACESYSGOOD | O_TRACECLONE | O_EXITKILL)
    regs = (ctypes.c_ulong * 27)()
    counts, entering, threads = {}, {pid: True}, {pid}
    final = 0
    libc.ptrace(SYSCALL, pid, None, 0)
    while threads:
        tid, status = os.waitpid(-1, WALL)
        if os.WIFEXITED(status) or os.WIFSIGNALED(status):
            threads.discard(tid)
            if tid == pid:
                final = status
            continue
        sig = 0
        stop = os.WSTOPSIG(status)
        if tid not in threads:  # a new thread's first stop (traced through CLONE)
            threads.add(tid)
            entering[tid] = True
            sig = 0
        elif stop == (signal.SIGTRAP | 0x80):
            if entering.get(tid, True):
                libc.ptrace(GETREGS, tid, None, ctypes.addressof(regs))
                nr = regs[ORIG_RAX]
                counts[nr] = counts.get(nr, 0) + 1
            entering[tid] = not entering.get(tid, True)
        elif stop == signal.SIGTRAP or (status >> 16) != 0 or stop == signal.SIGSTOP:
            sig = 0  # ptrace event stops (clone) and new-thread SIGSTOP
        else:
            sig = stop
        libc.ptrace(SYSCALL, tid, None, sig)
    status = final
    total = sum(counts.values())
    out = [f"{'calls':>8}  syscall", f"{'-' * 8}  {'-' * 16}"]
    for nr, c in sorted(counts.items(), key=lambda kv: -kv[1]):
        out.append(f"{c:>8}  {NAMES.get(nr, f'sys_{nr}')}")
    out.append(f"{total:>8}  total")
    print("\n".join(out), file=sys.stderr)
    code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)
    sys.exit(code)


if __name__ == "__main__":
    main()
