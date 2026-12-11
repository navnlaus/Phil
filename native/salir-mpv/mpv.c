/* phil's video, in salir: libmpv as a salir plugin (salir.h). A page puts
 * <salir-embed kind="mpv"> where the video goes; mpv draws into salir's GL
 * context there (decoding on the GPU, as it decides: hwdec=auto-safe), plays
 * its sound itself, and is driven by messages, JSON as libmpv's own nodes:
 *
 *   to it   {"command": ["loadfile", "/path", "replace"]}   mpv's commands (a player's: COMMANDS)
 *           {"set": {"pause": true, "volume": 50}}           properties (PROPERTIES)
 *           {"observe": ["time-pos", "pause", ...]}          their changes sent back
 *           {"unobserve": ["time-pos", ...]}                 no more (what's only shown now and then: stats)
 *   from it {"properties": {"time-pos": 12.5, ...}}          those changed (at most 20 times a second)
 *           {"event": "file-loaded" | "playback-restart" | "seek" | "end-file", "reason"?, "error"?}
 *           {"error": "...", "command": [...]}               a command that failed
 *
 * The element's attributes are mpv's options (<salir-embed kind="mpv" hwdec="no">); one changed
 * later, the property of that name (PROPERTIES). SALIR_MPV_AO: its sound's output (null: none, tests).
 *
 * salir's thread (render(), message()) only draws and passes on, never waiting for mpv's core
 * (libmpv's rule for the thread that renders: the asynchronous calls); mpv's events are read on a
 * thread of the player's own, and sent from there (the host's send() is any thread's): heard
 * whether or not the element is drawn (hidden, its window not shown), and no frame drawn to tell them.
 * Built by scripts/install.sh (cc ... -lmpv) into ~/.local/lib/phil/salir-mpv.so. */
#include "salir.h"
#include <math.h>
#include <mpv/client.h>
#include <mpv/render_gl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define SEND_EVERY 0.05 /* properties sent at most this often, seconds */

/* A command asked of mpv, not answered yet: as JSON, to say which failed. */
struct asked {
  struct asked *next;
  char *json;
};

struct player {
  const salir_host *host;
  mpv_handle *mpv;
  mpv_render_context *render;
  pthread_t thread; /* its events' (events()) */
  atomic_int quit;
  pthread_mutex_t lock; /* asked's */
  struct asked *asked;
  /* (The events' thread's own:) */
  char *pending; /* properties changed, not yet sent: `"name": value, ...` */
  size_t len, cap;
  double sent_at;
};

/* ------------------------------------------------------------- text */

struct buf {
  char *s;
  size_t len, cap;
};

static void put(struct buf *b, const char *s, size_t n) {
  if (b->len + n + 1 > b->cap) {
    b->cap = (b->len + n + 1) * 2;
    b->s = realloc(b->s, b->cap);
  }
  memcpy(b->s + b->len, s, n);
  b->len += n;
  b->s[b->len] = 0;
}
static void puts_(struct buf *b, const char *s) { put(b, s, strlen(s)); }

static void put_string(struct buf *b, const char *s) {
  puts_(b, "\"");
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    char esc[8];
    if (*p == '"' || *p == '\\') esc[0] = '\\', esc[1] = *p, esc[2] = 0;
    else if (*p < 0x20) snprintf(esc, sizeof esc, "\\u%04x", *p);
    else esc[0] = *p, esc[1] = 0;
    puts_(b, esc);
  }
  puts_(b, "\"");
}

/* An mpv node as JSON. */
static void put_node(struct buf *b, const mpv_node *n) {
  char num[40];
  switch (n->format) {
  case MPV_FORMAT_STRING: put_string(b, n->u.string); break;
  case MPV_FORMAT_FLAG: puts_(b, n->u.flag ? "true" : "false"); break;
  case MPV_FORMAT_INT64: snprintf(num, sizeof num, "%lld", (long long)n->u.int64), puts_(b, num); break;
  case MPV_FORMAT_DOUBLE:
    if (isfinite(n->u.double_)) snprintf(num, sizeof num, "%.17g", n->u.double_), puts_(b, num);
    else puts_(b, "null");
    break;
  case MPV_FORMAT_NODE_ARRAY:
  case MPV_FORMAT_NODE_MAP: {
    const int map = n->format == MPV_FORMAT_NODE_MAP;
    puts_(b, map ? "{" : "[");
    for (int i = 0; i < n->u.list->num; i++) {
      if (i) puts_(b, ",");
      if (map) put_string(b, n->u.list->keys[i]), puts_(b, ":");
      put_node(b, &n->u.list->values[i]);
    }
    puts_(b, map ? "}" : "]");
    break;
  }
  default: puts_(b, "null");
  }
}

