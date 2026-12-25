/* No kill-on-close or breakaway: losing a monitor must not terminate work.
 * Both the launcher and a backup watcher hold handles to the exact same job;
 * an absent named job is never proof of drain. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "windows-launch-custody.h"

/* SystemBootEnvironmentInformation's ABI is documented by the phnt project:
 * https://github.com/winsiderss/systeminformer/blob/master/phnt/include/ntexapi.h
 * Windows SDK winternl.h omits this class. Resolve it only from loaded ntdll;
 * an unavailable/changed ABI refuses admission, never falls back to wall time. */
typedef struct { GUID identifier; ULONG firmware; ULONGLONG flags; } BootEnvironment;
typedef LONG (NTAPI *QuerySystemInformation)(ULONG, PVOID, ULONG, PULONG);
typedef char BootEnvironmentMustBe32Bytes[sizeof(BootEnvironment) == 32 ? 1 : -1];
typedef struct { BYTE magic[8]; GUID boot; } LaunchMarker;
static const BYTE marker_magic[8] = { 'Q', 'D', 'L', 'A', 'U', 'N', 'C', 1 };
static const GUID zero_guid = {0};

static int boot_identifier(GUID *identifier) {
    HMODULE module = GetModuleHandleW(L"ntdll.dll");
    union { FARPROC raw; QuerySystemInformation query; } function;
    function.raw = module ? GetProcAddress(module, "NtQuerySystemInformation") : NULL;
    BootEnvironment environment = {0};
    ULONG returned = 0;
    if (!function.raw || function.query(90, &environment, sizeof(environment), &returned) < 0 ||
        returned != sizeof(environment) || !memcmp(&environment.identifier, &zero_guid, sizeof(zero_guid))) return 0;
    *identifier = environment.identifier;
    return 1;
}

static int read_marker(HANDLE file, LaunchMarker *marker) {
    BY_HANDLE_FILE_INFORMATION info;
    LARGE_INTEGER start = {0};
    DWORD read = 0;
    return GetFileType(file) == FILE_TYPE_DISK && GetFileInformationByHandle(file, &info) &&
        info.nNumberOfLinks == 1 && !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) &&
        info.nFileSizeHigh == 0 && info.nFileSizeLow == sizeof(*marker) && quarterdeck_private_handle(file) &&
        SetFilePointerEx(file, start, NULL, FILE_BEGIN) &&
        ReadFile(file, marker, sizeof(*marker), &read, NULL) && read == sizeof(*marker) &&
        !memcmp(marker->magic, marker_magic, sizeof(marker_magic)) && memcmp(&marker->boot, &zero_guid, sizeof(zero_guid));
}

static int remove_marker(HANDLE file) {
    FILE_DISPOSITION_INFO disposition = {TRUE};
    return SetFileInformationByHandle(file, FileDispositionInfo, &disposition, sizeof(disposition));
}

