/*
 * deadline-agent - on-target timing monitor + triggered kernel trace capture (QNX 8.0)
 *
 *   deadline-agent [options] [-- workload args...]
 *
 * 1. Starts tracelogger in ring mode (-r): the kernel keeps the most recent
 *    thread-state, interrupt, process, comm and user events in memory.
 * 2. Starts the workload (e.g. armctl) and attaches to its dlprobe ring in
 *    shared memory. Measures per-cycle wake latency (jitter) and response time.
 * 3. On the Nth deadline miss it waits a short post-trigger window, then sends
 *    SIGINT to tracelogger, which writes the ring - the events *around* the miss.
 * 4. Converts the .kev with traceprinter, writes cycles.csv + meta.json and
 *    streams everything to the Deadline host over TCP (or leaves it in -o dir).
 *
 * Copyright 2026 Diaguren Labs. Licensed under the Apache License 2.0.
 */
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/utsname.h>
#include <sys/wait.h>

#include "dlprobe.h"

extern char **environ;

#define HIST_BUCKET_US 5
#define HIST_N 65536 /* up to ~327 ms */

static struct {
    const char *host;      /* host:port */
    const char *outdir;
    const char *label;
    const char *tracelogger;
    const char *traceprinter;
    unsigned post_ms, kbufs, trigger, timeout_s;
    int no_trace, keep_kev;
} opt = { NULL, "/tmp/deadline", "", "tracelogger", "traceprinter", 150, 64, 1, 120, 0, 0 };

static uint32_t hist_resp[HIST_N], hist_lat[HIST_N];
static uint64_t max_resp_ns;

static void hist_add(uint32_t *h, uint64_t ns)
{
    uint64_t b = ns / 1000 / HIST_BUCKET_US;
    h[b < HIST_N ? b : HIST_N - 1]++;
}

static double hist_pct(const uint32_t *h, uint64_t n, double p)
{
    if (n == 0) return 0;
    uint64_t want = (uint64_t)((double)n * p), acc = 0;
    for (int i = 0; i < HIST_N; i++) {
        acc += h[i];
        if (acc > want) return (double)(i * HIST_BUCKET_US);
    }
    return (double)(HIST_N * HIST_BUCKET_US);
}

static pid_t start_proc(const char *file, char *const argv[])
{
    pid_t pid;
    int rc = posix_spawnp(&pid, file, NULL, NULL, argv, environ);
    if (rc != 0) {
        fprintf(stderr, "agent: cannot start %s: %s\n", file, strerror(rc));
        return -1;
    }
    return pid;
}

static int run_wait(const char *file, char *const argv[])
{
    pid_t p = start_proc(file, argv);
    if (p < 0) return -1;
    int st = 0;
    waitpid(p, &st, 0);
    return WIFEXITED(st) ? WEXITSTATUS(st) : -1;
}

static void stop_tracelogger(pid_t *tl)
{
    if (*tl <= 0) return;
    /* In ring mode tracelogger writes its in-memory ring on SIGINT. */
    kill(*tl, SIGINT);
    int st;
    waitpid(*tl, &st, 0);
    *tl = -1;
}

static int send_file(int fd, const char *type, const char *path)
{
    FILE *f = fopen(path, "rb");
    if (!f) return 0;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char hdr[256];
    const char *base = strrchr(path, '/');
    int hl = snprintf(hdr, sizeof(hdr), "DLv1 %s %s %ld\n", type, base ? base + 1 : path, n);
    if (write(fd, hdr, (size_t)hl) != hl) { fclose(f); return -1; }
    char buf[16384];
    size_t r;
    while ((r = fread(buf, 1, sizeof(buf), f)) > 0) {
        size_t off = 0;
        while (off < r) {
            ssize_t w = write(fd, buf + off, r - off);
            if (w <= 0) { fclose(f); return -1; }
            off += (size_t)w;
        }
    }
    fclose(f);
    return 0;
}