/* JSON as an mpv node (ours: freed by free_node, not mpv_free_node_contents). */
static const char *ws(const char *s) {
  while (*s == ' ' || *s == '\t' || *s == '\n' || *s == '\r') s++;
  return s;
}

static void utf8(struct buf *b, unsigned c) {
  char o[4];
  int n = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  if (n == 1) o[0] = c;
  else if (n == 2) o[0] = 0xC0 | (c >> 6), o[1] = 0x80 | (c & 0x3F);
  else if (n == 3) o[0] = 0xE0 | (c >> 12), o[1] = 0x80 | ((c >> 6) & 0x3F), o[2] = 0x80 | (c & 0x3F);
  else o[0] = 0xF0 | (c >> 18), o[1] = 0x80 | ((c >> 12) & 0x3F), o[2] = 0x80 | ((c >> 6) & 0x3F), o[3] = 0x80 | (c & 0x3F);
  put(b, o, n);
}

static const char *parse_string(const char *s, char **out) {
  struct buf b = {0};
  puts_(&b, "");
  for (s++; *s && *s != '"'; s++) {
    if (*s != '\\') {
      put(&b, s, 1);
      continue;
    }
    s++;
    switch (*s) {
    case 'n': put(&b, "\n", 1); break;
    case 't': put(&b, "\t", 1); break;
    case 'r': put(&b, "\r", 1); break;
    case 'b': put(&b, "\b", 1); break;
    case 'f': put(&b, "\f", 1); break;
    case 'u': {
      unsigned c = 0;
      if (sscanf(s + 1, "%4x", &c) != 1) return free(b.s), NULL;
      s += 4;
      if (c >= 0xD800 && c < 0xDC00 && s[1] == '\\' && s[2] == 'u') { /* a surrogate pair */
        unsigned lo = 0;
        if (sscanf(s + 3, "%4x", &lo) == 1 && lo >= 0xDC00 && lo < 0xE000) c = 0x10000 + ((c - 0xD800) << 10) + (lo - 0xDC00), s += 6;
      }
      utf8(&b, c);
      break;
    }
    case 0: return free(b.s), NULL;
    default: put(&b, s, 1); /* " \ / */
    }
  }
  if (*s != '"') return free(b.s), NULL;
  *out = b.s;
  return s + 1;
}

static void free_node(mpv_node *n);

static const char *parse_value(const char *s, mpv_node *out) {
  s = ws(s);
  memset(out, 0, sizeof *out);
  if (*s == '"') {
    out->format = MPV_FORMAT_STRING;
    return parse_string(s, &out->u.string);
  }
  if (*s == '{' || *s == '[') {
    const int map = *s == '{';
    const char close = map ? '}' : ']';
    mpv_node_list *list = calloc(1, sizeof *list);
    out->format = map ? MPV_FORMAT_NODE_MAP : MPV_FORMAT_NODE_ARRAY;
    out->u.list = list;
    s = ws(s + 1);
    if (*s == close) return s + 1;
    for (;;) {
      list->values = realloc(list->values, (list->num + 1) * sizeof *list->values);
      memset(&list->values[list->num], 0, sizeof *list->values); /* (counted before it's parsed, where its key is wrong: freed) */
      if (map) {
        list->keys = realloc(list->keys, (list->num + 1) * sizeof *list->keys);
        list->keys[list->num] = NULL;
        s = ws(s);
        if (*s != '"' || !(s = parse_string(s, &list->keys[list->num]))) return NULL;
        s = ws(s);
        if (*s++ != ':') return list->num++, NULL;
      }
      if (!(s = parse_value(s, &list->values[list->num++]))) return NULL;
      s = ws(s);
      if (*s == ',') s++;
      else if (*s == close) return s + 1;
      else return NULL;
    }
  }
  if (!strncmp(s, "true", 4)) return out->format = MPV_FORMAT_FLAG, out->u.flag = 1, s + 4;
  if (!strncmp(s, "false", 5)) return out->format = MPV_FORMAT_FLAG, out->u.flag = 0, s + 5;
  if (!strncmp(s, "null", 4)) return out->format = MPV_FORMAT_NONE, s + 4;
  char *end;
  const double d = strtod(s, &end);
  if (end == s) return NULL;
  if (strpbrk(s, ".eE") && strpbrk(s, ".eE") < end) out->format = MPV_FORMAT_DOUBLE, out->u.double_ = d;
  else out->format = MPV_FORMAT_INT64, out->u.int64 = (int64_t)d;
  return end;
}

