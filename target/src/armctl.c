/*
 * armctl - 1 kHz robot-arm joint controller for QNX 8.0 (Deadline demo workload)
 *
 * Three threads pinned to one CPU share one mutex:
 *   ctl    prio 50  SCHED_FIFO  woken by a timer pulse every period; locks the
 *                               joint-state mutex, runs 6 PID loops, unlocks.
 *   hog    prio 30  SCHED_FIFO  "vision preprocessing": bursts of CPU work.
 *   logger prio 10  SCHED_FIFO  copies joint state to a telemetry buffer while
 *                               holding the same mutex.
 *
 * With -n (PTHREAD_PRIO_NONE, the POSIX/Linux default) the classic priority
 * inversion happens: logger holds the mutex, hog preempts logger, ctl blocks
 * on the mutex and waits for the whole hog burst -> missed deadlines.
 * With -i (PTHREAD_PRIO_INHERIT, the QNX default) logger is boosted to 50 the
 * moment ctl blocks, finishes its critical section and ctl meets its deadline.
 *
 * Copyright 2026 Diaguren Labs. Licensed under the Apache License 2.0.
 */
#include <errno.h>
#include <math.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/neutrino.h>
#include <sys/siginfo.h>
#include <sys/syspage.h>
#include <sys/trace.h>

#include "dlprobe.h"

#define PULSE_CODE_TICK (_PULSE_CODE_MINAVAIL + 1)
#define PRIO_CTL    50
#define PRIO_HOG    30
#define PRIO_LOGGER 10
#define NJOINTS     6
#define LOCK_ID_JOINTS 1

static struct {
    unsigned period_us, deadline_us, seconds, cpu;
    unsigned work_us, cs_us, logger_ms, hog_us, hog_ms;
    int inherit, quiet, hog_prio, tick_us;
    const char *scenario;
} cfg = { 1000, 0, 10, 0, 120, 400, 1, 4000, 4, 0, 0, PRIO_HOG, 0, NULL };

/*
 * Bug zoo: one deliberately broken configuration per root cause Deadline detects.
 * Put -x first; later flags override the preset.
 */
static int apply_scenario(const char *name)
{
    if (!strcmp(name, "inversion")) {        /* PRIO_NONE mutex + medium-priority burst */
        cfg.inherit = 0;
    } else if (!strcmp(name, "longcs")) {    /* inheritance on, but logger holds the lock 1.5 ms */
        cfg.inherit = 1; cfg.cs_us = 1500; cfg.logger_ms = 6;
    } else if (!strcmp(name, "starve")) {    /* a higher-priority thread keeps the CPU */
        cfg.inherit = 1; cfg.hog_prio = 60; cfg.hog_us = 3000; cfg.hog_ms = 30;
    } else if (!strcmp(name, "overrun")) {   /* the control step itself is too long */
        cfg.inherit = 1; cfg.work_us = 1300; cfg.cs_us = 50;
    } else if (!strcmp(name, "healthy")) {   /* the fix: QNX default PTHREAD_PRIO_INHERIT */
        cfg.inherit = 1;
    } else {
        return -1;
    }
    cfg.scenario = name;
    return 0;
}

static pthread_mutex_t joints_mtx;
static volatile int running = 1;
static dl_ring_t *ring;
static uint64_t cps;

/* Shared joint state protected by joints_mtx. */
static struct {
    double pos[NJOINTS], vel[NJOINTS], cmd[NJOINTS], integ[NJOINTS], prev_err[NJOINTS];
    uint64_t stamp;
} joints;
static double telemetry[NJOINTS * 64];

static void pin_to_cpu(unsigned cpu)
{
    /* QNX-specific: restrict this thread to one CPU with a runmask. */
    if (ThreadCtl(_NTO_TCTL_RUNMASK, (void *)(uintptr_t)(1u << cpu)) == -1)
        perror("ThreadCtl(_NTO_TCTL_RUNMASK)");
}

