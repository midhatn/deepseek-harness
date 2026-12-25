/*
 * Minimal one-shot Linux subprocess bootstrap for @deepseek-ai/dsh-subprocess-local.
 *
 * Replaces spawning a full Node.js + koffi runtime inside `systemd-run --user --scope`
 * on every tool/shell invocation (upstream discussion #15978), cutting ~50-110 ms per spawn,
 * while also resetting SIGPIPE and SIGXFSZ to SIG_DFL before execve (discussion #16300).
 *
 * Protocol parity with `spawn-runner.ts` / `runner-protocol.ts` / `linux-execve.ts`:
 *   - Reads absolute launch-request locator from DSH_SUBPROCESS_RUNNER
 *     (must end with "/launch-request.json").
 *   - Validates argv[1] == "--" and argc >= 3; target argv is argv + 2.
 *   - Reads and immediately unlinks launch-request.json (one-shot consumption).
 *   - Parses strict JSON object with required {cwd, env} and optional {pipeFds, control}.
 *   - chdir(cwd), clears FD_CLOEXEC on [0, 1, 2] (+ fd 7 when control == "pipe"),
 *     clears O_NONBLOCK on pipeFds, resets SIGPIPE & SIGXFSZ to SIG_DFL.
 *   - Resolves target via PATH (with ENOEXEC -> /bin/sh fallback) and calls execve().
 *   - On any pre-exec failure, writes a mode-0600 sibling startup-error.json and exits 127.
 */
#define _GNU_SOURCE

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define RUNNER_ENV_NAME "DSH_SUBPROCESS_RUNNER"
#define REQUEST_SUFFIX "/launch-request.json"
#define ERROR_FILENAME "/startup-error.json"
#define SUBPROCESS_CONTROL_FD 7
#define MAX_REQUEST_BYTES (16u * 1024u * 1024u)

typedef struct {
  char *data;
  size_t len;
  size_t cap;
} StrBuf;

static bool sb_reserve(StrBuf *b, size_t extra) {
  if (extra > SIZE_MAX - b->len - 1) return false;
  size_t need = b->len + extra + 1;
  if (need <= b->cap) return true;
  size_t next = b->cap ? b->cap * 2 : 128;
  while (next < need) {
    if (next > SIZE_MAX / 2) {
      next = need;
      break;
    }
    next *= 2;
  }
  char *p = (char *)realloc(b->data, next);
  if (!p) return false;
  b->data = p;
  b->cap = next;
  return true;
}

static bool sb_push_char(StrBuf *b, char c) {
  if (!sb_reserve(b, 1)) return false;
  b->data[b->len++] = c;
  b->data[b->len] = '\0';
  return true;
}

static bool sb_push_mem(StrBuf *b, const char *s, size_t n) {
  if (!sb_reserve(b, n)) return false;
  if (n > 0) memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = '\0';
  return true;
}

static bool sb_push_str(StrBuf *b, const char *s) {
  return sb_push_mem(b, s, strlen(s));
}

static bool sb_push_json_str(StrBuf *b, const char *s) {
  if (!sb_push_char(b, '"')) return false;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    unsigned char ch = *p;
    switch (ch) {
      case '"':  if (!sb_push_str(b, "\\\"")) return false; break;
      case '\\': if (!sb_push_str(b, "\\\\")) return false; break;
      case '\b': if (!sb_push_str(b, "\\b"))  return false; break;
      case '\f': if (!sb_push_str(b, "\\f"))  return false; break;
      case '\n': if (!sb_push_str(b, "\\n"))  return false; break;
      case '\r': if (!sb_push_str(b, "\\r"))  return false; break;
      case '\t': if (!sb_push_str(b, "\\t"))  return false; break;
      default:
        if (ch < 0x20) {
          char esc[8];
          snprintf(esc, sizeof(esc), "\\u%04x", (unsigned)ch);
          if (!sb_push_str(b, esc)) return false;
        } else {
          if (!sb_push_char(b, (char)ch)) return false;
        }
        break;
    }
  }
  return sb_push_char(b, '"');
}

