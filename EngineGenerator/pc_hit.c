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
typedef struct Edge {
    uint64_t key, disk, snapshot;
    _Atomic uint64_t pending;
    struct Edge *next;
} Edge;
static Edge *edges[65536];
static size_t count;
static SRWLOCK guard = SRWLOCK_INIT;
static _Thread_local Edge * recent[4096];

static unsigned bucket(uint64_t key) {
    return (unsigned)((key * UINT64_C(11400714819323198485)) >> 48);
}

static Edge *insert(uint64_t key) {
    Edge **head = &edges[bucket(key)];
    for (Edge *e = *head; e; e = e->next)
        if (e->key == key) return e;
    Edge *e = malloc(sizeof *e);
    if (!e) return NULL;
    e->key = key;
    e->disk = 0;
    e->next = *head;
    atomic_init(&e->pending, 0);
    *head = e;
    ++count;
    return e;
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
    Edge **cached = &recent[bucket(key) & 4095];
    Edge *e = *cached;
    if (!e || e->key != key) {
        AcquireSRWLockExclusive(&guard);
        *cached = e = insert(key);
        ReleaseSRWLockExclusive(&guard);
        if (!e) { fprintf(stderr, "Cannot allocate PC edge\n"); return; }
    }
    if (!atomic_fetch_add_explicit(&e->pending, 1, memory_order_relaxed))
        atomic_store(&dirty, 1);
}

static int compare(const void *a, const void *b) {
    uint64_t x = (*(Edge *const *)a)->key, y = (*(Edge *const *)b)->key;
    return (x > y) - (x < y);
}

static int merge_graph(void) {
    FILE *in = _wfopen(GRAPH, L"rb");
    if (!in && errno != ENOENT) return 0;
    AcquireSRWLockExclusive(&guard);
    for (unsigned i = 0; i < 65536; ++i)
        for (Edge *e = edges[i]; e; e = e->next) e->disk = 0;
    int ok = 1;
    if (in) {
        char line[128], extra;
        while (fgets(line, sizeof line, in)) {
            unsigned from, to;
            unsigned long long total = 0;
            int fields = sscanf(line, "%u -> %u : %llu %c", &from, &to, &total, &extra);
            // Legacy rows record presence only, with no historical count.
            if ((fields != 3 && sscanf(line, "%u -> %u %c", &from, &to, &extra) != 2)
                || from >= LIMIT || to >= LIMIT) { ok = 0; break; }
            Edge *e = insert((uint64_t)from * LIMIT + to);
            if (!e) { ok = 0; break; }
            e->disk += total;
        }
        if (ferror(in)) ok = 0;
        fclose(in);
    }
    size_t n = 0;
    Edge **rows = ok ? malloc((count + 1) * sizeof *rows) : NULL;
    if (rows)
        for (unsigned i = 0; i < 65536; ++i)
            for (Edge *e = edges[i]; e; e = e->next) {
                rows[n++] = e;
                e->snapshot = atomic_load(&e->pending);
            }
    ReleaseSRWLockExclusive(&guard);
    if (!rows) return 0;
    qsort(rows, n, sizeof *rows, compare);
    FILE *out = _wfopen(GRAPH L".tmp", L"wb");
    if (!out) { free(rows); return 0; }
    for (size_t i = 0; i < n; ++i) {
        Edge *e = rows[i];
        fprintf(out, "%u -> %u : %llu\n", (unsigned)(e->key / LIMIT),
                (unsigned)(e->key % LIMIT), (unsigned long long)(e->disk + e->snapshot));
    }
    ok = !ferror(out);
    ok = fclose(out) == 0 && ok &&
        MoveFileExW(GRAPH L".tmp", GRAPH, MOVEFILE_REPLACE_EXISTING);
    // Acknowledge only committed increments. Keep concurrent hits for next flush.
    if (ok) for (size_t i = 0; i < n; ++i) {
        Edge *e = rows[i];
        if (atomic_fetch_sub(&e->pending, e->snapshot) != e->snapshot)
            atomic_store(&dirty, 1);
    }
    free(rows);
    return ok;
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