/* Busy work for us microseconds of wall time, measured with ClockCycles(). */
static double spin_us(unsigned us, double seed)
{
    uint64_t end = ClockCycles() + (cps * us) / 1000000ull;
    double acc = seed;
    while (ClockCycles() < end)
        for (int i = 0; i < 64; i++) acc = acc * 0.999999 + sin(acc + i) * 1e-3;
    return acc;
}

static void lock_joints(void)
{
    pthread_mutex_lock(&joints_mtx);
    trace_logi(DL_EV_LOCK, (unsigned)pthread_self(), LOCK_ID_JOINTS);
}

static void unlock_joints(void)
{
    trace_logi(DL_EV_UNLOCK, (unsigned)pthread_self(), LOCK_ID_JOINTS);
    pthread_mutex_unlock(&joints_mtx);
}

static void *ctl_main(void *arg)
{
    (void)arg;
    pin_to_cpu(cfg.cpu);
    dl_probe_thread(ring, "ctl", PRIO_CTL, 1);

    /* QNX-specific: a private channel + timer that delivers a pulse each period. */
    int chid = ChannelCreate(0);
    int coid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (chid == -1 || coid == -1) { perror("ChannelCreate/ConnectAttach"); exit(1); }

    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, PRIO_CTL, PULSE_CODE_TICK, 0);
    timer_t tid;
    if (timer_create(CLOCK_MONOTONIC, &ev, &tid) == -1) { perror("timer_create"); exit(1); }

    /* Each cycle arms a one-shot ABSOLUTE timer for the next release time, so the
     * release time we measure against is exactly what the kernel was asked for
     * (no drift if the kernel delivers a pulse late). */
    const double kp = 8.0, ki = 0.4, kd = 0.05, dt = cfg.period_us * 1e-6;
    uint64_t seq = 0, period_ns = (uint64_t)cfg.period_us * 1000ull;
    uint64_t release = dl_now_ns() + period_ns;
    struct _pulse pulse;
    struct itimerspec its;
    memset(&its, 0, sizeof(its));

    while (running) {
        its.it_value.tv_sec = (time_t)(release / 1000000000ull);
        its.it_value.tv_nsec = (long)(release % 1000000000ull);
        timer_settime(tid, TIMER_ABSTIME, &its, NULL);
        if (MsgReceivePulse(chid, &pulse, sizeof(pulse), NULL) == -1) continue;
        if (pulse.code != PULSE_CODE_TICK) continue;
        uint64_t wake = dl_now_ns();
        trace_logi(DL_EV_CYCLE_START, (unsigned)seq,
                   (unsigned)((wake > release ? wake - release : 0) / 1000));

        lock_joints();
        for (int j = 0; j < NJOINTS; j++) {
            double target = 0.6 * sin((double)seq * dt * (0.5 + j * 0.1));
            double err = target - joints.pos[j];
            joints.integ[j] += err * dt;
            double d = (err - joints.prev_err[j]) / dt;
            joints.prev_err[j] = err;
            joints.cmd[j] = kp * err + ki * joints.integ[j] + kd * d;
            joints.vel[j] += joints.cmd[j] * dt;
            joints.pos[j] += joints.vel[j] * dt;
        }
        joints.stamp = seq;
        joints.pos[0] += spin_us(cfg.work_us, joints.pos[0]) * 1e-12;
        unlock_joints();

        dl_probe_record(ring, seq, release, wake, dl_now_ns());
        seq++;
        /* Next release: one period later; if we overran, skip to the next future slot. */
        release += period_ns;
        uint64_t now = dl_now_ns();
        /* Releases that passed while we were late are missed cycles: record them as
         * misses (the control step for that period never ran) and move on. */
        while (release + period_ns < now) {
            dl_probe_record(ring, seq, release, now, now);
            release += period_ns;
            seq++;
        }
    }
    timer_delete(tid);
    return NULL;
}

