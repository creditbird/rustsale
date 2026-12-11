// RLFX baseline for RS v4 #157: leads.page through the in-process ABI (`rustsale_crm_exec` of
// librustsale_db.so), as native/abi_bridge's DbPool calls it: one private copy of the library
// per thread (the library keeps global state), N threads each with one call in flight.
// Build: cc -O2 -pthread rlfx_bench.c -ldl -o rlfx_bench
// Run:   rlfx_bench <librustsale_db.so> <workdir> [samples=2000] [concs=1,4,8,16]
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef struct { const uint8_t *ptr; size_t len; } rul_slice_t;
typedef struct { uint8_t *ptr; size_t len; } rul_slice_mut_t;
typedef struct { int32_t status; uint32_t reserved; uint64_t bits; } rul_abi_result_t;
typedef rul_abi_result_t (*exec_fn)(const rul_slice_t *, rul_slice_mut_t *);

#define OUT_CAP 1000000
#define MAX_LANES 16

typedef struct {
  exec_fn db, crm;
  uint8_t *out;
  long h;
  double *lat;
  int n;
} lane_t;

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static long call(exec_fn f, uint8_t *out, const char *req) {
  rul_slice_t in = {(const uint8_t *)req, strlen(req)};
  rul_slice_mut_t o = {out, OUT_CAP};
  rul_abi_result_t r = f(&in, &o);
  long n = (long)(int64_t)r.bits;
  if (r.status != 0 || n < 0 || strncmp((char *)out, "{\"ok\"", 5) != 0) {
    fprintf(stderr, "call failed: status=%d n=%ld req=%.80s out=%.120s\n", r.status, n, req,
            n > 0 ? (char *)out : "");
    exit(1);
  }
  return n;
}

static void load(const char *lib, const char *dir, int k, lane_t *l) {
  char path[4096], cmd[8400];
  snprintf(path, sizeof path, "%s/lane%02d.so", dir, k);
  snprintf(cmd, sizeof cmd, "cp '%s' '%s'", lib, path);
  if (system(cmd) != 0) exit(1);
  void *so = dlopen(path, RTLD_NOW | RTLD_LOCAL);
  if (!so) { fprintf(stderr, "%s\n", dlerror()); exit(1); }
  l->db = (exec_fn)dlsym(so, "rustsale_db_exec");
  l->crm = (exec_fn)dlsym(so, "rustsale_crm_exec");
  l->out = malloc(OUT_CAP);
  if (!l->db || !l->crm || !l->out) exit(1);
}

static long open_db(lane_t *l, const char *mode) {
  char req[256];
  snprintf(req, sizeof req, "{\"op\":\"db.open\",\"path\":\"bench.db\",\"mode\":\"%s\"}", mode);
  call(l->db, l->out, req);
  char *p = strstr((char *)l->out, "\"h\":");
  return p ? atol(p + 4) : -1;
}

static void page(lane_t *l) {
  char req[256];
  snprintf(req, sizeof req,
           "{\"op\":\"leads.page\",\"h\":%ld,\"query\":{\"sort\":\"name\"},\"limit\":50}", l->h);
  call(l->crm, l->out, req);
}

static void *run(void *arg) {
  lane_t *l = arg;
  for (int i = 0; i < l->n; i++) {
    double s = now_ms();
    page(l);
    l->lat[i] = now_ms() - s;
  }
  return NULL;
}

static int cmp(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return x < y ? -1 : x > y;
}

static double pct(double *xs, int n, int p) {
  int i = (p * n + 99) / 100 - 1;
  return xs[i < 0 ? 0 : i >= n ? n - 1 : i];
}

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: %s <lib.so> <workdir> [samples] [concs]\n", argv[0]); return 2; }
  const char *lib = argv[1], *dir = argv[2];
  int samples = argc > 3 ? atoi(argv[3]) : 2000;
  const char *concs = argc > 4 ? argv[4] : "1,4,8,16";
  if (chdir(dir) != 0) { perror("chdir"); return 1; }
  unlink("bench.db"); unlink("bench.db-wal"); unlink("bench.db-shm");
  static lane_t lanes[MAX_LANES];
  for (int k = 0; k < MAX_LANES; k++) load(lib, ".", k, &lanes[k]);
  lanes[0].h = open_db(&lanes[0], "rw");
  for (int i = 0; i < 400; i++) {
    char req[512];
    snprintf(req, sizeof req,
             "{\"op\":\"leads.create\",\"h\":%ld,\"name\":\"Kh\xc3\xa1\x63h h\xc3\xa0ng %04d\","
             "\"company\":\"C\xc3\xb4ng ty %d\",\"status\":\"New\",\"value\":10.5,\"owner\":\"Lan\","
             "\"email\":\"a@b.vn\",\"phone\":\"0900000001\"}",
             lanes[0].h, i, i % 17);
    call(lanes[0].crm, lanes[0].out, req);
  }
  for (int k = 1; k < MAX_LANES; k++) lanes[k].h = open_db(&lanes[k], "ro");
  for (int k = 0; k < MAX_LANES; k++)
    for (int i = 0; i < 200 / MAX_LANES + 1; i++) page(&lanes[k]);
  double *lat = malloc(sizeof(double) * samples);
  char buf[64];
  snprintf(buf, sizeof buf, "%s", concs);
  for (char *t = strtok(buf, ","); t; t = strtok(NULL, ",")) {
    int conc = atoi(t);
    if (conc < 1 || conc > MAX_LANES) continue;
    pthread_t th[MAX_LANES];
    int per = samples / conc;
    double t0 = now_ms();
    for (int k = 0; k < conc; k++) {
      lanes[k].lat = lat + k * per;
      lanes[k].n = per;
      pthread_create(&th[k], NULL, run, &lanes[k]);
    }
    for (int k = 0; k < conc; k++) pthread_join(th[k], NULL);
    double wall = now_ms() - t0;
    int n = per * conc;
    qsort(lat, n, sizeof(double), cmp);
    printf("{\"mode\":\"rlfx\",\"conc\":%d,\"n\":%d,\"p50_ms\":%.3f,\"p99_ms\":%.3f,\"rps\":%.0f}\n",
           conc, n, pct(lat, n, 50), pct(lat, n, 99), n / wall * 1e3);
    fflush(stdout);
  }
  FILE *f = fopen("/proc/self/status", "r");
  char line[256];
  while (f && fgets(line, sizeof line, f))
    if (!strncmp(line, "VmRSS", 5) || !strncmp(line, "VmHWM", 5)) fprintf(stdout, "# %s", line);
  return 0;
}
