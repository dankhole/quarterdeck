/* Metadata observation and one exact-target operation are separate modes.
 * Neither accepts names, trees, signals, commands or selection hints. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include "windows-process-snapshot.h"

#define MAX_QUERY_BYTES (64UL * 1024 * 1024)
#define MAX_OUTPUT_BYTES (4UL * 1024 * 1024)
#define FILETIME_EPOCH_TICKS 504911232000000000LL
#define DATETIME_MAX_TICKS 3155378975999999999LL

typedef NTSTATUS (NTAPI *QuerySystemInformation)(SYSTEM_INFORMATION_CLASS, PVOID, ULONG, PULONG);
typedef struct { DWORD pid, parent; LONGLONG ticks; } Process;

static int failure(int status, const char *reason) {
    fprintf(stderr, "Quarterdeck installation admission: %s\n", reason);
    return status;
}

/* Same x64/ARM64 ABI as windows-launch-custody.c. winternl.h reserves
 * CreateTime (offset 32) and InheritedFromUniqueProcessId (offset 88). */
typedef char ProcessLayoutCheck[
    sizeof(SYSTEM_PROCESS_INFORMATION) == 256 && sizeof(SYSTEM_THREAD_INFORMATION) == 80 &&
    offsetof(SYSTEM_PROCESS_INFORMATION, Reserved1) + 24 == 32 &&
    offsetof(SYSTEM_PROCESS_INFORMATION, UniqueProcessId) == 80 &&
    offsetof(SYSTEM_PROCESS_INFORMATION, Reserved2) == 88 ? 1 : -1];

/* The record includes its thread array, optional OS extensions, and a
 * trailing counted string. Check the extent without reading the string. */
static int valid_extent(const SYSTEM_PROCESS_INFORMATION *row, size_t span) {
    if (span < sizeof(*row) || span % 8 ||
        row->NumberOfThreads > (span - sizeof(*row)) / sizeof(SYSTEM_THREAD_INFORMATION)) return 0;
    const UNICODE_STRING *name = &row->ImageName;
    if (!name->Buffer) return !name->Length && !name->MaximumLength;
    size_t fixed = sizeof(*row) + row->NumberOfThreads * sizeof(SYSTEM_THREAD_INFORMATION);
    if (name->Length % 2 || name->MaximumLength % 2 || name->Length > name->MaximumLength ||
        name->MaximumLength > span - fixed) return 0;
    ULONG_PTR start = (ULONG_PTR)name->Buffer;
    ULONG_PTR last = (ULONG_PTR)row + span - name->MaximumLength;
    return !(start % sizeof(WCHAR)) && start >= (ULONG_PTR)row + fixed && start <= last && last - start < 8;
}

static int collect_processes(const BYTE *data, ULONG remaining, Process *rows, size_t *count) {
    DWORD self = GetCurrentProcessId();
    int idle_seen = 0, system_seen = 0, self_seen = 0;
    for (;;) {
        if (remaining < sizeof(SYSTEM_PROCESS_INFORMATION))
            return failure(QUARTERDECK_INVALID_SNAPSHOT, "truncated process snapshot.");
        const SYSTEM_PROCESS_INFORMATION *row = (const SYSTEM_PROCESS_INFORMATION *)data;
        ULONG next = row->NextEntryOffset;
        if (next > remaining || !valid_extent(row, next ? next : remaining))
            return failure(QUARTERDECK_INVALID_SNAPSHOT, "invalid process snapshot record.");
        ULONG_PTR pid = (ULONG_PTR)row->UniqueProcessId, parent = (ULONG_PTR)row->Reserved2;
        if (pid > MAXDWORD || parent > MAXDWORD)
            return failure(QUARTERDECK_INVALID_SNAPSHOT, "invalid process snapshot identifier.");
        if (!pid) {
            if (idle_seen || parent) return failure(QUARTERDECK_INVALID_SNAPSHOT, "invalid process snapshot idle record.");
            idle_seen = 1;
        } else {
            LONGLONG created;
            memcpy(&created, row->Reserved1 + 24, sizeof(created));
            if (created <= 0 || created > DATETIME_MAX_TICKS - FILETIME_EPOCH_TICKS)
                return failure(QUARTERDECK_INVALID_SNAPSHOT, "invalid process snapshot creation time.");
            Process *process = &rows[(*count)++];
            process->pid = (DWORD)pid;
            process->parent = (DWORD)parent;
            process->ticks = FILETIME_EPOCH_TICKS + created;
            if (pid == self) self_seen = 1;
            if (pid == 4 && !parent && !row->SessionId) system_seen = 1;
        }
        if (!next) break;
        data += next;
        remaining -= next;
    }
    if (!idle_seen || !system_seen) return failure(QUARTERDECK_INVALID_SNAPSHOT, "incomplete process snapshot.");
    return self_seen ? 0 : failure(QUARTERDECK_OBSERVER_MISSING, "missing process snapshot observer.");
}

