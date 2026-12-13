/*
 * dlprobe.h - Deadline timing probe for QNX 8.0
 *
 * A real-time task links dlprobe.c and calls dl_probe_record() once per cycle.
 * Records go into a POSIX shared-memory ring (/dev/shmem/deadline-ring) that
 * deadline-agent reads without ever blocking the real-time thread, and every
 * cycle is also stamped into the QNX kernel event trace as user events so the
 * host can line cycles up with scheduler activity.
 *
 * Copyright 2026 Diaguren Labs. Licensed under the Apache License 2.0.
 */
#ifndef DLPROBE_H
#define DLPROBE_H

#include <stdint.h>
#include <sys/types.h>

#define DL_RING_NAME    "/deadline-ring"
#define DL_RING_MAGIC   0x444C5231u /* "DLR1" */
#define DL_RING_VERSION 1u
#define DL_RING_CAP     65536u      /* power of two: ~65 s of history at 1 kHz */
#define DL_MAX_THREADS  16

/* User event codes written into the kernel trace (see traceprinter USREVENT). */
#define DL_EV_CYCLE_START 400 /* trace_logi(d0 = seq, d1 = wake latency us) */
#define DL_EV_CYCLE_END   401 /* trace_logi(d0 = seq, d1 = response us) */
#define DL_EV_MISS        402 /* trace_logf("miss seq=.. resp_us=.. deadline_us=..") */
#define DL_EV_THREAD      403 /* trace_logf("thread tid=.. prio=.. name=..") */
#define DL_EV_LOCK        404 /* trace_logi(d0 = tid, d1 = lock id) after acquiring */
#define DL_EV_UNLOCK      405 /* trace_logi(d0 = tid, d1 = lock id) before releasing */

#define DL_F_MISS 0x1u

typedef struct {
    uint64_t seq;        /* cycle number, starts at 0 */
    uint64_t release_ns; /* when the cycle should have started (CLOCK_MONOTONIC) */
    uint64_t wake_ns;    /* when the thread actually started running */
    uint64_t done_ns;    /* when the cycle's work finished */
    uint32_t flags;      /* DL_F_MISS */
    uint32_t cpu;        /* CPU the cycle ran on */
} dl_cycle_t;

typedef struct {
    int32_t  tid;
    int32_t  prio;
    char     name[24];
} dl_thread_t;

typedef struct {
    uint32_t    magic;
    uint32_t    version;
    uint32_t    period_us;
    uint32_t    deadline_us;
    uint32_t    pi_enabled;   /* 1 = PTHREAD_PRIO_INHERIT on the shared mutex */
    int32_t     pid;
    uint64_t    cycles_per_sec;
    uint64_t    start_ns;
    char        task[32];
    char        scenario[64];
    uint32_t    nthreads;
    uint32_t    target_tid;   /* tid of the thread that owns the deadline */
    dl_thread_t threads[DL_MAX_THREADS];
    volatile uint64_t head;   /* number of records ever written */
    volatile uint32_t done;   /* set to 1 when the workload exits */
    uint32_t    _pad;
    dl_cycle_t  rec[DL_RING_CAP];
} dl_ring_t;

/* Producer side (inside the real-time workload). */
dl_ring_t *dl_probe_open(const char *task, const char *scenario,
                         uint32_t period_us, uint32_t deadline_us, int pi_enabled);
void dl_probe_thread(dl_ring_t *r, const char *name, int prio, int is_target);
void dl_probe_record(dl_ring_t *r, uint64_t seq, uint64_t release_ns,
                     uint64_t wake_ns, uint64_t done_ns);
void dl_probe_close(dl_ring_t *r);

/* Consumer side (deadline-agent). Returns NULL until the ring exists. */
dl_ring_t *dl_ring_attach(void);

uint64_t dl_now_ns(void);

#endif