QuarterdeckLaunchDrain quarterdeck_launches_drained(const wchar_t *lock) {
    GUID boot;
    wchar_t pattern[32768], path[32768];
    if (!boot_identifier(&boot) || swprintf_s(pattern, 32768, L"%ls.launch-*", lock) < 0)
        return QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
    WIN32_FIND_DATAW entry;
    HANDLE search = FindFirstFileW(pattern, &entry);
    if (search == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND ?
        QUARTERDECK_LAUNCHES_DRAINED : QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
    QuarterdeckLaunchDrain result = QUARTERDECK_LAUNCHES_DRAINED;
    unsigned count = 0;
    const wchar_t *slash = wcsrchr(lock, L'\\');
    do {
        if (!slash || ++count > 128 ||
            swprintf_s(path, 32768, L"%.*ls\\%ls", (int)(slash - lock), lock, entry.cFileName) < 0) {
            result = QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
            break;
        }
        HANDLE file = CreateFileW(path, GENERIC_READ | DELETE | READ_CONTROL, 0, NULL, OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        if (file == INVALID_HANDLE_VALUE) {
            DWORD error = GetLastError();
            /* The watcher can delete the marker between enumeration and open.
             * Windows can also report access denied for a delete-pending file. */
            result = error == ERROR_SHARING_VIOLATION || error == ERROR_FILE_NOT_FOUND ||
                error == ERROR_DELETE_PENDING || error == ERROR_ACCESS_DENIED ?
                QUARTERDECK_LAUNCHES_DRAINING : QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
            break;
        }
        LaunchMarker marker;
        if (!read_marker(file, &marker)) result = QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
        else if (!memcmp(&marker.boot, &boot, sizeof(boot))) result = QUARTERDECK_LAUNCHES_UNCONFIRMED;
        else if (!remove_marker(file)) result = QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
        CloseHandle(file);
        if (result != QUARTERDECK_LAUNCHES_DRAINED) break;
    } while (FindNextFileW(search, &entry));
    if (result == QUARTERDECK_LAUNCHES_DRAINED && GetLastError() != ERROR_NO_MORE_FILES)
        result = QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
    FindClose(search);
    return result;
}

#define BLOCKER_MARKER_LIMIT 16
#define BLOCKER_PID_LIMIT 16
#define JOB_PID_CAPACITY 64

/* Job names are only lookup hints from matching filenames. Only report PIDs
 * enumerated by Windows and still confirmed in that exact job at inspection. */
static BOOL collect_job_pids(HANDLE job, DWORD *pids, unsigned *count) {
    union {
        JOBOBJECT_BASIC_PROCESS_ID_LIST list;
        BYTE storage[FIELD_OFFSET(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) + JOB_PID_CAPACITY * sizeof(ULONG_PTR)];
    } snapshot = {0};
    BOOL queried = QueryInformationJobObject(job, JobObjectBasicProcessIdList, &snapshot, sizeof(snapshot), NULL);
    if ((!queried && GetLastError() != ERROR_MORE_DATA) ||
        snapshot.list.NumberOfProcessIdsInList > JOB_PID_CAPACITY) return FALSE;
    BOOL complete = queried && snapshot.list.NumberOfAssignedProcesses == snapshot.list.NumberOfProcessIdsInList;
    const ULONG_PTR *ids = (const ULONG_PTR *)(snapshot.storage + FIELD_OFFSET(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList));
    for (DWORD i = 0; i < snapshot.list.NumberOfProcessIdsInList; ++i) {
        if (!ids[i] || ids[i] > MAXDWORD) { complete = FALSE; continue; }
        DWORD pid = (DWORD)ids[i];
        unsigned previous = 0;
        while (previous < *count && pids[previous] != pid) ++previous;
        if (previous < *count) continue;
        if (*count == BLOCKER_PID_LIMIT) return FALSE;
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        BOOL member = FALSE;
        if (process && IsProcessInJob(process, job, &member) && member) pids[(*count)++] = pid;
        else complete = FALSE;
        if (process) CloseHandle(process);
    }
    return complete;
}

void quarterdeck_report_launch_blockers(const wchar_t *lock) {
    DWORD pids[BLOCKER_PID_LIMIT];
    unsigned count = 0, scanned = 0;
    BOOL incomplete = TRUE;
    wchar_t pattern[32768];
    const wchar_t *slash = wcsrchr(lock, L'\\');
    size_t base = slash ? wcslen(slash + 1) : 0;
    size_t suffix = ARRAYSIZE(L".launch-") - 1;
    size_t prefix = base + suffix;
    if (base && quarterdeck_safe_ancestors(lock, 1) &&
        swprintf_s(pattern, ARRAYSIZE(pattern), L"%ls.launch-*", lock) >= 0) {
        WIN32_FIND_DATAW entry;
        HANDLE search = FindFirstFileW(pattern, &entry);
        if (search != INVALID_HANDLE_VALUE) {
            incomplete = FALSE;
            do {
                if (++scanned > BLOCKER_MARKER_LIMIT) { incomplete = TRUE; break; }
                GUID guid;
                wchar_t canonical[40], name[96];
                if ((entry.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ||
                    wcslen(entry.cFileName) != prefix + 38 ||
                    _wcsnicmp(entry.cFileName, slash + 1, base) ||
                    _wcsnicmp(entry.cFileName + base, L".launch-", suffix) ||
                    FAILED(CLSIDFromString(entry.cFileName + prefix, &guid)) ||
                    !StringFromGUID2(&guid, canonical, ARRAYSIZE(canonical)) ||
                    _wcsicmp(entry.cFileName + prefix, canonical) ||
                    swprintf_s(name, ARRAYSIZE(name), L"Local\\Quarterdeck-Launch-%ls", canonical) < 0) {
                    incomplete = TRUE;
                    continue;
                }
                HANDLE job = OpenJobObjectW(JOB_OBJECT_QUERY, FALSE, name);
                if (!job || !collect_job_pids(job, pids, &count)) incomplete = TRUE;
                if (job) CloseHandle(job);
            } while (FindNextFileW(search, &entry));
            if (GetLastError() != ERROR_NO_MORE_FILES) incomplete = TRUE;
            FindClose(search);
        }
    }
    printf("{\"blockers\":{\"pids\":[");
    for (unsigned i = 0; i < count; ++i) printf("%s%lu", i ? "," : "", pids[i]);
    printf("],\"incomplete\":%s}}\n", incomplete ? "true" : "false");
}

static int wait_for_job(HANDLE job, DWORD expected_active) {
    for (;;) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
            &accounting, sizeof(accounting), NULL)) return 0;
        if (accounting.ActiveProcesses == expected_active) return 1;
        Sleep(100);
    }
}