static const char *errno_to_code(int err) {
  switch (err) {
    case EACCES: return "EACCES";
    case EAGAIN: return "EAGAIN";
    case EBADF: return "EBADF";
    case EBUSY: return "EBUSY";
    case EEXIST: return "EEXIST";
    case EFAULT: return "EFAULT";
    case EFBIG: return "EFBIG";
    case EINTR: return "EINTR";
    case EINVAL: return "EINVAL";
    case EIO: return "EIO";
    case EISDIR: return "EISDIR";
    case ELOOP: return "ELOOP";
    case EMFILE: return "EMFILE";
    case ENAMETOOLONG: return "ENAMETOOLONG";
    case ENFILE: return "ENFILE";
    case ENOENT: return "ENOENT";
    case ENOEXEC: return "ENOEXEC";
    case ENOMEM: return "ENOMEM";
    case ENOSPC: return "ENOSPC";
    case ENOTDIR: return "ENOTDIR";
    case EPERM: return "EPERM";
    case EROFS: return "EROFS";
    case ETXTBSY: return "ETXTBSY";
    case E2BIG: return "E2BIG";
    default: return "UNKNOWN";
  }
}

static void write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t w = write(fd, buf + off, len - off);
    if (w < 0) {
      if (errno == EINTR) continue;
      break;
    }
    off += (size_t)w;
  }
}