static int connect_host(const char *hostport)
{
    char host[128];
    const char *colon = strrchr(hostport, ':');
    const char *port = colon ? colon + 1 : "7878";
    size_t hl = colon ? (size_t)(colon - hostport) : strlen(hostport);
    if (hl >= sizeof(host)) hl = sizeof(host) - 1;
    memcpy(host, hostport, hl);
    host[hl] = 0;
    struct addrinfo hints = { 0 }, *res = NULL;
    hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(host, port, &hints, &res) != 0 || !res) return -1;
    int fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd >= 0 && connect(fd, res->ai_addr, res->ai_addrlen) != 0) { close(fd); fd = -1; }
    freeaddrinfo(res);
    return fd;
}

static void mkdir_p(const char *path)
{
    char tmp[512];
    snprintf(tmp, sizeof(tmp), "%s", path);
    for (char *p = tmp + 1; *p; p++)
        if (*p == '/') { *p = 0; mkdir(tmp, 0755); *p = '/'; }
    mkdir(tmp, 0755);
}

static void usage(void)
{
    fprintf(stderr,
        "usage: deadline-agent [-H host:port] [-o dir] [-l label] [-t misses] [-W post_ms]\n"
        "                      [-k kernel_bufs] [-T timeout_s] [-N] [-K] -- workload [args]\n"
        "  -H  stream results to the Deadline host (e.g. 10.0.2.2:7878)\n"
        "  -o  output directory on target            (default /tmp/deadline)\n"
        "  -t  deadline misses that trigger capture  (default 1)\n"
        "  -W  ms of trace kept after the trigger    (default 150)\n"
        "  -k  tracelogger kernel buffers per CPU    (default 64)\n"
        "  -N  no kernel trace (timing only)\n"
        "  -K  also send the raw .kev file\n");
    exit(2);
}