static int compare_pid(const void *a, const void *b) {
    DWORD left = ((const Process *)a)->pid, right = ((const Process *)b)->pid;
    return (left > right) - (left < right);
}

/* Do not expose a prefix of an invalid observation. WriteFile also avoids
 * console CRT newline translation on the packaged GUI executable's pipe. */
static int write_snapshot(Process *rows, size_t count, char *json, size_t capacity) {
    qsort(rows, count, sizeof(*rows), compare_pid);
    size_t used = 0;
    for (size_t i = 0; i < count; ++i) {
        if (i && rows[i - 1].pid == rows[i].pid)
            return failure(QUARTERDECK_INVALID_SNAPSHOT, "duplicate process snapshot identifier.");
        /* Win32_Process.CreationDate truncates to microseconds. Keep that key for
         * registration, but do not discard a single tick for native termination. */
        LONGLONG ticks = rows[i].ticks;
        int size = snprintf(json + used, capacity - used,
            "%c{\"pid\":%lu,\"parentPid\":%lu,\"creationTime\":\"%lld\",\"creationTicks\":\"%lld\"}",
            i ? ',' : '[', rows[i].pid, rows[i].parent, ticks - ticks % 10, ticks);
        if (size < 0 || (size_t)size >= capacity - used)
            return failure(QUARTERDECK_PROCESS_FAILURE, "process snapshot output exceeds limit.");
        used += (size_t)size;
    }
    if (capacity - used < 2) return failure(QUARTERDECK_PROCESS_FAILURE, "process snapshot output exceeds limit.");
    json[used++] = ']';
    json[used++] = '\n';
    DWORD written = 0;
    if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), json, (DWORD)used, &written, NULL) || written != used)
        return failure(QUARTERDECK_PROCESS_FAILURE, "could not write process snapshot.");
    return 0;
}

static int emit_snapshot(BYTE *data, ULONG length) {
    if (length < sizeof(SYSTEM_PROCESS_INFORMATION))
        return failure(QUARTERDECK_INVALID_SNAPSHOT, "truncated process snapshot.");
    size_t capacity = MAX_OUTPUT_BYTES;
#ifdef QUARTERDECK_ADMISSION_TEST
    /* Exercise fail-closed paths without a production input or fault channel. */
    wchar_t fault[32];
    DWORD size = GetEnvironmentVariableW(L"QUARTERDECK_TEST_SNAPSHOT_FAULT", fault, ARRAYSIZE(fault));
    if (size && size < ARRAYSIZE(fault)) {
        SYSTEM_PROCESS_INFORMATION *first = (SYSTEM_PROCESS_INFORMATION *)data;
        if (!wcscmp(fault, L"truncated")) --length;
        if (!wcscmp(fault, L"offset")) first->NextEntryOffset = MAXDWORD;
        if (!wcscmp(fault, L"threads")) first->NumberOfThreads = MAXDWORD;
        if (!wcscmp(fault, L"pid")) first->Reserved2 = (PVOID)((ULONG_PTR)MAXDWORD + 1);
        if (!wcscmp(fault, L"birth")) {
            LONGLONG invalid = DATETIME_MAX_TICKS;
            first->UniqueProcessId = (HANDLE)(ULONG_PTR)8;
            memcpy(first->Reserved1 + 24, &invalid, sizeof(invalid));
        }
        if (!wcscmp(fault, L"output")) capacity = 128;
    }
#endif
    /* Each step consumes at least a full header, including the final record. */
    Process *rows = malloc((length / sizeof(SYSTEM_PROCESS_INFORMATION)) * sizeof(Process));
    if (!rows) return failure(QUARTERDECK_PROCESS_FAILURE, "could not allocate process snapshot rows.");
    size_t count = 0;
    int status = collect_processes(data, length, rows, &count);
    if (!status) {
#ifdef QUARTERDECK_ADMISSION_TEST
        if (size && size < ARRAYSIZE(fault) && !wcscmp(fault, L"duplicate")) rows[count - 1].pid = rows[0].pid;
#endif
        char *json = malloc(capacity);
        status = json ? write_snapshot(rows, count, json, capacity) :
            failure(QUARTERDECK_PROCESS_FAILURE, "could not allocate process snapshot output.");
        free(json);
    }
    free(rows);
    return status;
}

