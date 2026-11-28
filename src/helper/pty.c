/*
 * Native providers for the LilScript pty helper (src/helper/pty-helper.lil).
 *
 * LilScript's native interface has no forkpty/ioctl/poll, so this file holds the minimum
 * POSIX glue: open the pseudo-terminal, fork, make the slave the controlling tty and exec,
 * and one non-blocking relay step (stdin -> master, master -> stdout, control fd 3 lines).
 * Everything else (argument parsing, the control protocol, the foreground-process reports,
 * the process lifecycle) is LilScript.
 *
 * Process shape: Node spawns the helper with `detached: true` (so it is already a session
 * leader). The helper opens the pty and forks. The *parent* (the pid Node knows, so
 * `pty.pid` and the exit status come straight from child_process) makes the slave its
 * controlling terminal and execs the shell. The *child* is the relay: it keeps the master
 * and the stdio pipes to Node, in a process group of its own so terminal signals never
 * reach it.
 */
#define _DEFAULT_SOURCE 1
#define _DARWIN_C_SOURCE 1
#include "pty-helper.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <sys/sysctl.h>
#include <util.h>
#else
#include <pty.h>
#endif

#define CTL_FD 3
#define BUF_SIZE (64 * 1024)

static int g_master = -1;
static int g_slave = -1;
static char **g_argv = NULL;
static int g_argc = 0;
static pid_t g_shell = 0;
static char *g_cwd = NULL;
static char g_tty[256] = "";

static unsigned char g_in[BUF_SIZE]; /* stdin -> master */
static size_t g_in_len = 0;
static size_t g_in_off = 0;
static unsigned char g_out[BUF_SIZE]; /* master -> stdout */
static size_t g_out_len = 0;
static size_t g_out_off = 0;
static char g_ctl[4096]; /* control lines from Node */
static size_t g_ctl_len = 0;

static int g_stdin_open = 1;
static int g_ctl_open = 1;
static int g_master_open = 1;
static int g_shell_gone = 0;
static double g_drain_deadline = 0;
static double g_next_tick = 0;

static int32_t g_op = 0;
static int32_t g_a[4];

/* ---- text conversion between the LilScript UTF-16 ABI and C UTF-8 ---- */

static char *utf8_of(ls_string s) {
  char *out = malloc(s.length * 3 + 1);
  size_t o = 0;
  if (!out) abort();
  for (size_t i = 0; i < s.length; i++) {
    uint32_t c = s.data[i];
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length && s.data[i + 1] >= 0xDC00 && s.data[i + 1] <= 0xDFFF) {
      c = 0x10000 + ((c - 0xD800) << 10) + (s.data[i + 1] - 0xDC00);
      i++;
    } else if (c >= 0xD800 && c <= 0xDFFF) {
      c = 0xFFFD;
    }
    if (c < 0x80) out[o++] = (char)c;
    else if (c < 0x800) { out[o++] = (char)(0xC0 | (c >> 6)); out[o++] = (char)(0x80 | (c & 0x3F)); }
    else if (c < 0x10000) { out[o++] = (char)(0xE0 | (c >> 12)); out[o++] = (char)(0x80 | ((c >> 6) & 0x3F)); out[o++] = (char)(0x80 | (c & 0x3F)); }
    else { out[o++] = (char)(0xF0 | (c >> 18)); out[o++] = (char)(0x80 | ((c >> 12) & 0x3F)); out[o++] = (char)(0x80 | ((c >> 6) & 0x3F)); out[o++] = (char)(0x80 | (c & 0x3F)); }
  }
  out[o] = 0;
  return out;
}

static ls_string string_of_utf8(const char *text) {
  size_t n = strlen(text);
  uint16_t *u = malloc((n + 1) * sizeof(uint16_t));
  size_t o = 0;
  if (!u) abort();
  for (size_t i = 0; i < n;) {
    unsigned char b = (unsigned char)text[i];
    uint32_t c;
    size_t len;
    if (b < 0x80) { c = b; len = 1; }
    else if ((b & 0xE0) == 0xC0) { c = b & 0x1F; len = 2; }
    else if ((b & 0xF0) == 0xE0) { c = b & 0x0F; len = 3; }
    else if ((b & 0xF8) == 0xF0) { c = b & 0x07; len = 4; }
    else { c = 0xFFFD; len = 1; }
    if (len > 1) {
      if (i + len > n) { c = 0xFFFD; len = n - i; }
      else for (size_t k = 1; k < len; k++) c = (c << 6) | ((unsigned char)text[i + k] & 0x3F);
    }
    i += len;
    if (c >= 0x10000) { c -= 0x10000; u[o++] = (uint16_t)(0xD800 + (c >> 10)); u[o++] = (uint16_t)(0xDC00 + (c & 0x3FF)); }
    else u[o++] = (uint16_t)c;
  }
  ls_string r = ls_string_from_utf16(u, o);
  free(u);
  return r;
}

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}