int main(int argc, char **argv)
{
    int c;
    while ((c = getopt(argc, argv, "H:o:l:t:W:k:T:NK")) != -1) {
        switch (c) {
        case 'H': opt.host = optarg; break;
        case 'o': opt.outdir = optarg; break;
        case 'l': opt.label = optarg; break;
        case 't': opt.trigger = (unsigned)atoi(optarg); break;
        case 'W': opt.post_ms = (unsigned)atoi(optarg); break;
        case 'k': opt.kbufs = (unsigned)atoi(optarg); break;
        case 'T': opt.timeout_s = (unsigned)atoi(optarg); break;
        case 'N': opt.no_trace = 1; break;
        case 'K': opt.keep_kev = 1; break;
        default: usage();
        }
    }
    if (optind >= argc) usage();
    char **workload = &argv[optind];
    signal(SIGPIPE, SIG_IGN);

    mkdir_p(opt.outdir);
    char kev[512], txt[512], csv[512], meta[512];
    snprintf(kev, sizeof(kev), "%s/trace.kev", opt.outdir);
    snprintf(txt, sizeof(txt), "%s/trace.txt", opt.outdir);
    snprintf(csv, sizeof(csv), "%s/cycles.csv", opt.outdir);
    snprintf(meta, sizeof(meta), "%s/meta.json", opt.outdir);
    unlink(kev); unlink(txt);

    /* 1. Kernel event trace in ring mode, wide events, kernel-call class filtered out. */
    pid_t tl = -1;
    if (!opt.no_trace) {
        char kb[16];
        snprintf(kb, sizeof(kb), "%u", opt.kbufs);
        char *tl_argv[] = { (char *)opt.tracelogger, "-w", "-r", "-c", "-F1",
                            "-k", kb, "-f", kev, NULL };
        tl = start_proc(opt.tracelogger, tl_argv);
        if (tl > 0) usleep(300000); /* let tracelogger arm the kernel buffers */
    }

    /* 2. Workload. Remove any ring left by a previous run so we never read stale cycles. */
    shm_unlink(DL_RING_NAME);
    pid_t wl = start_proc(workload[0], workload);
    if (wl < 0) { stop_tracelogger(&tl); return 1; }

    dl_ring_t *r = NULL;
    for (int i = 0; i < 1000 && !r; i++) {
        r = dl_ring_attach();
        if (r && r->pid != wl) { munmap((void *)r, sizeof(dl_ring_t)); r = NULL; } /* not our workload's ring */
        if (!r) usleep(10000);
    }
    if (!r) {
        fprintf(stderr, "agent: workload never created the probe ring %s\n", DL_RING_NAME);
        stop_tracelogger(&tl);
        kill(wl, SIGTERM);
        return 1;
    }

    /* 3. Monitor. */
    uint64_t seen = 0, misses = 0, trigger_seq = 0, trigger_ns = 0;
    int captured = (tl <= 0), wl_alive = 1;
    uint64_t t_start = dl_now_ns(), last_print = t_start;
    while (wl_alive) {
        uint64_t head = __atomic_load_n(&r->head, __ATOMIC_ACQUIRE);
        if (head - seen > DL_RING_CAP) seen = head - DL_RING_CAP;
        for (; seen < head; seen++) {
            const dl_cycle_t *cy = &r->rec[seen & (DL_RING_CAP - 1)];
            uint64_t resp = cy->done_ns > cy->release_ns ? cy->done_ns - cy->release_ns : 0;
            hist_add(hist_resp, resp);
            if (resp > max_resp_ns) max_resp_ns = resp;
            hist_add(hist_lat, cy->wake_ns > cy->release_ns ? cy->wake_ns - cy->release_ns : 0);
            if (cy->flags & DL_F_MISS) {
                misses++;
                if (!captured && trigger_ns == 0 && misses >= opt.trigger) {
                    trigger_seq = cy->seq;
                    trigger_ns = dl_now_ns();
                    printf("agent: deadline miss #%llu at cycle %llu (%.1f us) - capturing trace\n",
                           (unsigned long long)misses, (unsigned long long)cy->seq,
                           (double)(cy->done_ns - cy->release_ns) / 1000.0);
                }
            }
        }
        uint64_t now = dl_now_ns();
        if (!captured && trigger_ns && now - trigger_ns >= (uint64_t)opt.post_ms * 1000000ull) {
            stop_tracelogger(&tl);
            captured = 1;
            printf("agent: trace written to %s\n", kev);
        }
        if (now - last_print >= 1000000000ull) {
            last_print = now;
            printf("agent: %5.1fs  cycles %llu  misses %llu (%.2f%%)  p99 resp %.0f us  p99 jitter %.0f us\n",
                   (double)(now - t_start) / 1e9, (unsigned long long)head,
                   (unsigned long long)misses, head ? 100.0 * (double)misses / (double)head : 0.0,
                   hist_pct(hist_resp, head, 0.99), hist_pct(hist_lat, head, 0.99));
            fflush(stdout);
        }
        int st;
        if (waitpid(wl, &st, WNOHANG) == wl) wl_alive = 0;
        if (now - t_start > (uint64_t)opt.timeout_s * 1000000000ull) { kill(wl, SIGTERM); }
        usleep(5000);
    }
    if (!captured) { stop_tracelogger(&tl); printf("agent: no trigger; wrote the last trace window\n"); }

    /* 4. Files. */
    uint64_t n = r->head, first = n > DL_RING_CAP ? n - DL_RING_CAP : 0;
    FILE *f = fopen(csv, "w");
    if (f) {
        fprintf(f, "seq,release_ns,wake_ns,done_ns,miss\n");
        for (uint64_t i = first; i < n; i++) {
            const dl_cycle_t *cy = &r->rec[i & (DL_RING_CAP - 1)];
            fprintf(f, "%llu,%llu,%llu,%llu,%u\n", (unsigned long long)cy->seq,
                    (unsigned long long)cy->release_ns, (unsigned long long)cy->wake_ns,
                    (unsigned long long)cy->done_ns, cy->flags & DL_F_MISS);
        }
        fclose(f);
    }
    struct utsname u;
    uname(&u);
    f = fopen(meta, "w");
    if (f) {
        fprintf(f, "{\n  \"format\": \"deadline-run/1\",\n  \"label\": \"%s\",\n", opt.label);
        fprintf(f, "  \"task\": \"%s\",\n  \"scenario\": \"%s\",\n  \"pid\": %d,\n",
                r->task, r->scenario, r->pid);
        fprintf(f, "  \"period_us\": %u,\n  \"deadline_us\": %u,\n  \"pi_enabled\": %s,\n",
                r->period_us, r->deadline_us, r->pi_enabled ? "true" : "false");
        fprintf(f, "  \"cycles_per_sec\": %llu,\n  \"target_tid\": %u,\n",
                (unsigned long long)r->cycles_per_sec, r->target_tid);
        fprintf(f, "  \"trigger_seq\": %llu,\n  \"trigger_misses\": %u,\n  \"post_ms\": %u,\n",
                (unsigned long long)trigger_seq, opt.trigger, opt.post_ms);
        fprintf(f, "  \"cycles\": %llu,\n  \"misses\": %llu,\n", (unsigned long long)n,
                (unsigned long long)misses);
        fprintf(f, "  \"os\": {\"sysname\": \"%s\", \"release\": \"%s\", \"version\": \"%s\", \"machine\": \"%s\", \"node\": \"%s\"},\n",
                u.sysname, u.release, u.version, u.machine, u.nodename);
        fprintf(f, "  \"command\": \"");
        for (char **a = workload; *a; a++) fprintf(f, "%s%s", a == workload ? "" : " ", *a);
        fprintf(f, "\",\n  \"threads\": [");
        uint32_t nt = r->nthreads < DL_MAX_THREADS ? r->nthreads : DL_MAX_THREADS;
        for (uint32_t i = 0; i < nt; i++)
            fprintf(f, "%s\n    {\"tid\": %d, \"prio\": %d, \"name\": \"%s\", \"target\": %s}",
                    i ? "," : "", r->threads[i].tid, r->threads[i].prio, r->threads[i].name,
                    (uint32_t)r->threads[i].tid == r->target_tid ? "true" : "false");
        fprintf(f, "\n  ]\n}\n");
        fclose(f);
    }
    if (!opt.no_trace && access(kev, F_OK) == 0) {
        char *tp_argv[] = { (char *)opt.traceprinter, "-f", kev, "-o", txt, NULL };
        if (run_wait(opt.traceprinter, tp_argv) != 0)
            fprintf(stderr, "agent: traceprinter failed; raw trace is in %s\n", kev);
    }
    printf("agent: done. %llu cycles, %llu misses (%.2f%%), p99 response %.0f us, worst %.1f us\n",
           (unsigned long long)n, (unsigned long long)misses,
           n ? 100.0 * (double)misses / (double)n : 0.0,
           hist_pct(hist_resp, n, 0.99), (double)max_resp_ns / 1000.0);
    printf("agent: files in %s\n", opt.outdir);

    /* 5. Stream to host. */
    if (opt.host) {
        int fd = connect_host(opt.host);
        if (fd < 0) {
            fprintf(stderr, "agent: cannot reach host %s; copy %s manually\n", opt.host, opt.outdir);
            return 0;
        }
        send_file(fd, "meta", meta);
        send_file(fd, "cycles", csv);
        send_file(fd, "trace", txt);
        if (opt.keep_kev) send_file(fd, "kev", kev);
        const char *end = "DLv1 end - 0\n";
        if (write(fd, end, strlen(end)) < 0) perror("agent: write");
        char ack[256] = { 0 };
        ssize_t got = read(fd, ack, sizeof(ack) - 1);
        if (got > 0) printf("agent: host says: %s", ack);
        close(fd);
    }
    return 0;
}