int quarterdeck_process_snapshot(void) {
    HMODULE module = GetModuleHandleW(L"ntdll.dll");
    union { FARPROC raw; QuerySystemInformation query; } function;
    function.raw = module ? GetProcAddress(module, "NtQuerySystemInformation") : NULL;
    if (!function.raw) return failure(QUARTERDECK_PROCESS_FAILURE, "process snapshot query unavailable.");
    for (ULONG capacity = 1024 * 1024; capacity <= MAX_QUERY_BYTES; capacity *= 2) {
        BYTE *data = malloc(capacity);
        if (!data) return failure(QUARTERDECK_PROCESS_FAILURE, "could not allocate process snapshot buffer.");
        ULONG length = 0;
        NTSTATUS status = function.query(SystemProcessInformation, data, capacity, &length);
        if (!status) {
            int result = length <= capacity ? emit_snapshot(data, length) :
                failure(QUARTERDECK_INVALID_SNAPSHOT, "invalid process snapshot length.");
            free(data);
            return result;
        }
        free(data);
        if ((ULONG)status != 0xc0000004UL) /* STATUS_INFO_LENGTH_MISMATCH */
            return failure(QUARTERDECK_PROCESS_FAILURE, "process snapshot query failed.");
    }
    return failure(QUARTERDECK_PROCESS_FAILURE, "process snapshot query exceeds limit.");
}

/* Canonical positive decimal only. Do not allow strtoull's signs, space,
 * locale-specific digits or overflow to select a different process. */
static ULONGLONG decimal(const wchar_t *text, ULONGLONG limit) {
    if (!text || *text < L'1' || *text > L'9') return 0;
    ULONGLONG value = 0;
    for (; *text; ++text) {
        if (*text < L'0' || *text > L'9') return 0;
        ULONGLONG digit = (ULONGLONG)(*text - L'0');
        if (value > (limit - digit) / 10) return 0;
        value = value * 10 + digit;
    }
    return value;
}

int quarterdeck_terminate_process(const wchar_t *pid_text, const wchar_t *creation_ticks) {
    DWORD pid = (DWORD)decimal(pid_text, MAXDWORD);
    ULONGLONG expected = decimal(creation_ticks, DATETIME_MAX_TICKS);
    if (pid <= 4 || pid == GetCurrentProcessId() || expected <= FILETIME_EPOCH_TICKS)
        return failure(QUARTERDECK_PROCESS_FAILURE, "invalid process termination identity.");

    /* Open exactly once. The PID may have been reused since observation or may
     * be reused after this check; neither can redirect the operation. */
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid);
    if (!process) return GetLastError() == ERROR_INVALID_PARAMETER ? QUARTERDECK_TARGET_CHANGED : QUARTERDECK_PROCESS_FAILURE;
    FILETIME created, exited, kernel, user;
    int result = QUARTERDECK_PROCESS_FAILURE;
    if (GetProcessTimes(process, &created, &exited, &kernel, &user)) {
        ULONGLONG actual = ((ULONGLONG)created.dwHighDateTime << 32) | created.dwLowDateTime;
        DWORD state = WaitForSingleObject(process, 0);
        if (actual != expected - FILETIME_EPOCH_TICKS || state == WAIT_OBJECT_0) result = QUARTERDECK_TARGET_CHANGED;
        else if (state == WAIT_TIMEOUT && TerminateProcess(process, 1)) result = 0;
    }
    CloseHandle(process);
    return result; /* TerminateProcess is asynchronous; the owner still needs a fresh observation. */
}