static void *logger_main(void *arg)
{
    (void)arg;
    pin_to_cpu(cfg.cpu);
    dl_probe_thread(ring, "logger", PRIO_LOGGER, 0);
    struct timespec nap = { 0, (long)cfg.logger_ms * 1000000L };
    unsigned slot = 0;
    while (running) {
        lock_joints();
        /* Copy + checksum the joint state into the telemetry buffer. */
        for (int j = 0; j < NJOINTS; j++) telemetry[(slot % 64) * NJOINTS + j] = joints.pos[j];
        telemetry[0] += spin_us(cfg.cs_us, telemetry[0]) * 1e-12;
        unlock_joints();
        slot++;
        nanosleep(&nap, NULL);
    }
    return NULL;
}

static void *hog_main(void *arg)
{
    (void)arg;
    pin_to_cpu(cfg.cpu);
    dl_probe_thread(ring, "hog", cfg.hog_prio, 0);
    struct timespec nap = { 0, (long)cfg.hog_ms * 1000000L };
    double acc = 1.0;
    while (running) {
        nanosleep(&nap, NULL);
        acc = spin_us(cfg.hog_us, acc); /* "vision preprocessing" burst */
    }
    return NULL;
}

static pthread_t start_thread(void *(*fn)(void *), int prio)
{
    pthread_attr_t a;
    struct sched_param sp = { .sched_priority = prio };
    pthread_attr_init(&a);
    pthread_attr_setinheritsched(&a, PTHREAD_EXPLICIT_SCHED);
    pthread_attr_setschedpolicy(&a, SCHED_FIFO);
    pthread_attr_setschedparam(&a, &sp);
    pthread_t t;
    int rc = pthread_create(&t, &a, fn, NULL);
    if (rc != 0) { fprintf(stderr, "pthread_create: %s\n", strerror(rc)); exit(1); }
    pthread_attr_destroy(&a);
    return t;
}

static void on_signal(int s) { (void)s; running = 0; }

static void usage(void)
{
    fprintf(stderr,
        "usage: armctl [-x scenario] [-i|-n] [-P hog_prio] [-t tick_us] [-s seconds] [-p period_us] [-d deadline_us] [-c cpu]\n"
        "              [-w work_us] [-L logger_cs_us] [-l logger_ms] [-H hog_us] [-h hog_ms] [-q]\n"
        "  -n  mutex protocol PTHREAD_PRIO_NONE    (bug: priority inversion)  [default]\n"
        "  -i  mutex protocol PTHREAD_PRIO_INHERIT (fix)\n"
        "  -x  bug zoo preset: inversion | longcs | starve | overrun | healthy\n");
    exit(2);
}