static void free_node(mpv_node *n) {
  if (n->format == MPV_FORMAT_STRING) free(n->u.string);
  if ((n->format == MPV_FORMAT_NODE_ARRAY || n->format == MPV_FORMAT_NODE_MAP) && n->u.list) {
    for (int i = 0; i < n->u.list->num; i++) {
      free_node(&n->u.list->values[i]);
      if (n->u.list->keys) free(n->u.list->keys[i]);
    }
    free(n->u.list->values);
    free(n->u.list->keys);
    free(n->u.list);
  }
  n->format = MPV_FORMAT_NONE;
}

static const mpv_node *get(const mpv_node *map, const char *key) {
  if (map->format != MPV_FORMAT_NODE_MAP) return NULL;
  for (int i = 0; i < map->u.list->num; i++)
    if (!strcmp(map->u.list->keys[i], key)) return &map->u.list->values[i];
  return NULL;
}

/* ------------------------------------------------------------- to the page */

static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec + t.tv_nsec / 1e9;
}

static void send_json(struct player *p, struct buf *b) {
  p->host->send(p->host->ctx, b->s);
  free(b->s);
}

static void send_event(struct player *p, const char *event, const char *reason, const char *error) {
  struct buf b = {0};
  puts_(&b, "{\"event\":");
  put_string(&b, event);
  if (reason) puts_(&b, ",\"reason\":"), put_string(&b, reason);
  if (error) puts_(&b, ",\"error\":"), put_string(&b, error);
  puts_(&b, "}");
  send_json(p, &b);
}

/* A property changed: kept to send (with the others since), its latest value. */
static void changed(struct player *p, const mpv_event_property *prop) {
  struct buf b = {p->pending, p->len, p->cap};
  if (b.len) puts_(&b, ",");
  put_string(&b, prop->name);
  puts_(&b, ":");
  if (prop->format == MPV_FORMAT_NODE) put_node(&b, prop->data);
  else puts_(&b, "null");
  p->pending = b.s, p->len = b.len, p->cap = b.cap;
}

static void flush(struct player *p) {
  if (!p->len) return;
  struct buf b = {0};
  puts_(&b, "{\"properties\":{");
  puts_(&b, p->pending);
  puts_(&b, "}}");
  p->len = 0;
  p->sent_at = now();
  send_json(p, &b);
}

static const char *end_reason(int r) {
  switch (r) {
  case MPV_END_FILE_REASON_EOF: return "eof";
  case MPV_END_FILE_REASON_STOP: return "stop";
  case MPV_END_FILE_REASON_QUIT: return "quit";
  case MPV_END_FILE_REASON_ERROR: return "error";
  case MPV_END_FILE_REASON_REDIRECT: return "redirect";
  default: return "unknown";
  }
}

/* A command asked: remembered till mpv answers. */
static struct asked *ask(struct player *p, const mpv_node *command) {
  struct buf b = {0};
  put_node(&b, command);
  struct asked *a = calloc(1, sizeof *a);
  a->json = b.s;
  pthread_mutex_lock(&p->lock);
  a->next = p->asked, p->asked = a;
  pthread_mutex_unlock(&p->lock);
  return a;
}

