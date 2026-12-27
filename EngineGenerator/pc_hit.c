#include <windows.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdatomic.h>
#include <errno.h>

#define LIMIT (1u << 20)
#define FILE_NAME_PC SNOW_PC_DIR L"/pc_hit.txt"
static _Atomic unsigned hits[LIMIT / 32];
static atomic_bool dirty;
static HANDLE stop, worker, mutex;

#define GRAPH SNOW_PC_DIR L"/jump_graph.txt"
typedef struct Edge { uint64_t key; struct Edge *next; } Edge;
static Edge *edges[65536];
static size_t count;
static SRWLOCK guard = SRWLOCK_INIT;
static _Thread_local uint64_t recent[4096];

static unsigned bucket(uint64_t key) {
    return (unsigned)((key * UINT64_C(11400714819323198485)) >> 48);
}

static int insert(uint64_t key) {
    Edge **head = &edges[bucket(key)];
    for (Edge *e = *head; e; e = e->next)
        if (e->key == key) return 0;
    Edge *e = malloc(sizeof *e);
    if (!e) return -1;
    *e = (Edge){key, *head};
    *head = e;
    ++count;
    return 1;
}

void snow_pc_hit_test(uint32_t pc, uint32_t from_pc) {
    if (pc >= LIMIT) return;
    unsigned mask = 1u << (pc % 32);
    _Atomic unsigned *word = hits + pc / 32;
    if (!(atomic_load_explicit(word, memory_order_relaxed) & mask)) {
        atomic_fetch_or_explicit(word, mask, memory_order_relaxed);
        atomic_store_explicit(&dirty, 1, memory_order_release);
    }
    if (from_pc >= LIMIT) return; // No known predecessor on a fresh SnowAotRun.
    uint64_t key = (uint64_t)from_pc * LIMIT + pc;
    uint64_t *cached = &recent[bucket(key) & 4095];
    if (*cached == key + 1) return;
    AcquireSRWLockExclusive(&guard);
    int added = insert(key);
    ReleaseSRWLockExclusive(&guard);
    if (added < 0) { fprintf(stderr, "Cannot allocate PC edge\n"); return; }
    *cached = key + 1;
    if (added) atomic_store(&dirty, 1);
}

static int compare(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return (x > y) - (x < y);
}

static int merge_graph(void) {
    FILE *in = _wfopen(GRAPH, L"rb");
    if (in) {
        unsigned from, to;
        int rc;
        while ((rc = fscanf(in, "%u -> %u", &from, &to)) == 2 && from < LIMIT && to < LIMIT) {
            AcquireSRWLockExclusive(&guard);
            int added = insert((uint64_t)from * LIMIT + to);
            ReleaseSRWLockExclusive(&guard);
            if (added < 0) break;
        }
        int valid = rc == EOF && !ferror(in);
        fclose(in);
        if (!valid) return 0;
    } else if (errno != ENOENT) return 0;
    AcquireSRWLockShared(&guard);
    size_t n = 0;
    uint64_t *keys = malloc((count + 1) * sizeof *keys);
    if (keys)
        for (unsigned i = 0; i < 65536; ++i)
            for (Edge *e = edges[i]; e; e = e->next) keys[n++] = e->key;
    ReleaseSRWLockShared(&guard);
    if (!keys) return 0;
    qsort(keys, n, sizeof *keys, compare);
    FILE *out = _wfopen(GRAPH L".tmp", L"wb");
    if (!out) { free(keys); return 0; }
    for (size_t i = 0; i < n; ++i)
        fprintf(out, "%u -> %u\n", (unsigned)(keys[i] / LIMIT), (unsigned)(keys[i] % LIMIT));
    free(keys);
    int ok = !ferror(out);
    return fclose(out) == 0 && ok &&
        MoveFileExW(GRAPH L".tmp", GRAPH, MOVEFILE_REPLACE_EXISTING);
}

// The named mutex serializes read/merge/replace across both tools.
static int merge(void) {
    FILE *in = _wfopen(FILE_NAME_PC, L"rb");
    if (in) {
        unsigned pc;
        int rc;
        while ((rc = fscanf(in, "%u", &pc)) == 1 && pc < LIMIT)
            atomic_fetch_or_explicit(&hits[pc / 32], 1u << (pc % 32), memory_order_relaxed);
        int valid = rc == EOF && !ferror(in);
        fclose(in);
        if (!valid) return 0;
    } else if (errno != ENOENT) return 0;
    FILE *out = _wfopen(FILE_NAME_PC L".tmp", L"wb");
    if (!out) return 0;
    int first = 1;
    for (unsigned i = 0; i < LIMIT / 32; ++i) {
        unsigned bits = atomic_load_explicit(&hits[i], memory_order_relaxed);
        for (unsigned j = 0; bits; ++j, bits >>= 1) {
            if (!(bits & 1)) continue;
            fprintf(out, first ? "%u" : " %u", i * 32 + j);
            first = 0;
        }
    }
    fputc('\n', out);
    int ok = !ferror(out);
    return fclose(out) == 0 && ok &&
        MoveFileExW(FILE_NAME_PC L".tmp", FILE_NAME_PC, MOVEFILE_REPLACE_EXISTING);
}

static DWORD WINAPI collect(void *unused) {
    (void)unused;
    DWORD status;
    do {
        status = WaitForSingleObject(stop, 1000);
        if (!atomic_exchange(&dirty, 0)) continue;
        DWORD lock = WaitForSingleObject(mutex, INFINITE);
        int ok = 0;
        if (lock == WAIT_OBJECT_0 || lock == WAIT_ABANDONED) {
            ok = merge();
            if (!merge_graph()) ok = 0;
            ReleaseMutex(mutex);
        }
        if (!ok) {
            fprintf(stderr, "Cannot merge train_collect PC hits or jump graph\n");
            atomic_store(&dirty, 1);
        }
    } while (status == WAIT_TIMEOUT);
    return 0;
}

static void finish(void) {
    SetEvent(stop);
    WaitForSingleObject(worker, INFINITE);
    CloseHandle(worker);
    CloseHandle(stop);
    CloseHandle(mutex);
}

void snow_pc_hit_start(void) {
    stop = CreateEventW(NULL, TRUE, FALSE, NULL);
    mutex = CreateMutexW(NULL, FALSE, L"Local\\SnowDispatchPcHit");
    if (!stop || !mutex || (!CreateDirectoryW(SNOW_PC_DIR, NULL) && GetLastError() != ERROR_ALREADY_EXISTS)
        || !(worker = CreateThread(NULL, 0, collect, NULL, 0, NULL)) || atexit(finish)) {
        fprintf(stderr, "Cannot start PC hit collector\n");
        exit(1);
    }
}