int main(int argc, char **argv)
{
    int c;
    while ((c = getopt(argc, argv, "x:inP:t:s:p:d:c:w:L:l:H:h:q")) != -1) {
        switch (c) {
        case 'x': if (apply_scenario(optarg) != 0) usage(); break;
        case 'P': cfg.hog_prio = atoi(optarg); break;
        case 't': cfg.tick_us = atoi(optarg); break;
        case 'i': cfg.inherit = 1; break;
        case 'n': cfg.inherit = 0; break;
        case 's': cfg.seconds = (unsigned)atoi(optarg); break;
        case 'p': cfg.period_us = (unsigned)atoi(optarg); break;
        case 'd': cfg.deadline_us = (unsigned)atoi(optarg); break;
        case 'c': cfg.cpu = (unsigned)atoi(optarg); break;
        case 'w': cfg.work_us = (unsigned)atoi(optarg); break;
        case 'L': cfg.cs_us = (unsigned)atoi(optarg); break;
        case 'l': cfg.logger_ms = (unsigned)atoi(optarg); break;
        case 'H': cfg.hog_us = (unsigned)atoi(optarg); break;
        case 'h': cfg.hog_ms = (unsigned)atoi(optarg); break;
        case 'q': cfg.quiet = 1; break;
        default: usage();
        }
    }
    /* All work/critical-section/burst timings are defined for a 1 ms period and scale
     * with -p, so a slower loop (e.g. on emulated QNX without KVM) keeps the same shape. */
    unsigned k = cfg.period_us / 1000u;
    if (k > 1) {
        cfg.work_us *= k; cfg.cs_us *= k; cfg.logger_ms *= k; cfg.hog_us *= k; cfg.hog_ms *= k;
    }
    if (cfg.deadline_us == 0) cfg.deadline_us = cfg.period_us;
    cps = SYSPAGE_ENTRY(qtime)->cycles_per_sec;
    if (cfg.tick_us > 0) {
        /* QNX-specific: shrink the system tick so timers can fire on a finer grid. */
        struct _clockperiod cp = { .nsec = (uint32_t)cfg.tick_us * 1000u, .fract = 0 };
        if (ClockPeriod(CLOCK_REALTIME, &cp, NULL, 0) == -1) perror("ClockPeriod");
    }

    pthread_mutexattr_t ma;
    pthread_mutexattr_init(&ma);
    int proto = cfg.inherit ? PTHREAD_PRIO_INHERIT : PTHREAD_PRIO_NONE;
    int rc = pthread_mutexattr_setprotocol(&ma, proto);
    if (rc != 0) fprintf(stderr, "pthread_mutexattr_setprotocol: %s\n", strerror(rc));
    pthread_mutex_init(&joints_mtx, &ma);
    pthread_mutexattr_destroy(&ma);

    char scenario[64];
    snprintf(scenario, sizeof(scenario), "%s", cfg.scenario ? cfg.scenario : cfg.inherit ? "pi-on" : "pi-off");
    ring = dl_probe_open("armctl", scenario, cfg.period_us, cfg.deadline_us, cfg.inherit);
    if (!ring) fprintf(stderr, "armctl: running without the probe ring\n");

    signal(SIGINT, on_signal);
    signal(SIGTERM, on_signal);
    /* Main thread steps aside so it never competes for the pinned CPU. */
    struct sched_param mp = { .sched_priority = 60 };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &mp);

    if (!cfg.quiet)
        printf("armctl: scenario %s, %u us period, %u us deadline, work %u us, logger cs %u us/%u ms, hog %u us/%u ms prio %d, mutex %s, cpu %u, %u s\n",
               scenario, cfg.period_us, cfg.deadline_us, cfg.work_us, cfg.cs_us, cfg.logger_ms, cfg.hog_us, cfg.hog_ms, cfg.hog_prio,
               cfg.inherit ? "PTHREAD_PRIO_INHERIT" : "PTHREAD_PRIO_NONE",
               cfg.cpu, cfg.seconds);

    pthread_t t_log = start_thread(logger_main, PRIO_LOGGER);
    pthread_t t_hog = start_thread(hog_main, cfg.hog_prio);
    pthread_t t_ctl = start_thread(ctl_main, PRIO_CTL);
    (void)t_log; (void)t_hog; (void)t_ctl;

    for (unsigned s = 0; s < cfg.seconds && running; s++) sleep(1);
    running = 0;
    usleep(20000);

    if (ring) {
        uint64_t n = ring->head, misses = 0, worst = 0;
        uint64_t first = n > DL_RING_CAP ? n - DL_RING_CAP : 0;
        for (uint64_t i = first; i < n; i++) {
            dl_cycle_t *r = &ring->rec[i & (DL_RING_CAP - 1)];
            uint64_t resp = r->done_ns > r->release_ns ? r->done_ns - r->release_ns : 0;
            if (r->flags & DL_F_MISS) misses++;
            if (resp > worst) worst = resp;
        }
        printf("armctl: %llu cycles, %llu deadline misses (%.2f%%), worst response %.1f us\n",
               (unsigned long long)n, (unsigned long long)misses,
               n ? 100.0 * (double)misses / (double)n : 0.0, (double)worst / 1000.0);
        dl_probe_close(ring);
    }
    return 0;
}