static void write_startup_error(
    const char *error_path,
    const char *message,
    const char *code,
    const char *syscall_name,
    const char *path) {
  if (!error_path) return;
  StrBuf json = {0};
  if (!sb_push_str(&json, "{\"type\":\"error\",\"error\":{\"name\":\"Error\",\"message\":")) goto out;
  if (!sb_push_json_str(&json, message ? message : "subprocess runner error")) goto out;
  if (code) {
    if (!sb_push_str(&json, ",\"code\":") || !sb_push_json_str(&json, code)) goto out;
  }
  if (syscall_name) {
    if (!sb_push_str(&json, ",\"syscall\":") || !sb_push_json_str(&json, syscall_name)) goto out;
  }
  if (path) {
    if (!sb_push_str(&json, ",\"path\":") || !sb_push_json_str(&json, path)) goto out;
  }
  if (!sb_push_str(&json, "}}")) goto out;

  int fd = open(error_path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
  if (fd >= 0) {
    write_all(fd, json.data, json.len);
    close(fd);
  }
out:
  free(json.data);
}

static void fail_spawn_errno(const char *error_path, const char *prog, int err) {
  const char *code = errno_to_code(err);
  StrBuf syscall_buf = {0};
  StrBuf msg_buf = {0};
  if (sb_push_str(&syscall_buf, "spawn ") && sb_push_str(&syscall_buf, prog) &&
      sb_push_str(&msg_buf, "spawn ") && sb_push_str(&msg_buf, prog) &&
      sb_push_char(&msg_buf, ' ') && sb_push_str(&msg_buf, code)) {
    write_startup_error(error_path, msg_buf.data, code, syscall_buf.data, prog);
  } else {
    write_startup_error(error_path, "spawn failed", code, "spawn", prog);
  }
  free(syscall_buf.data);
  free(msg_buf.data);
  _exit(127);
}

/* ---- Strict RFC-8259 JSON parser for LinuxLaunchRequest ---- */

typedef struct {
  const char *src;
  size_t len;
  size_t pos;
} JsonParser;

static void jp_skip_ws(JsonParser *p) {
  while (p->pos < p->len) {
    char c = p->src[p->pos];
    if (c == ' ' || c == '\t' || c == '\n' || c == '\r') p->pos++;
    else break;
  }
}

static bool jp_parse_hex4(JsonParser *p, uint32_t *out) {
  if (p->pos + 4 > p->len) return false;
  uint32_t v = 0;
  for (int i = 0; i < 4; i++) {
    char c = p->src[p->pos++];
    v <<= 4;
    if (c >= '0' && c <= '9') v |= (uint32_t)(c - '0');
    else if (c >= 'a' && c <= 'f') v |= (uint32_t)(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F') v |= (uint32_t)(c - 'A' + 10);
    else return false;
  }
  *out = v;
  return true;
}

static bool sb_push_utf8(StrBuf *b, uint32_t cp) {
  if (cp == 0) return false; /* NUL bytes cannot appear in POSIX cwd/env strings */
  if (cp <= 0x7Fu) {
    return sb_push_char(b, (char)cp);
  } else if (cp <= 0x7FFu) {
    char tmp[2] = {
      (char)(0xC0u | (cp >> 6)),
      (char)(0x80u | (cp & 0x3Fu)),
    };
    return sb_push_mem(b, tmp, 2);
  } else if (cp <= 0xFFFFu) {
    char tmp[3] = {
      (char)(0xE0u | (cp >> 12)),
      (char)(0x80u | ((cp >> 6) & 0x3Fu)),
      (char)(0x80u | (cp & 0x3Fu)),
    };
    return sb_push_mem(b, tmp, 3);
  } else if (cp <= 0x10FFFFu) {
    char tmp[4] = {
      (char)(0xF0u | (cp >> 18)),
      (char)(0x80u | ((cp >> 12) & 0x3Fu)),
      (char)(0x80u | ((cp >> 6) & 0x3Fu)),
      (char)(0x80u | (cp & 0x3Fu)),
    };
    return sb_push_mem(b, tmp, 4);
  }
  return false;
}

static bool jp_parse_string(JsonParser *p, char **out) {
  jp_skip_ws(p);
  if (p->pos >= p->len || p->src[p->pos] != '"') return false;
  p->pos++;
  StrBuf b = {0};
  if (!sb_reserve(&b, 16)) return false;
  b.data[0] = '\0';
  while (p->pos < p->len) {
    unsigned char c = (unsigned char)p->src[p->pos++];
    if (c == '"') {
      *out = b.data;
      return true;
    }
    if (c < 0x20) {
      free(b.data);
      return false;
    }
    if (c != '\\') {
      if (!sb_push_char(&b, (char)c)) { free(b.data); return false; }
      continue;
    }
    if (p->pos >= p->len) { free(b.data); return false; }
    char esc = p->src[p->pos++];
    switch (esc) {
      case '"':  if (!sb_push_char(&b, '"'))  { free(b.data); return false; } break;
      case '\\': if (!sb_push_char(&b, '\\')) { free(b.data); return false; } break;
      case '/':  if (!sb_push_char(&b, '/'))  { free(b.data); return false; } break;
      case 'b':  if (!sb_push_char(&b, '\b')) { free(b.data); return false; } break;
      case 'f':  if (!sb_push_char(&b, '\f')) { free(b.data); return false; } break;
      case 'n':  if (!sb_push_char(&b, '\n')) { free(b.data); return false; } break;
      case 'r':  if (!sb_push_char(&b, '\r')) { free(b.data); return false; } break;
      case 't':  if (!sb_push_char(&b, '\t')) { free(b.data); return false; } break;
      case 'u': {
        uint32_t u1 = 0;
        if (!jp_parse_hex4(p, &u1)) { free(b.data); return false; }
        uint32_t cp = u1;
        if (u1 >= 0xD800u && u1 <= 0xDBFFu) {
          if (p->pos + 2 > p->len || p->src[p->pos] != '\\' || p->src[p->pos + 1] != 'u') {
            free(b.data);
            return false;
          }
          p->pos += 2;
          uint32_t u2 = 0;
          if (!jp_parse_hex4(p, &u2) || u2 < 0xDC00u || u2 > 0xDFFFu) {
            free(b.data);
            return false;
          }
          cp = 0x10000u + (((u1 - 0xD800u) << 10) | (u2 - 0xDC00u));
        } else if (u1 >= 0xDC00u && u1 <= 0xDFFFu) {
          free(b.data);
          return false;
        }
        if (!sb_push_utf8(&b, cp)) { free(b.data); return false; }
        break;
      }
      default:
        free(b.data);
        return false;
    }
  }
  free(b.data);
  return false;
}

typedef struct {
  char *cwd;
  char **envp;
  size_t env_count;
  size_t env_cap;
  const char *env_path; /* points into envp entry after "PATH=" */
  bool pipe_fd[3];
  bool control_pipe;
  bool has_cwd;
  bool has_env;
  bool has_pipe_fds;
  bool has_control;
} LaunchRequest;

static void free_request(LaunchRequest *r) {
  free(r->cwd);
  if (r->envp) {
    for (size_t i = 0; i < r->env_count; i++) free(r->envp[i]);
    free(r->envp);
  }
}

static bool req_push_env(LaunchRequest *r, const char *k, const char *v) {
  size_t kl = strlen(k);
  size_t vl = strlen(v);
  if (kl > SIZE_MAX - vl - 2) return false;
  char *entry = (char *)malloc(kl + vl + 2);
  if (!entry) return false;
  memcpy(entry, k, kl);
  entry[kl] = '=';
  memcpy(entry + kl + 1, v, vl + 1);
  if (r->env_count + 2 > r->env_cap) {
    size_t next = r->env_cap ? r->env_cap * 2 : 64;
    char **arr = (char **)realloc(r->envp, next * sizeof(char *));
    if (!arr) { free(entry); return false; }
    r->envp = arr;
    r->env_cap = next;
  }
  r->envp[r->env_count++] = entry;
  r->envp[r->env_count] = NULL;
  if (strcmp(k, "PATH") == 0) {
    r->env_path = entry + kl + 1;
  }
  return true;
}

static bool parse_env_object(JsonParser *p, LaunchRequest *r) {
  jp_skip_ws(p);
  if (p->pos >= p->len || p->src[p->pos] != '{') return false;
  p->pos++;
  /* Always allocate at least { NULL } so execve envp is non-NULL even for {} */
  r->envp = (char **)calloc(1, sizeof(char *));
  if (!r->envp) return false;
  r->env_cap = 1;
  r->env_count = 0;

  jp_skip_ws(p);
  if (p->pos < p->len && p->src[p->pos] == '}') {
    p->pos++;
    return true;
  }
  for (;;) {
    char *k = NULL;
    char *v = NULL;
    if (!jp_parse_string(p, &k)) return false;
    jp_skip_ws(p);
    if (p->pos >= p->len || p->src[p->pos] != ':') { free(k); return false; }
    p->pos++;
    if (!jp_parse_string(p, &v)) { free(k); return false; }
    bool ok = req_push_env(r, k, v);
    free(k);
    free(v);
    if (!ok) return false;
    jp_skip_ws(p);
    if (p->pos >= p->len) return false;
    if (p->src[p->pos] == ',') {
      p->pos++;
      continue;
    }
    if (p->src[p->pos] == '}') {
      p->pos++;
      return true;
    }
    return false;
  }
}

static bool parse_pipe_fds(JsonParser *p, LaunchRequest *r) {
  jp_skip_ws(p);
  if (p->pos >= p->len || p->src[p->pos] != '[') return false;
  p->pos++;
  jp_skip_ws(p);
  if (p->pos < p->len && p->src[p->pos] == ']') {
    p->pos++;
    return true;
  }
  for (;;) {
    jp_skip_ws(p);
    if (p->pos >= p->len) return false;
    char c = p->src[p->pos];
    if (c != '0' && c != '1' && c != '2') return false;
    p->pos++;
    /* Reject multi-digit numbers or floats like 10 or 1.5 */
    if (p->pos < p->len) {
      char next = p->src[p->pos];
      if ((next >= '0' && next <= '9') || next == '.' || next == 'e' || next == 'E') return false;
    }
    r->pipe_fd[c - '0'] = true;
    jp_skip_ws(p);
    if (p->pos >= p->len) return false;
    if (p->src[p->pos] == ',') {
      p->pos++;
      continue;
    }
    if (p->src[p->pos] == ']') {
      p->pos++;
      return true;
    }
    return false;
  }
}

static bool parse_launch_request(const char *src, size_t len, LaunchRequest *r) {
  memset(r, 0, sizeof(*r));
  JsonParser p = { src, len, 0 };
  jp_skip_ws(&p);
  if (p.pos >= p.len || p.src[p.pos] != '{') return false;
  p.pos++;
  jp_skip_ws(&p);
  if (p.pos < p.len && p.src[p.pos] == '}') return false; /* missing cwd/env */

  for (;;) {
    char *key = NULL;
    if (!jp_parse_string(&p, &key)) return false;
    jp_skip_ws(&p);
    if (p.pos >= p.len || p.src[p.pos] != ':') { free(key); return false; }
    p.pos++;
    bool ok = false;
    if (strcmp(key, "cwd") == 0 && !r->has_cwd) {
      ok = jp_parse_string(&p, &r->cwd);
      r->has_cwd = ok;
    } else if (strcmp(key, "env") == 0 && !r->has_env) {
      ok = parse_env_object(&p, r);
      r->has_env = ok;
    } else if (strcmp(key, "pipeFds") == 0 && !r->has_pipe_fds) {
      ok = parse_pipe_fds(&p, r);
      r->has_pipe_fds = ok;
    } else if (strcmp(key, "control") == 0 && !r->has_control) {
      char *val = NULL;
      if (jp_parse_string(&p, &val)) {
        ok = (strcmp(val, "pipe") == 0);
        r->control_pipe = ok;
        free(val);
      }
      r->has_control = ok;
    }
    free(key);
    if (!ok) return false;
    jp_skip_ws(&p);
    if (p.pos >= p.len) return false;
    if (p.src[p.pos] == ',') {
      p.pos++;
      continue;
    }
    if (p.src[p.pos] == '}') {
      p.pos++;
      break;
    }
    return false;
  }
  jp_skip_ws(&p);
  return p.pos == p.len && r->has_cwd && r->has_env;
}

static bool read_file_all(const char *path, char **out_buf, size_t *out_len, int *out_err) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    *out_err = errno;
    return false;
  }
  size_t cap = 4096;
  size_t len = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) {
    close(fd);
    *out_err = ENOMEM;
    return false;
  }
  for (;;) {
    if (len + 4096 > cap) {
      if (cap >= MAX_REQUEST_BYTES) {
        free(buf);
        close(fd);
        *out_err = EFBIG;
        return false;
      }
      size_t next = cap * 2;
      if (next > MAX_REQUEST_BYTES + 1) next = MAX_REQUEST_BYTES + 1;
      char *grown = (char *)realloc(buf, next);
      if (!grown) {
        free(buf);
        close(fd);
        *out_err = ENOMEM;
        return false;
      }
      buf = grown;
      cap = next;
    }
    ssize_t n = read(fd, buf + len, cap - len - 1);
    if (n < 0) {
      if (errno == EINTR) continue;
      *out_err = errno;
      free(buf);
      close(fd);
      return false;
    }
    if (n == 0) break;
    len += (size_t)n;
    if (len > MAX_REQUEST_BYTES) {
      free(buf);
      close(fd);
      *out_err = EFBIG;
      return false;
    }
  }
  close(fd);
  buf[len] = '\0';
  *out_buf = buf;
  *out_len = len;
  return true;
}