/* Answered: its JSON (the caller's to free), or NULL (not one of this player's). */
static char *answered(struct player *p, const struct asked *a) {
  char *json = NULL;
  pthread_mutex_lock(&p->lock);
  for (struct asked **at = &p->asked; *at; at = &(*at)->next) {
    if (*at != a) continue;
    struct asked *found = *at;
    *at = found->next;
    json = found->json;
    free(found);
    break;
  }
  pthread_mutex_unlock(&p->lock);
  return json;
}

static void failed(struct player *p, int error, const char *command) {
  struct buf b = {0};
  puts_(&b, "{\"error\":");
  put_string(&b, mpv_error_string(error));
  puts_(&b, ",\"command\":");
  puts_(&b, command);
  puts_(&b, "}");
  send_json(p, &b);
}

/* mpv's events, on a thread of their own (till destroy()): told the page as they come, the
 * properties at most every SEND_EVERY (waited for here, no frame asked for to send them). */
static void *events(void *ctx) {
  struct player *p = ctx;
  while (!atomic_load(&p->quit)) {
    double wait = -1; /* (till there's one, or destroy()'s mpv_wakeup) */
    if (p->len) {
      wait = SEND_EVERY - (now() - p->sent_at);
      if (wait <= 0) {
        flush(p);
        continue;
      }
    }
    mpv_event *e = mpv_wait_event(p->mpv, wait);
    switch (e->event_id) {
    case MPV_EVENT_SHUTDOWN: return NULL;
    case MPV_EVENT_COMMAND_REPLY: {
      char *json = e->reply_userdata ? answered(p, (const struct asked *)(uintptr_t)e->reply_userdata) : NULL;
      if (json && e->error < 0) failed(p, e->error, json);
      free(json);
      break;
    }
    case MPV_EVENT_PROPERTY_CHANGE: changed(p, e->data); break;
    case MPV_EVENT_FILE_LOADED: flush(p), send_event(p, "file-loaded", NULL, NULL); break;
    case MPV_EVENT_PLAYBACK_RESTART: flush(p), send_event(p, "playback-restart", NULL, NULL); break;
    case MPV_EVENT_SEEK: send_event(p, "seek", NULL, NULL); break;
    case MPV_EVENT_END_FILE: {
      const mpv_event_end_file *end = e->data;
      flush(p);
      send_event(p, "end-file", end_reason(end->reason), end->error < 0 ? mpv_error_string(end->error) : NULL);
      break;
    }
    default: break;
    }
  }
  return NULL;
}

/* ------------------------------------------------------------- salir's calls */

static void *proc_address(void *ctx, const char *name) {
  const struct player *p = ctx;
  return p->host->get_proc_address(p->host->ctx, name);
}

/* mpv has a frame to draw (any of its threads). */
static void wake(void *ctx) {
  const struct player *p = ctx;
  p->host->request_frame(p->host->ctx);
}

/* What a page may ask of it: a player's, no more. mpv's commands and options reach further than a
 * page should (run and subprocess: programs; load-script, input-commands, include; files written:
 * stream-record, log-file, screenshot-to-file), and a page isn't the user: these few, as phil's
 * pages use them (videoplayer's, camview's). */
static int one_of(const char *s, const char *const *list) {
  for (; *list; list++)
    if (!strcmp(s, *list)) return 1;
  return 0;
}
static const char *const COMMANDS[] = {"loadfile", "stop", "seek", "frame-step", "frame-back-step", NULL};
static const char *const PROPERTIES[] = {"pause", "volume", "mute", "speed", "video-crop", "sid", "aid", "sub-visibility", "loop-file", NULL};
static const char *const NOT_OPTIONS[] = {
  "input", "lock", /* (salir's own) */
  "config", "config-dir", "include", "script", "scripts", "script-opts", "load-scripts", "input-conf", "input-commands", "input-ipc-server",
  "input-ipc-client", "ytdl", "ytdl-raw-options", "ytdl-format", "stream-record", "record-file", "log-file", "dump-stats", "watch-later-dir",
  "watch-later-directory", "screenshot-dir", "screenshot-directory", "screenshot-template", "o", "of", "ovc", "oac", "stream-dump", NULL,
};
/* A property's observer, by its name (to stop it by: unobserve). */
static uint64_t observer(const char *name) {
  uint64_t h = 1469598103934665603ULL;
  for (; *name; name++) h = (h ^ (unsigned char)*name) * 1099511628211ULL;
  return h | 1;
}