static HANDLE inherited_handle(const wchar_t *value) {
    wchar_t *end = NULL;
    unsigned long long number = wcstoull(value, &end, 16);
    return number && end && !*end && number <= UINTPTR_MAX ? (HANDLE)(uintptr_t)number : NULL;
}

/* Accept only inherited kernel capabilities, never a PID, job name, or file path. */
int quarterdeck_watch_launch(const wchar_t *launcher_value, const wchar_t *job_value, const wchar_t *marker_value,
    const wchar_t *drained_value) {
    HANDLE launcher = inherited_handle(launcher_value), job = inherited_handle(job_value), marker = inherited_handle(marker_value);
    HANDLE drained = inherited_handle(drained_value);
    if (!launcher || !job || !marker || !drained) return 73;
    HANDLE signals[] = {drained, launcher};
    DWORD signal = WaitForMultipleObjects(ARRAYSIZE(signals), signals, FALSE, INFINITE);
    if (signal == WAIT_OBJECT_0) return 0; /* Primary proved drain and marked the file for deletion. */
    if (signal != WAIT_OBJECT_0 + 1) return 73;
    /* The exact launcher can no longer assign processes. Job accounting may
     * retain exited processes whose handles are still open, including ours. */
    CloseHandle(launcher);
    if (!wait_for_job(job, 0)) return 73;
    GUID boot;
    LaunchMarker evidence;
    return boot_identifier(&boot) && read_marker(marker, &evidence) &&
        !memcmp(&evidence.boot, &boot, sizeof(boot)) && remove_marker(marker) ? 0 : 73;
}

static HANDLE start_watcher(HANDLE job, HANDLE marker, HANDLE drained) {
    wchar_t executable[32768], command[160];
    DWORD length = GetModuleFileNameW(NULL, executable, ARRAYSIZE(executable));
    if (!length || length >= ARRAYSIZE(executable)) return NULL;

    HANDLE self = GetCurrentProcess();
    HANDLE inherited[4] = {0};
    HANDLE watcher = NULL;
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &bytes);
    LPPROC_THREAD_ATTRIBUTE_LIST attributes = bytes ? HeapAlloc(GetProcessHeap(), 0, bytes) : NULL;
    if (!attributes) return NULL;
    if (InitializeProcThreadAttributeList(attributes, 1, 0, &bytes)) {
        if (DuplicateHandle(self, self, self, &inherited[0], SYNCHRONIZE, TRUE, 0) &&
            DuplicateHandle(self, job, self, &inherited[1], JOB_OBJECT_QUERY, TRUE, 0) &&
            DuplicateHandle(self, marker, self, &inherited[2], GENERIC_READ | DELETE | READ_CONTROL, TRUE, 0) &&
            DuplicateHandle(self, drained, self, &inherited[3], SYNCHRONIZE, TRUE, 0) &&
            UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherited, sizeof(inherited), NULL, NULL) &&
            swprintf_s(command, ARRAYSIZE(command), L"Quarterdeck --quarterdeck-watch-launch %llx %llx %llx %llx",
                (unsigned long long)(uintptr_t)inherited[0], (unsigned long long)(uintptr_t)inherited[1],
                (unsigned long long)(uintptr_t)inherited[2], (unsigned long long)(uintptr_t)inherited[3]) > 0) {
            STARTUPINFOEXW startup = {0};
            startup.StartupInfo.cb = sizeof(startup);
            startup.lpAttributeList = attributes;
            PROCESS_INFORMATION process;
            /* The watcher does not join the app job or inherit admission, console,
             * stdio, or Node IPC. No host instruction can run until it exists. */
            if (CreateProcessW(executable, command, NULL, NULL, TRUE,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, NULL, NULL, &startup.StartupInfo, &process)) {
                CloseHandle(process.hThread);
                watcher = process.hProcess;
            }
        }
        DeleteProcThreadAttributeList(attributes);
    }
    for (unsigned i = 0; i < ARRAYSIZE(inherited); ++i) if (inherited[i]) CloseHandle(inherited[i]);
    HeapFree(GetProcessHeap(), 0, attributes);
    return watcher;
}

