// Called only inside a new unprivileged user + network namespace. Bring up its
// sole interface for X/Chrome's private control traffic, then discard all caps.
#include <linux/capability.h>
#include <net/if.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/prctl.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>

static void check(int result, const char *name) {
  if (result < 0) { perror(name); exit(1); }
}
int main(void) {
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  check(fd, "socket");
  struct ifreq req = { .ifr_name = "lo" };
  check(ioctl(fd, SIOCGIFFLAGS, &req), "loopback flags");
  req.ifr_flags |= IFF_UP;
  check(ioctl(fd, SIOCSIFFLAGS, &req), "enable loopback");
  close(fd);
  struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3 };
  struct __user_cap_data_struct caps[2] = {0};
  check(syscall(SYS_capset, &header, caps), "drop capabilities");
  check(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "no new privileges");
  if (getenv("CHECK_NAMESPACE")) return 0;
  check(execl("/usr/local/bin/node", "node", "/app/src/browser.js", (char *)NULL), "start browser");
}