/* loadfile <what> [how [index [options]]]: its options a place to start at only (start=N). */
static int command_allowed(const mpv_node *n) {
  const mpv_node_list *l = n->u.list;
  if (l->num < 1 || l->values[0].format != MPV_FORMAT_STRING || !one_of(l->values[0].u.string, COMMANDS)) return 0;
  if (strcmp(l->values[0].u.string, "loadfile")) return 1;
  if (l->num > 5) return 0;
  if (l->num == 5) {
    const mpv_node *o = &l->values[4];
    if (o->format != MPV_FORMAT_STRING || (*o->u.string && (strncmp(o->u.string, "start=", 6) || strchr(o->u.string, ',')))) return 0;
  }
  return 1;
}

static void *create(const salir_host *host, const char *options) {
  struct player *p = calloc(1, sizeof *p);
  p->host = host;
  p->mpv = mpv_create();
  if (!p->mpv) return free(p), NULL;
  /* A player inside a page: no window, keys, config or terminal of its own. */
  const char *defaults[][2] = {
    {"vo", "libmpv"}, {"hwdec", "auto-safe"}, {"config", "no"}, {"terminal", "no"}, {"input-default-bindings", "no"},
    {"input-vo-keyboard", "no"}, {"osc", "no"}, {"idle", "yes"}, {"keep-open", "yes"}, {"ytdl", "no"},
    /* None of mpv's own scripts (stats, console, menus: no key reaches them; a Lua state each, a camera's every tile). */
    {"load-scripts", "no"}, {"load-stats-overlay", "no"}, {"load-osd-console", "no"}, {"load-auto-profiles", "no"}, {"load-select", "no"},
    {"load-commands", "no"}, {"load-positioning", "no"}, {"load-context-menu", "no"},
    /* A frame's told of when it's due, not before (render() doesn't wait for its time: below). */
    {"video-timing-offset", "0"},
  };
  for (size_t i = 0; i < sizeof defaults / sizeof *defaults; i++) mpv_set_option_string(p->mpv, defaults[i][0], defaults[i][1]);
  /* The element's attributes (options): mpv's options (but salir's own: input, lock). */
  mpv_node opts;
  if (parse_value(options, &opts) && opts.format == MPV_FORMAT_NODE_MAP) {
    for (int i = 0; i < opts.u.list->num; i++) {
      const char *key = opts.u.list->keys[i];
      if (one_of(key, NOT_OPTIONS)) continue;
      mpv_node *v = &opts.u.list->values[i];
      const int r = v->format == MPV_FORMAT_STRING ? mpv_set_option_string(p->mpv, key, v->u.string) : mpv_set_option(p->mpv, key, MPV_FORMAT_NODE, v);
      /* (Said, not told the page: an "error" there is the player's, and the page would do without it.) */
      if (r < 0) fprintf(stderr, "salir-mpv: option %s: %s\n", key, mpv_error_string(r));
    }
  }
  free_node(&opts);
  /* Its sound's output, whatever the page says (a test's: null). */
  const char *ao = getenv("SALIR_MPV_AO");
  if (ao && *ao) mpv_set_option_string(p->mpv, "ao", ao);
  if (mpv_initialize(p->mpv) < 0) return mpv_terminate_destroy(p->mpv), free(p), NULL;
  mpv_opengl_init_params gl = {.get_proc_address = proc_address, .get_proc_address_ctx = p};
  mpv_render_param params[] = {
    {MPV_RENDER_PARAM_API_TYPE, MPV_RENDER_API_TYPE_OPENGL},
    {MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &gl},
    {0},
  };
  if (mpv_render_context_create(&p->render, p->mpv, params) < 0) return mpv_terminate_destroy(p->mpv), free(p), NULL;
  pthread_mutex_init(&p->lock, NULL);
  if (pthread_create(&p->thread, NULL, events, p)) {
    mpv_render_context_free(p->render);
    mpv_terminate_destroy(p->mpv);
    pthread_mutex_destroy(&p->lock);
    return free(p), NULL;
  }
  mpv_render_context_set_update_callback(p->render, wake, p);
  return p;
}

