/*
 * dlprobe.c - shared-memory cycle ring + kernel trace user events (QNX 8.0)
 * Copyright 2026 Diaguren Labs. Licensed under the Apache License 2.0.
 */
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/syspage.h>
#include <sys/trace.h>

#include "dlprobe.h"

uint64_t dl_now_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

dl_ring_t *dl_probe_open(const char *task, const char *scenario,
                         uint32_t period_us, uint32_t deadline_us, int pi_enabled)
{
    shm_unlink(DL_RING_NAME); /* a fresh ring per run */
    int fd = shm_open(DL_RING_NAME, O_RDWR | O_CREAT, 0644);
    if (fd < 0) {
        perror("dlprobe: shm_open");
        return NULL;
    }
    if (ftruncate(fd, sizeof(dl_ring_t)) != 0) {
        perror("dlprobe: ftruncate");
        close(fd);
        return NULL;
    }
    dl_ring_t *r = mmap(NULL, sizeof(dl_ring_t), PROT_READ | PROT_WRITE,
                        MAP_SHARED, fd, 0);
    close(fd);
    if (r == MAP_FAILED) {
        perror("dlprobe: mmap");
        return NULL;
    }
    memset(r, 0, offsetof(dl_ring_t, rec));
    r->version = DL_RING_VERSION;
    r->period_us = period_us;
    r->deadline_us = deadline_us;
    r->pi_enabled = pi_enabled ? 1u : 0u;
    r->pid = getpid();
    r->cycles_per_sec = SYSPAGE_ENTRY(qtime)->cycles_per_sec;
    r->start_ns = dl_now_ns();
    strncpy(r->task, task, sizeof(r->task) - 1);
    strncpy(r->scenario, scenario, sizeof(r->scenario) - 1);
    /* Lock the ring into RAM so the RT thread never page-faults on it. */
    mlock(r, sizeof(dl_ring_t));
    __atomic_store_n(&r->magic, DL_RING_MAGIC, __ATOMIC_RELEASE);
    return r;
}

void dl_probe_thread(dl_ring_t *r, const char *name, int prio, int is_target)
{
    int tid = (int)pthread_self(); /* on QNX, pthread_t is the kernel thread id */
    pthread_setname_np(pthread_self(), name);
    trace_logf(DL_EV_THREAD, "thread tid=%d prio=%d name=%s target=%d",
               tid, prio, name, is_target);
    if (!r) return;
    uint32_t i = __atomic_fetch_add(&r->nthreads, 1u, __ATOMIC_ACQ_REL);
    if (i < DL_MAX_THREADS) {
        r->threads[i].tid = tid;
        r->threads[i].prio = prio;
        strncpy(r->threads[i].name, name, sizeof(r->threads[i].name) - 1);
    }
    if (is_target) r->target_tid = (uint32_t)tid;
}

void dl_probe_record(dl_ring_t *r, uint64_t seq, uint64_t release_ns,
                     uint64_t wake_ns, uint64_t done_ns)
{
    if (!r) return;
    uint64_t resp_ns = done_ns > release_ns ? done_ns - release_ns : 0;
    uint64_t lat_ns = wake_ns > release_ns ? wake_ns - release_ns : 0;
    int miss = resp_ns > (uint64_t)r->deadline_us * 1000ull;

    trace_logi(DL_EV_CYCLE_END, (unsigned)seq, (unsigned)(resp_ns / 1000));
    if (miss) {
        trace_logf(DL_EV_MISS, "miss seq=%llu resp_us=%llu lat_us=%llu deadline_us=%u",
                   (unsigned long long)seq, (unsigned long long)(resp_ns / 1000),
                   (unsigned long long)(lat_ns / 1000), r->deadline_us);
    }
    uint64_t h = r->head;
    dl_cycle_t *c = &r->rec[h & (DL_RING_CAP - 1)];
    c->seq = seq;
    c->release_ns = release_ns;
    c->wake_ns = wake_ns;
    c->done_ns = done_ns;
    c->flags = miss ? DL_F_MISS : 0u;
    c->cpu = 0;
    __atomic_store_n(&r->head, h + 1, __ATOMIC_RELEASE);
}

void dl_probe_close(dl_ring_t *r)
{
    if (!r) return;
    __atomic_store_n(&r->done, 1u, __ATOMIC_RELEASE);
    munmap(r, sizeof(dl_ring_t));
}

dl_ring_t *dl_ring_attach(void)
{
    int fd = shm_open(DL_RING_NAME, O_RDONLY, 0);
    if (fd < 0) return NULL;
    dl_ring_t *r = mmap(NULL, sizeof(dl_ring_t), PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (r == MAP_FAILED) return NULL;
    if (__atomic_load_n(&r->magic, __ATOMIC_ACQUIRE) != DL_RING_MAGIC) {
        munmap((void *)r, sizeof(dl_ring_t));
        return NULL;
    }
    return r;
}