static void set_nonblock(int fd) {
  int flags = fcntl(fd, F_GETFL);
  if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

/* ---- setup ---- */

/* Opens the pseudo-terminal with node-pty's termios and the initial window size. */
int32_t host_pty_open(int32_t cols, int32_t rows, int32_t utf8) {
  struct termios t;
  memset(&t, 0, sizeof t);
  t.c_iflag = ICRNL | IXON | IXANY | IMAXBEL | BRKINT;
#if defined(IUTF8)
  if (utf8) t.c_iflag |= IUTF8;
#else
  (void)utf8;
#endif
  t.c_oflag = OPOST | ONLCR;
  t.c_cflag = CREAD | CS8 | HUPCL;
  t.c_lflag = ICANON | ISIG | IEXTEN | ECHO | ECHOE | ECHOK | ECHOKE | ECHOCTL;
  t.c_cc[VEOF] = 4;
  t.c_cc[VEOL] = (cc_t)-1;
  t.c_cc[VEOL2] = (cc_t)-1;
  t.c_cc[VERASE] = 0x7f;
  t.c_cc[VWERASE] = 23;
  t.c_cc[VKILL] = 21;
  t.c_cc[VREPRINT] = 18;
  t.c_cc[VINTR] = 3;
  t.c_cc[VQUIT] = 0x1c;
  t.c_cc[VSUSP] = 26;
  t.c_cc[VSTART] = 17;
  t.c_cc[VSTOP] = 19;
  t.c_cc[VLNEXT] = 22;
  t.c_cc[VDISCARD] = 15;
  t.c_cc[VMIN] = 1;
  t.c_cc[VTIME] = 0;
#if defined(VDSUSP)
  t.c_cc[VDSUSP] = 25;
#endif
#if defined(VSTATUS)
  t.c_cc[VSTATUS] = 20;
#endif
  cfsetispeed(&t, B38400);
  cfsetospeed(&t, B38400);
  struct winsize ws;
  memset(&ws, 0, sizeof ws);
  ws.ws_col = (unsigned short)cols;
  ws.ws_row = (unsigned short)rows;
  if (openpty(&g_master, &g_slave, NULL, &t, &ws) < 0) return -errno;
  const char *tty = ttyname(g_slave);
  if (tty) snprintf(g_tty, sizeof g_tty, "%s", tty);
  fcntl(g_master, F_SETFD, FD_CLOEXEC);
  fcntl(g_slave, F_SETFD, FD_CLOEXEC);
  return 0;
}

void host_pty_arg(ls_string value) {
  char **next = realloc(g_argv, sizeof(char *) * (size_t)(g_argc + 2));
  if (!next) abort();
  g_argv = next;
  g_argv[g_argc++] = utf8_of(value);
  g_argv[g_argc] = NULL;
}

/* The working directory the shell starts in ("" keeps the helper's). */
void host_pty_cwd(ls_string value) {
  free(g_cwd);
  g_cwd = utf8_of(value);
}

/* The slave's device path, e.g. /dev/ttys007. */
ls_string host_pty_name(void) { return string_of_utf8(g_tty); }

/* 0 in the parent (which becomes the shell), 1 in the relay child, -errno on failure. */
int32_t host_pty_fork(void) {
  pid_t parent = getpid();
  pid_t pid = fork();
  if (pid < 0) return -errno;
  if (pid > 0) {
    /* The relay gets its own process group, so job-control signals for the shell's group
       miss it. Set from the parent, before it can exec or exit: on macOS a child calling
       setpgid(0, 0) while its session-leader parent exits can hang in the kernel. */
    setpgid(pid, pid);
    return 0;
  }
  g_shell = parent;
  signal(SIGPIPE, SIG_IGN);
  signal(SIGHUP, SIG_IGN);
  signal(SIGINT, SIG_IGN);
  signal(SIGQUIT, SIG_IGN);
  signal(SIGTSTP, SIG_IGN);
  signal(SIGTTIN, SIG_IGN);
  signal(SIGTTOU, SIG_IGN);
  close(g_slave);
  g_slave = -1;
  set_nonblock(g_master);
  set_nonblock(STDIN_FILENO);
  set_nonblock(STDOUT_FILENO);
  set_nonblock(CTL_FD);
  return 1;
}

/* In the parent: the slave becomes the controlling terminal and stdio, then exec. */
void host_pty_exec(void) {
  if (setsid() < 0 && errno != EPERM) { /* already a session leader when Node detached us */ }
  if (ioctl(g_slave, TIOCSCTTY, 0) < 0) {
    /* Not fatal for the shell, but job control will be off: say so on the terminal. */
  }
  dup2(g_slave, STDIN_FILENO);
  dup2(g_slave, STDOUT_FILENO);
  dup2(g_slave, STDERR_FILENO);
  if (g_slave > 2) close(g_slave);
  close(g_master);
  close(CTL_FD);
  signal(SIGPIPE, SIG_DFL);
  if (g_cwd && g_cwd[0] && chdir(g_cwd) < 0) {
    perror("chdir(2) failed.");
    _exit(1);
  }
  if (g_argc == 0) host_pty_arg(ls_string_from_utf16((const uint16_t *)u"sh", 2));
  execvp(g_argv[0], g_argv);
  perror("execvp(3) failed.");
  _exit(1);
}

/* ---- relay ---- */

/* A control line "<op> <n> <n> ...": op is its first char, up to four ints follow. */
static int take_ctl_line(void) {
  char *nl = memchr(g_ctl, '\n', g_ctl_len);
  if (!nl) return 0;
  *nl = 0;
  g_op = (unsigned char)g_ctl[0];
  for (int k = 0; k < 4; k++) g_a[k] = 0;
  char *p = g_ctl + 1;
  for (int k = 0; k < 4; k++) {
    while (*p == ' ') p++;
    if (!*p) break;
    g_a[k] = (int32_t)strtol(p, &p, 10);
  }
  size_t used = (size_t)(nl - g_ctl) + 1;
  memmove(g_ctl, g_ctl + used, g_ctl_len - used);
  g_ctl_len -= used;
  return 1;
}

static int finished(void) {
  if (g_out_off < g_out_len) return 0;
  if (!g_master_open) return 1;
  if (!g_stdin_open && !g_ctl_open) return 1; /* Node closed everything: nobody to relay to */
  if (g_shell_gone && now_ms() >= g_drain_deadline) return 1;
  return 0;
}

/*
 * One relay step. Returns 1 when a control line is ready (read it with host_pty_ctl_*),
 * 2 when relaying is over, 3 on the periodic tick (every `tick_ms`).
 */
int32_t host_pty_step(int32_t tick_ms) {
  for (;;) {
    if (take_ctl_line()) return 1;
    if (finished()) return 2;
    double t = now_ms();
    if (t >= g_next_tick) { g_next_tick = t + tick_ms; return 3; }
    if (!g_shell_gone && getppid() != g_shell) {
      g_shell_gone = 1; /* reparented: the shell exited; drain what the pty still holds */
      g_drain_deadline = t + 200;
    }

    struct pollfd fds[4];
    int nfds = 0, i_in = -1, i_master = -1, i_out = -1, i_ctl = -1;
    if (g_stdin_open && g_in_len == 0) { i_in = nfds; fds[nfds].fd = STDIN_FILENO; fds[nfds].events = POLLIN; nfds++; }
    if (g_master_open) {
      short ev = 0;
      if (g_out_len == 0) ev |= POLLIN;
      if (g_in_off < g_in_len) ev |= POLLOUT;
      if (ev) { i_master = nfds; fds[nfds].fd = g_master; fds[nfds].events = ev; nfds++; }
    }
    if (g_out_off < g_out_len) { i_out = nfds; fds[nfds].fd = STDOUT_FILENO; fds[nfds].events = POLLOUT; nfds++; }
    if (g_ctl_open) { i_ctl = nfds; fds[nfds].fd = CTL_FD; fds[nfds].events = POLLIN; nfds++; }

    int timeout = (int)(g_next_tick - t) + 1;
    if (g_shell_gone) timeout = timeout > 20 ? 20 : timeout;
    if (timeout < 0) timeout = 0;
    int r = poll(fds, (nfds_t)nfds, timeout);
    if (r < 0) {
      if (errno == EINTR) continue;
      return 2;
    }

    if (i_ctl >= 0 && fds[i_ctl].revents) {
      ssize_t n = read(CTL_FD, g_ctl + g_ctl_len, sizeof g_ctl - g_ctl_len - 1);
      if (n > 0) g_ctl_len += (size_t)n;
      else if (n == 0 || (errno != EAGAIN && errno != EINTR)) g_ctl_open = 0;
      if (g_ctl_len >= sizeof g_ctl - 1) g_ctl_len = 0; /* malformed: drop */
    }
    if (i_in >= 0 && fds[i_in].revents) {
      ssize_t n = read(STDIN_FILENO, g_in, BUF_SIZE);
      if (n > 0) { g_in_len = (size_t)n; g_in_off = 0; }
      else if (n == 0 || (errno != EAGAIN && errno != EINTR)) g_stdin_open = 0;
    }
    if (i_master >= 0 && fds[i_master].revents) {
      if (g_in_off < g_in_len && (fds[i_master].revents & POLLOUT)) {
        ssize_t n = write(g_master, g_in + g_in_off, g_in_len - g_in_off);
        if (n > 0) { g_in_off += (size_t)n; if (g_in_off == g_in_len) g_in_len = g_in_off = 0; }
        else if (n < 0 && errno != EAGAIN && errno != EINTR) g_in_len = g_in_off = 0;
      }
      if (g_out_len == 0 && (fds[i_master].revents & (POLLIN | POLLHUP | POLLERR))) {
        ssize_t n = read(g_master, g_out, BUF_SIZE);
        if (n > 0) { g_out_len = (size_t)n; g_out_off = 0; }
        else if (n == 0 || (errno != EAGAIN && errno != EINTR)) g_master_open = 0; /* EIO: every slave closed */
      }
    }
    (void)i_out;
    if (g_out_off < g_out_len) { /* non-blocking: EAGAIN just waits for the next POLLOUT */
      ssize_t n = write(STDOUT_FILENO, g_out + g_out_off, g_out_len - g_out_off);
      if (n > 0) { g_out_off += (size_t)n; if (g_out_off == g_out_len) g_out_len = g_out_off = 0; }
      else if (n < 0 && errno != EAGAIN && errno != EINTR) { g_out_len = g_out_off = 0; g_master_open = 0; }
    }
  }
}

int32_t host_pty_ctl_op(void) { return g_op; }
int32_t host_pty_ctl_arg(int32_t index) { return (index >= 0 && index < 4) ? g_a[index] : 0; }

/* TIOCSWINSZ: the kernel sends SIGWINCH to the foreground process group. */
int32_t host_pty_resize(int32_t cols, int32_t rows, int32_t pixel_width, int32_t pixel_height) {
  struct winsize ws;
  ws.ws_col = (unsigned short)cols;
  ws.ws_row = (unsigned short)rows;
  ws.ws_xpixel = (unsigned short)pixel_width;
  ws.ws_ypixel = (unsigned short)pixel_height;
  return ioctl(g_master, TIOCSWINSZ, &ws) < 0 ? -errno : 0;
}

/* Name of the terminal's foreground process group leader ("" when unknown). */
ls_string host_pty_foreground(void) {
  char name[1024];
  name[0] = 0;
  pid_t pgrp = tcgetpgrp(g_master);
  if (pgrp > 0) {
#if defined(__APPLE__)
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, (int)pgrp};
    struct kinfo_proc kp;
    size_t size = sizeof kp;
    if (sysctl(mib, 4, &kp, &size, NULL, 0) == 0 && size > 0) {
      snprintf(name, sizeof name, "%s", kp.kp_proc.p_comm);
    }
#else
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/cmdline", (int)pgrp);
    FILE *f = fopen(path, "r");
    if (f) {
      size_t n = fread(name, 1, sizeof name - 1, f);
      name[n] = 0;
      fclose(f);
    }
#endif
  }
  for (char *p = name; *p; p++) if (*p == '\n') *p = ' ';
  return string_of_utf8(name);
}

/* Writes one UTF-8 frame to Node on the control fd (blocking until written). */
void host_pty_send(ls_string frame) {
  char *text = utf8_of(frame);
  size_t len = strlen(text), off = 0;
  while (off < len && g_ctl_open) {
    ssize_t n = write(CTL_FD, text + off, len - off);
    if (n > 0) off += (size_t)n;
    else if (n < 0 && errno == EAGAIN) { struct pollfd p = {CTL_FD, POLLOUT, 0}; poll(&p, 1, 100); }
    else if (n < 0 && errno == EINTR) continue;
    else break;
  }
  free(text);
}

/* Writes an error line to the helper's stderr pipe. */
void host_pty_error(ls_string text) {
  char *t = utf8_of(text);
  (void)!write(STDERR_FILENO, t, strlen(t));
  free(t);
}