static void render(void *embed, uint32_t fbo, int width, int height) {
  struct player *p = embed;
  mpv_render_context_update(p->render);
  mpv_opengl_fbo target = {.fbo = (int)fbo, .w = width, .h = height};
  int flip = 1; /* (salir shows the framebuffer as a window shows GL's) */
  /* Not waited in for the frame's time (libmpv's default: up to video-timing-offset, 50 ms): this is
   * salir's own thread, every window's and page's; each frame of a video held them all till it was due. */
  int block = 0;
  mpv_render_param params[] = {{MPV_RENDER_PARAM_OPENGL_FBO, &target}, {MPV_RENDER_PARAM_FLIP_Y, &flip}, {MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, &block}, {0}};
  mpv_render_context_render(p->render, params);
}

static void message(void *embed, const char *json) {
  struct player *p = embed;
  mpv_node m;
  if (!parse_value(json, &m) || m.format != MPV_FORMAT_NODE_MAP) {
    free_node(&m);
    return;
  }
  const mpv_node *n;
  /* (Asked, not waited for: this thread renders, and mpv's core can be waiting for a frame of it:
   * each waiting for the other till libmpv's timeout. What fails is told from events().) */
  if ((n = get(&m, "command")) && n->format == MPV_FORMAT_NODE_ARRAY) {
    struct asked *a = ask(p, n);
    const int r = command_allowed(n) ? mpv_command_node_async(p->mpv, (uint64_t)(uintptr_t)a, (mpv_node *)n) : MPV_ERROR_INVALID_PARAMETER;
    if (r < 0) {
      char *json = answered(p, a);
      if (json) failed(p, r, json);
      free(json);
    }
  }
  if ((n = get(&m, "set")) && n->format == MPV_FORMAT_NODE_MAP)
    for (int i = 0; i < n->u.list->num; i++)
      if (one_of(n->u.list->keys[i], PROPERTIES)) mpv_set_property_async(p->mpv, 0, n->u.list->keys[i], MPV_FORMAT_NODE, &n->u.list->values[i]);
  if ((n = get(&m, "observe")) && n->format == MPV_FORMAT_NODE_ARRAY)
    for (int i = 0; i < n->u.list->num; i++)
      if (n->u.list->values[i].format == MPV_FORMAT_STRING) mpv_observe_property(p->mpv, observer(n->u.list->values[i].u.string), n->u.list->values[i].u.string, MPV_FORMAT_NODE);
  if ((n = get(&m, "unobserve")) && n->format == MPV_FORMAT_NODE_ARRAY)
    for (int i = 0; i < n->u.list->num; i++)
      if (n->u.list->values[i].format == MPV_FORMAT_STRING) mpv_unobserve_property(p->mpv, observer(n->u.list->values[i].u.string));
  /* An attribute of the element changed since it was made: the property of that name. */
  if ((n = get(&m, "attribute")) && n->format == MPV_FORMAT_NODE_MAP) {
    const mpv_node *name = get(n, "name"), *value = get(n, "value");
    if (name && value && name->format == MPV_FORMAT_STRING && value->format == MPV_FORMAT_STRING && one_of(name->u.string, PROPERTIES))
      mpv_set_property_async(p->mpv, 0, name->u.string, MPV_FORMAT_STRING, (void *)&value->u.string);
  }
  free_node(&m);
}

/* (Events may be waiting, commands unanswered: the thread's stopped first, and nothing's sent after.) */
static void destroy(void *embed) {
  struct player *p = embed;
  atomic_store(&p->quit, 1);
  mpv_wakeup(p->mpv); /* (out of its wait; not in it yet: its next returns at once) */
  pthread_join(p->thread, NULL);
  mpv_render_context_free(p->render); /* (salir's GL context current) */
  mpv_terminate_destroy(p->mpv);
  while (p->asked) {
    struct asked *a = p->asked;
    p->asked = a->next;
    free(a->json);
    free(a);
  }
  pthread_mutex_destroy(&p->lock);
  free(p->pending);
  free(p);
}

static const salir_plugin PLUGIN = {SALIR_ABI, create, render, message, destroy};

const salir_plugin *salir_plugin_v1(void) { return &PLUGIN; }