static int prepare_fds_and_signals(const LaunchRequest *r) {
  int fds[4] = { 0, 1, 2, SUBPROCESS_CONTROL_FD };
  int count = r->control_pipe ? 4 : 3;
  for (int i = 0; i < count; i++) {
    int fd = fds[i];
    int flags = fcntl(fd, F_GETFD, 0);
    if (flags == -1) return errno;
    if ((flags & FD_CLOEXEC) != 0) {
      if (fcntl(fd, F_SETFD, flags & ~FD_CLOEXEC) == -1) return errno;
    }
  }
  for (int fd = 0; fd < 3; fd++) {
    if (!r->pipe_fd[fd]) continue;
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags == -1) return errno;
    if ((flags & O_NONBLOCK) != 0) {
      if (fcntl(fd, F_SETFL, flags & ~O_NONBLOCK) == -1) return errno;
    }
  }
  /* Discussion #16300: Node.js ignores SIGPIPE and SIGXFSZ; restore POSIX defaults before execve. */
  (void)signal(SIGPIPE, SIG_DFL);
  (void)signal(SIGXFSZ, SIG_DFL);
  return 0;
}

static int exec_linux_file(const char *file, char *const target_argv[], int target_argc, char *const envp[]) {
  execve(file, target_argv, envp);
  int err = errno;
  if (err != ENOEXEC) return err;
  /* POSIX/Node ENOEXEC fallback: execute script through /bin/sh */
  char **sh_argv = (char **)malloc(((size_t)target_argc + 2) * sizeof(char *));
  if (!sh_argv) return ENOMEM;
  sh_argv[0] = (char *)"/bin/sh";
  sh_argv[1] = (char *)file;
  for (int i = 1; i < target_argc; i++) {
    sh_argv[i + 1] = target_argv[i];
  }
  sh_argv[target_argc + 1] = NULL;
  execve("/bin/sh", sh_argv, envp);
  err = errno;
  free(sh_argv);
  return err;
}