static int publish_marker(HANDLE marker, const wchar_t *path) {
    size_t length = wcslen(path) * sizeof(wchar_t);
    size_t size = FIELD_OFFSET(FILE_RENAME_INFO, FileName) + length + sizeof(wchar_t);
    FILE_RENAME_INFO *rename = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, size);
    if (!rename) return 0;
    rename->FileNameLength = (DWORD)length;
    memcpy(rename->FileName, path, length);
    BOOL published = SetFileInformationByHandle(marker, FileRenameInfo, rename, (DWORD)size);
    HeapFree(GetProcessHeap(), 0, rename);
    return published;
}

#ifdef QUARTERDECK_ADMISSION_TEST
static void test_crash_at_publication(const wchar_t *phase) {
    wchar_t requested[16];
    DWORD length = GetEnvironmentVariableW(L"QUARTERDECK_TEST_LAUNCH_CRASH", requested, ARRAYSIZE(requested));
    if (length && length < ARRAYSIZE(requested) && !wcscmp(requested, phase)) ExitProcess(79);
}
#endif

int quarterdeck_begin_launch(const wchar_t *lock, QuarterdeckLaunchCustody *custody) {
    LaunchMarker marker;
    GUID launch;
    wchar_t identifier[40], path[32768], staging[32768], job_name[96];
    memset(custody, 0, sizeof(*custody));
    memcpy(marker.magic, marker_magic, sizeof(marker_magic));
    if (!boot_identifier(&marker.boot) || FAILED(CoCreateGuid(&launch)) ||
        !StringFromGUID2(&launch, identifier, ARRAYSIZE(identifier)) ||
        swprintf_s(path, ARRAYSIZE(path), L"%ls.launch-%ls", lock, identifier) < 0 ||
        swprintf_s(staging, ARRAYSIZE(staging), L"%ls.pending-launch-%ls", lock, identifier) < 0 ||
        swprintf_s(job_name, ARRAYSIZE(job_name), L"Local\\Quarterdeck-Launch-%ls", identifier) < 0) return 0;
    custody->job = CreateJobObjectW(NULL, job_name);
    if (!custody->job) return 0;
    if (GetLastError() == ERROR_ALREADY_EXISTS) { CloseHandle(custody->job); return 0; }
    custody->drained = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!custody->drained) { CloseHandle(custody->job); return 0; }

    /* An interrupted staged write is not launch evidence: nothing can join the
     * job until the flushed file is published with a watcher holding its handle. */
    custody->marker = CreateFileW(staging, GENERIC_READ | GENERIC_WRITE | DELETE | READ_CONTROL, FILE_SHARE_READ,
        NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_WRITE_THROUGH, NULL);
    DWORD written = 0;
    if (custody->marker != INVALID_HANDLE_VALUE && quarterdeck_private_handle(custody->marker) &&
        WriteFile(custody->marker, &marker, sizeof(marker), &written, NULL) && written == sizeof(marker) &&
        FlushFileBuffers(custody->marker)) {
#ifdef QUARTERDECK_ADMISSION_TEST
        test_crash_at_publication(L"before");
#endif
        custody->watcher = start_watcher(custody->job, custody->marker, custody->drained);
    }
    /* The watcher cannot remove the file while we publish it or prepare to
     * assign the bootstrap: fallback waits for our exact process to exit. */
    if (custody->watcher && publish_marker(custody->marker, path)) {
#ifdef QUARTERDECK_ADMISSION_TEST
        test_crash_at_publication(L"after");
#endif
        if (AssignProcessToJobObject(custody->job, GetCurrentProcess())) return 1;
    }
    if (custody->watcher) CloseHandle(custody->watcher);
    if (custody->marker != INVALID_HANDLE_VALUE) {
        remove_marker(custody->marker); /* no host instruction has run */
        CloseHandle(custody->marker);
    }
    CloseHandle(custody->drained);
    CloseHandle(custody->job);
    return 0;
}

int quarterdeck_end_launch(QuarterdeckLaunchCustody *custody) {
    /* The launcher is still in the job; every other member must have exited.
     * Retire the backup before reporting success or releasing shared admission.
     * A stuck watcher still holds the delete-pending marker until it exits. */
    int retired = wait_for_job(custody->job, 1) && remove_marker(custody->marker) &&
        SetEvent(custody->drained) && WaitForSingleObject(custody->watcher, 2000) == WAIT_OBJECT_0;
    CloseHandle(custody->marker);
    CloseHandle(custody->job);
    CloseHandle(custody->drained);
    CloseHandle(custody->watcher);
    return retired;
}
