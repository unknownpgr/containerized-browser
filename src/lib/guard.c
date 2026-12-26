// Opt-in per-browser guard for runtimes that prohibit user namespaces.
// Run as the ordinary application UID. Never modify the host or its policy.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

static int check(int result, const char *name) {
  if (result < 0) { perror(name); exit(1); }
  return result;
}

#define READ (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)
#define CHANGE (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE)
#define WORK (READ | CHANGE | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | \
              LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_MAKE_SOCK | \
              LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | \
              LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_MAKE_FIFO)

static void allow(int fd, const char *path, uint64_t access) {
  struct landlock_path_beneath_attr rule = {
    .parent_fd = check(open(path, O_PATH | O_CLOEXEC), path),
    .allowed_access = access
  };
  check(syscall(SYS_landlock_add_rule, fd, LANDLOCK_RULE_PATH_BENEATH, &rule, 0), path);
  close(rule.parent_fd);
}

static int ruleset(void) {
  int abi = check(syscall(SYS_landlock_create_ruleset, NULL, 0,
                         LANDLOCK_CREATE_RULESET_VERSION), "Landlock ABI");
  if (abi < 6) { fputs("Landlock ABI 6 required\n", stderr); exit(1); }
  struct landlock_ruleset_attr rules = {
    .handled_access_fs = WORK | LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
                        LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_IOCTL_DEV,
    .handled_access_net = LANDLOCK_ACCESS_NET_BIND_TCP | LANDLOCK_ACCESS_NET_CONNECT_TCP,
    .scoped = LANDLOCK_SCOPE_SIGNAL
  };
  return check(syscall(SYS_landlock_create_ruleset, &rules, sizeof(rules), 0), "create ruleset");
}

static void enforce(int fd) {
  check(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "no new privileges");
  check(syscall(SYS_landlock_restrict_self, fd, 0), "restrict process");
  close(fd);
}

static uint16_t port_number(const char *port) {
  if (!port) exit(1);
  char *end;
  long value = strtol(port, &end, 10);
  if (*end || value <= 0 || value > 65535) exit(1);
  return (uint16_t)value;
}

static void guard_chrome(int fd, const char *port) {
  struct landlock_net_port_attr net = {
    .port = port_number(port), .allowed_access = LANDLOCK_ACCESS_NET_CONNECT_TCP
  };
  check(syscall(SYS_landlock_add_rule, fd, LANDLOCK_RULE_NET_PORT, &net, 0), "proxy");
  // Only the debugging port reserved for this display may be bound.
  net.port = port_number(getenv("CHROME_PORT"));
  net.allowed_access = LANDLOCK_ACCESS_NET_BIND_TCP;
  check(syscall(SYS_landlock_add_rule, fd, LANDLOCK_RULE_NET_PORT, &net, 0), "debugging port");
  allow(fd, "/opt/google/chrome", READ | LANDLOCK_ACCESS_FS_EXECUTE);
  allow(fd, "/usr", READ);
  allow(fd, "/lib64/ld-linux-x86-64.so.2", LANDLOCK_ACCESS_FS_EXECUTE);
  allow(fd, "/etc", READ);
  allow(fd, "/sys", READ);
  allow(fd, "/proc/cpuinfo", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, "/proc/meminfo", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, "/proc", LANDLOCK_ACCESS_FS_READ_DIR);
  allow(fd, "/proc/sys/fs/inotify/max_user_watches", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, "/proc/stat", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, "/dev/null", LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE);
  allow(fd, "/dev/urandom", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, "/dev/random", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, getenv("HOME"), WORK);
  allow(fd, getenv("PROFILE"), WORK);
  enforce(fd);
}

// Without a PID namespace, orphaned Chrome descendants (including crashpad)
// must be reaped even after a timeout or abrupt engine exit.
static volatile sig_atomic_t worker = 0;
static void stop_worker(int sig) {
  if (worker > 0) kill(worker, SIGKILL);
}

static pid_t first_child(void) {
  FILE *f = fopen("/proc/thread-self/children", "r");
  if (!f) { perror("child list"); exit(1); }
  int pid = 0;
  if (fscanf(f, "%d", &pid) != 1) pid = 0;
  fclose(f);
  return pid;
}

static int supervise(void) {
  check(prctl(PR_SET_CHILD_SUBREAPER, 1), "subreaper");
  signal(SIGTERM, stop_worker);
  worker = check(fork(), "fork");
  if (worker == 0) {
    // Keep this engine, its X display and Chrome in one abstract socket scope.
    struct landlock_ruleset_attr scope = { .scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET };
    enforce(check(syscall(SYS_landlock_create_ruleset, &scope, sizeof(scope), 0), "X11 scope"));
    check(execl("/usr/local/bin/node", "node", "/app/src/browser.js", (char *)NULL), "browser engine");
  }
  close(3); // Node IPC belongs to the engine
  int status;
  while (waitpid(worker, &status, 0) < 0) if (errno != EINTR) exit(1);
  worker = 0;
  pid_t pid;
  while ((pid = first_child()) > 0) {
    kill(pid, SIGKILL);
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

int main(int argc, char **argv) {
  if (argc == 2 && !strcmp(argv[1], "check")) {
    first_child();
    enforce(ruleset());
    return 0;
  }
  if (argc == 2 && !strcmp(argv[1], "run")) return supervise();
  if (argc > 3 && !strcmp(argv[1], "chrome")) {
    guard_chrome(ruleset(), argv[2]);
    // Apply the alternative restrictions before starting Chrome. This path
    // is unreachable on a failed or unsupported Landlock setup.
    argv[1] = "/opt/google/chrome/chrome";
    argv[2] = "--no-sandbox";
    check(execv(argv[1], argv + 1), "Chrome");
  }
  return 1;
}