static char *get_current_cwd(void) {
  size_t cap = 4096;
  for (;;) {
    char *buf = (char *)malloc(cap);
    if (!buf) return NULL;
    if (getcwd(buf, cap) != NULL) return buf;
    free(buf);
    if (errno != ERANGE || cap > (1u << 20)) return NULL;
    cap *= 2;
  }
}

int main(int argc, char **argv) {
  const char *req_path = getenv(RUNNER_ENV_NAME);
  if (!req_path || req_path[0] != '/') return 127;

  size_t req_len = strlen(req_path);
  size_t suf_len = strlen(REQUEST_SUFFIX);
  if (req_len <= suf_len || strcmp(req_path + req_len - suf_len, REQUEST_SUFFIX) != 0) {
    return 127;
  }

  /* Derive sibling startup-error.json path */
  size_t dir_len = req_len - suf_len;
  size_t err_fn_len = strlen(ERROR_FILENAME);
  char *error_path = (char *)malloc(dir_len + err_fn_len + 1);
  if (!error_path) return 127;
  memcpy(error_path, req_path, dir_len);
  memcpy(error_path + dir_len, ERROR_FILENAME, err_fn_len + 1);

  if (argc < 3 || strcmp(argv[1], "--") != 0) {
    write_startup_error(
        error_path,
        "subprocess runner requires target argv after a private -- delimiter",
        NULL, NULL, NULL);
    free(error_path);
    return 127;
  }

  char *raw = NULL;
  size_t raw_len = 0;
  int io_err = 0;
  if (!read_file_all(req_path, &raw, &raw_len, &io_err)) {
    const char *code = errno_to_code(io_err);
    write_startup_error(error_path, strerror(io_err), code, "open", req_path);
    free(error_path);
    return 127;
  }
  if (unlink(req_path) != 0) {
    int uerr = errno;
    free(raw);
    write_startup_error(error_path, strerror(uerr), errno_to_code(uerr), "unlink", req_path);
    free(error_path);
    return 127;
  }

  LaunchRequest req;
  if (!parse_launch_request(raw, raw_len, &req)) {
    free(raw);
    free_request(&req);
    write_startup_error(
        error_path,
        "subprocess runner received an invalid Linux launch request",
        NULL, NULL, NULL);
    free(error_path);
    return 127;
  }
  free(raw);

  char **target_argv = argv + 2;
  int target_argc = argc - 2;
  const char *prog = target_argv[0];

  if (chdir(req.cwd) != 0) {
    int err = errno;
    free_request(&req);
    fail_spawn_errno(error_path, prog, err);
  }

  int prep_err = prepare_fds_and_signals(&req);
  if (prep_err != 0) {
    free_request(&req);
    fail_spawn_errno(error_path, prog, prep_err);
  }

  if (strchr(prog, '/') != NULL) {
    int err = exec_linux_file(prog, target_argv, target_argc, req.envp);
    free_request(&req);
    fail_spawn_errno(error_path, prog, err);
  }

  char *resolved_cwd = get_current_cwd();
  const char *cwd_for_path = resolved_cwd ? resolved_cwd : req.cwd;
  const char *path_env = req.env_path ? req.env_path : "/usr/bin:/bin";
  int perm_err = 0;
  const char *seg = path_env;
  for (;;) {
    const char *colon = strchr(seg, ':');
    size_t seg_len = colon ? (size_t)(colon - seg) : strlen(seg);
    StrBuf cand = {0};
    bool built = true;
    if (seg_len > 0 && seg[0] == '/') {
      built = sb_push_mem(&cand, seg, seg_len);
    } else {
      built = sb_push_str(&cand, cwd_for_path);
      if (built && cand.len > 0 && cand.data[cand.len - 1] != '/') {
        built = sb_push_char(&cand, '/');
      }
      if (built && seg_len > 0) {
        built = sb_push_mem(&cand, seg, seg_len);
      }
    }
    if (built && cand.len > 0 && cand.data[cand.len - 1] != '/') {
      built = sb_push_char(&cand, '/');
    }
    if (built) built = sb_push_str(&cand, prog);
    if (!built) {
      free(cand.data);
      free(resolved_cwd);
      free_request(&req);
      fail_spawn_errno(error_path, prog, ENOMEM);
    }

    int err = exec_linux_file(cand.data, target_argv, target_argc, req.envp);
    free(cand.data);
    if (err == EACCES) {
      if (perm_err == 0) perm_err = EACCES;
    } else if (err != ENOENT && err != ENOTDIR) {
      free(resolved_cwd);
      free_request(&req);
      fail_spawn_errno(error_path, prog, err);
    }
    if (!colon) break;
    seg = colon + 1;
  }

  free(resolved_cwd);
  free_request(&req);
  fail_spawn_errno(error_path, prog, perm_err ? perm_err : ENOENT);
}
