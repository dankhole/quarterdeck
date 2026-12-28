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
#include "windows-installation-admission.h"
#include "windows-launch-custody.h"

/* SystemBootEnvironmentInformation's ABI is documented by the phnt project:
 * https://github.com/winsiderss/systeminformer/blob/master/phnt/include/ntexapi.h
 * Windows SDK winternl.h omits this class. Resolve it only from loaded ntdll;
 * an unavailable/changed ABI refuses admission, never falls back to wall time. */
typedef struct { GUID identifier; ULONG firmware; ULONGLONG flags; } BootEnvironment;
typedef LONG (NTAPI *QuerySystemInformation)(ULONG, PVOID, ULONG, PULONG);
typedef char BootEnvironmentMustBe32Bytes[sizeof(BootEnvironment) == 32 ? 1 : -1];
typedef struct { BYTE magic[8]; GUID boot; } LegacyMarker;
/* A v1 prefix with a complete witness means the first observation of a legacy
 * launch, not its creation. A torn append or a damaged field fails closed. */
typedef struct { LegacyMarker prefix; LONGLONG birth; LONGLONG inverse; GUID boot_copy; } LaunchMarker;
typedef char MarkerSizeCheck[sizeof(LegacyMarker) == 24 && sizeof(LaunchMarker) == 56 ? 1 : -1];
static const BYTE marker_magic[8] = { 'Q', 'D', 'L', 'A', 'U', 'N', 'C', 2 };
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

/* The loader GUID can repeat across cold boots. The kernel System process
 * cannot exit while a user process survives. Its raw CreateTime is fixed at
 * creation, unlike a timestamp inferred from the current clock and uptime.
 * SYSTEM_PROCESS_INFORMATION prefix on x64/ARM64, mirrored in runtime-boot-identity.ts. */
typedef struct {
    ULONG next;
    BYTE reserved[28];
    LONGLONG created;
    BYTE padding[40];
    ULONG_PTR pid, parent;
    ULONG handles, session;
} ProcessPrefix;
typedef char ProcessPrefixSizeCheck[sizeof(ProcessPrefix) == 104 ? 1 : -1];

static LONGLONG system_birth(void) {
#ifdef QUARTERDECK_ADMISSION_TEST
    wchar_t simulate[8];
    if (GetEnvironmentVariableW(L"QUARTERDECK_TEST_OTHER_BOOT", simulate, ARRAYSIZE(simulate)) == 1 &&
        simulate[0] == L'1') return 1;
#endif
    HMODULE module = GetModuleHandleW(L"ntdll.dll");
    union { FARPROC raw; QuerySystemInformation query; } function;
    function.raw = module ? GetProcAddress(module, "NtQuerySystemInformation") : NULL;
    if (!function.raw) return 0;
    for (ULONG size = 1024 * 1024; size <= 64 * 1024 * 1024; size *= 2) {
        BYTE *data = HeapAlloc(GetProcessHeap(), 0, size);
        if (!data) return 0;
        ULONG length = 0;
        LONG status = function.query(5, data, size, &length);
        LONGLONG birth = 0;
        if (status == 0 && length <= size) {
            for (ULONG offset = 0; length - offset >= sizeof(ProcessPrefix);) {
                const ProcessPrefix *row = (const ProcessPrefix *)(data + offset);
                if (row->next && (row->next < sizeof(*row) || row->next > length - offset || row->next % 8)) break;
                if (row->pid == 4) {
                    if (!row->parent && !row->session && row->created > 0) birth = row->created;
                    break;
                }
                if (!row->next) break;
                offset += row->next;
            }
        }
        HeapFree(GetProcessHeap(), 0, data);
        if ((ULONG)status != 0xc0000004UL) return birth; /* STATUS_INFO_LENGTH_MISMATCH */
    }
    return 0;
}

static void set_witness(LaunchMarker *marker, LONGLONG birth) {
    marker->birth = birth;
    marker->inverse = ~birth;
    marker->boot_copy = marker->prefix.boot;
}

static int read_marker(HANDLE file, LaunchMarker *marker) {
    BY_HANDLE_FILE_INFORMATION info;
    LARGE_INTEGER start = {0};
    DWORD read = 0;
    memset(marker, 0, sizeof(*marker));
    if (GetFileType(file) != FILE_TYPE_DISK || !GetFileInformationByHandle(file, &info) ||
        info.nNumberOfLinks != 1 || (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) ||
        info.nFileSizeHigh || (info.nFileSizeLow != sizeof(*marker) && info.nFileSizeLow != sizeof(LegacyMarker)) ||
        !quarterdeck_private_handle(file) || !SetFilePointerEx(file, start, NULL, FILE_BEGIN) ||
        !ReadFile(file, marker, sizeof(*marker), &read, NULL) || read != info.nFileSizeLow ||
        memcmp(marker->prefix.magic, marker_magic, 7) || !memcmp(&marker->prefix.boot, &zero_guid, sizeof(zero_guid))) return 0;
    BYTE version = marker->prefix.magic[7];
    if (read == sizeof(LegacyMarker)) return version == 1;
    return (version == 1 || version == 2) && marker->birth > 0 && marker->inverse == ~marker->birth &&
        !memcmp(&marker->boot_copy, &marker->prefix.boot, sizeof(GUID));
}

/* Exclusive mutation admission and an unshared marker handle rule out a
 * concurrent launcher or watcher. Preserve every byte of the original record.
 * Only a later, different System process can clear this observation. */
static int observe_legacy(HANDLE file, LaunchMarker *marker, LONGLONG birth) {
    set_witness(marker, birth);
    DWORD written = 0;
    const DWORD size = sizeof(*marker) - sizeof(LegacyMarker);
    return WriteFile(file, (BYTE *)marker + sizeof(LegacyMarker), size, &written, NULL) &&
        written == size && FlushFileBuffers(file);
}

static int remove_marker(HANDLE file) {
    FILE_DISPOSITION_INFO disposition = {TRUE};
    return SetFileInformationByHandle(file, FileDispositionInfo, &disposition, sizeof(disposition));
}

/* Use extended paths for both the wildcard and each result. A short lock (or
 * even a short wildcard) can still have launch evidence beyond MAX_PATH. */
QuarterdeckLaunchDrain quarterdeck_launches_drained(const wchar_t *lock) {
    wchar_t extended[PATH_CAPACITY], pattern[PATH_CAPACITY], path[PATH_CAPACITY];
    if (!quarterdeck_io_path(lock, extended) ||
        _snwprintf_s(pattern, ARRAYSIZE(pattern), _TRUNCATE, L"%ls.launch-*", extended) < 0)
        return QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
    WIN32_FIND_DATAW entry;
    HANDLE search = FindFirstFileW(pattern, &entry);
    if (search == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND ?
        QUARTERDECK_LAUNCHES_DRAINED : QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
    LONGLONG birth = system_birth();
    if (!birth) { FindClose(search); return QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE; }
    QuarterdeckLaunchDrain result = QUARTERDECK_LAUNCHES_DRAINED;
    int unconfirmed = 0;
    unsigned count = 0;
    const wchar_t *slash = wcsrchr(extended, L'\\');
    do {
        if (!slash || ++count > 128 ||
            _snwprintf_s(path, ARRAYSIZE(path), _TRUNCATE, L"%.*ls\\%ls",
                (int)(slash - extended), extended, entry.cFileName) < 0) {
            result = QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
            break;
        }
        HANDLE file = CreateFileW(path, GENERIC_READ | GENERIC_WRITE | DELETE | READ_CONTROL, 0, NULL, OPEN_EXISTING,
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
        else if (!marker.birth && !observe_legacy(file, &marker, birth)) result = QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
        else if (marker.birth == birth) unconfirmed = 1;
        else if (!remove_marker(file)) result = QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
        CloseHandle(file);
        if (result != QUARTERDECK_LAUNCHES_DRAINED) break;
    } while (FindNextFileW(search, &entry));
    if (result == QUARTERDECK_LAUNCHES_DRAINED && GetLastError() != ERROR_NO_MORE_FILES)
        result = QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE;
    FindClose(search);
    return result == QUARTERDECK_LAUNCHES_DRAINED && unconfirmed ? QUARTERDECK_LAUNCHES_UNCONFIRMED : result;
}

#define BLOCKER_MARKER_LIMIT 16
#define BLOCKER_PID_LIMIT 16
#define JOB_PID_CAPACITY 64

/* Display hints only. Never emit paths or trust image names for drain, ownership or signalling. */
static unsigned blocker_hint(HANDLE process) {
    wchar_t path[32768];
    DWORD capacity = ARRAYSIZE(path);
    if (!QueryFullProcessImageNameW(process, 0, path, &capacity)) return 0;
    const wchar_t *name = wcsrchr(path, L'\\');
    if (!name) return 0;
    ++name;
    if (!_wcsicmp(name, L"firefox.exe") || !_wcsicmp(name, L"chrome.exe") ||
        !_wcsicmp(name, L"msedge.exe") || !_wcsicmp(name, L"brave.exe")) return 1;
    if (!_wcsicmp(name, L"vctip.exe")) return 2;
    if (!_wcsicmp(name, L"Code.exe") || !_wcsicmp(name, L"devenv.exe") ||
        !_wcsicmp(name, L"Cursor.exe")) return 4;
    return 0;
}

/* Job names are only lookup hints from matching filenames. Only report PIDs
 * enumerated by Windows and still confirmed in that exact job at inspection. */
static BOOL collect_job_pids(HANDLE job, DWORD *pids, unsigned *count, unsigned *hints) {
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
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        BOOL member = FALSE;
        if (process && IsProcessInJob(process, job, &member) && member) {
            *hints |= blocker_hint(process);
            if (*count < BLOCKER_PID_LIMIT) pids[(*count)++] = pid;
            else complete = FALSE;
        } else complete = FALSE;
        if (process) CloseHandle(process);
    }
    return complete;
}

void quarterdeck_report_launch_blockers(const wchar_t *lock) {
    DWORD pids[BLOCKER_PID_LIMIT];
    unsigned count = 0, scanned = 0, hints = 0;
    BOOL incomplete = TRUE;
    wchar_t extended[PATH_CAPACITY], pattern[PATH_CAPACITY];
    const wchar_t *slash = wcsrchr(lock, L'\\');
    size_t base = slash ? wcslen(slash + 1) : 0;
    size_t suffix = ARRAYSIZE(L".launch-") - 1;
    size_t prefix = base + suffix;
    if (base && quarterdeck_checked_path(lock, 1, extended) &&
        _snwprintf_s(pattern, ARRAYSIZE(pattern), _TRUNCATE, L"%ls.launch-*", extended) >= 0) {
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
                if (!job || !collect_job_pids(job, pids, &count, &hints)) incomplete = TRUE;
                if (job) CloseHandle(job);
            } while (FindNextFileW(search, &entry));
            if (GetLastError() != ERROR_NO_MORE_FILES) incomplete = TRUE;
            FindClose(search);
        }
    }
    printf("{\"blockers\":{\"pids\":[");
    for (unsigned i = 0; i < count; ++i) printf("%s%lu", i ? "," : "", pids[i]);
    printf("],\"incomplete\":%s", incomplete ? "true" : "false");
    if (hints) printf(",\"hints\":%u", hints);
    printf("}}\n");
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
    const wchar_t *drained_value, const wchar_t *ready_value) {
    HANDLE launcher = inherited_handle(launcher_value), job = inherited_handle(job_value), marker = inherited_handle(marker_value);
    HANDLE drained = inherited_handle(drained_value), ready = inherited_handle(ready_value);
    if (!launcher || !job || !marker || !drained || !ready) return 73;
    /* Best effort: let the launcher drain first, without delaying Windows shutdown. */
    (void)SetProcessShutdownParameters(0x100, SHUTDOWN_NORETRY);
    HANDLE signals[] = {drained, launcher};
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
    LaunchMarker staged;
    if (WaitForMultipleObjects(ARRAYSIZE(signals), signals, FALSE, 0) != WAIT_TIMEOUT ||
        !QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), NULL) ||
        accounting.ActiveProcesses != 0 || !read_marker(marker, &staged)) return 73;
#if defined(QUARTERDECK_ADMISSION_TEST) || defined(QUARTERDECK_ADMISSION_LAB_PROFILE)
    wchar_t fault[16];
    DWORD length = GetEnvironmentVariableW(L"QUARTERDECK_TEST_WATCHER", fault, ARRAYSIZE(fault));
    if (length && length < ARRAYSIZE(fault)) {
        if (!wcscmp(fault, L"exit")) return 73;
        if (!wcscmp(fault, L"stall")) {
            WaitForSingleObject(launcher, INFINITE);
            /* Stay mapped beyond the launcher's timeout and one mutation probe. */
            Sleep(4000);
            return 73;
        }
    }
#endif
    if (!SetEvent(ready)) return 73;
    CloseHandle(ready);
    DWORD signal = WaitForMultipleObjects(ARRAYSIZE(signals), signals, FALSE, INFINITE);
    if (signal == WAIT_OBJECT_0) return 0; /* Primary proved drain and marked the file for deletion. */
    if (signal != WAIT_OBJECT_0 + 1) return 73;
#if defined(QUARTERDECK_ADMISSION_TEST) || defined(QUARTERDECK_ADMISSION_LAB_PROFILE)
    if (length && length < ARRAYSIZE(fault) && !wcscmp(fault, L"abandon")) return 73;
#endif
    /* The exact launcher can no longer assign processes. Job accounting may
     * retain exited processes whose handles are still open, including ours. */
    CloseHandle(launcher);
    if (!wait_for_job(job, 0)) return 73;
    LaunchMarker evidence;
    return read_marker(marker, &evidence) && !memcmp(&evidence, &staged, sizeof(evidence)) &&
        remove_marker(marker) ? 0 : 73;
}

/* The backup uses a distinct stable image name so closing Quarterdeck.exe
 * by name cannot also retire it. Verify identical bytes and deny writes and
 * deletion through process creation. Never follow the selected payload. */
static int same_image(HANDLE launcher, HANDLE watcher) {
    BYTE a[16384], b[16384];
    for (;;) {
        DWORD left, right;
        if (!ReadFile(launcher, a, sizeof(a), &left, NULL) || !ReadFile(watcher, b, sizeof(b), &right, NULL) ||
            left != right || memcmp(a, b, left)) return 0;
        if (!left) return 1;
    }
}

static HANDLE open_watcher_image(wchar_t *path, DWORD capacity) {
    wchar_t launcher[32768];
    DWORD length = GetModuleFileNameW(NULL, launcher, ARRAYSIZE(launcher));
    if (!length || length >= ARRAYSIZE(launcher)) return INVALID_HANDLE_VALUE;
    const wchar_t *slash = wcsrchr(launcher, L'\\');
#ifdef QUARTERDECK_ADMISSION_TEST
    const wchar_t *relative = L"host\\resources\\runtime\\installation-admission.exe";
#else
    const wchar_t *relative = L"Quarterdeck-watch.exe";
#endif
    if (!slash || swprintf_s(path, capacity, L"%.*ls\\%ls", (int)(slash - launcher), launcher, relative) < 0)
        return INVALID_HANDLE_VALUE;
    HANDLE self = quarterdeck_open_regular_file(launcher, 0);
    if (self == INVALID_HANDLE_VALUE) return INVALID_HANDLE_VALUE;
    HANDLE image = quarterdeck_open_regular_file(path, 0);
    if (image != INVALID_HANDLE_VALUE && !same_image(self, image)) {
        CloseHandle(image);
        image = INVALID_HANDLE_VALUE;
    }
    CloseHandle(self);
    return image;
}

static HANDLE start_watcher(HANDLE job, HANDLE marker, HANDLE drained, HANDLE generation) {
    wchar_t executable[32768], command[160];

    HANDLE self = GetCurrentProcess();
    HANDLE inherited[6] = {0};
    HANDLE watcher = NULL;
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &bytes);
    LPPROC_THREAD_ATTRIBUTE_LIST attributes = bytes ? HeapAlloc(GetProcessHeap(), 0, bytes) : NULL;
    if (!attributes) return NULL;
    HANDLE ready = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (ready && InitializeProcThreadAttributeList(attributes, 1, 0, &bytes)) {
        if (DuplicateHandle(self, self, self, &inherited[0], SYNCHRONIZE, TRUE, 0) &&
            DuplicateHandle(self, job, self, &inherited[1], JOB_OBJECT_QUERY, TRUE, 0) &&
            DuplicateHandle(self, marker, self, &inherited[2], GENERIC_READ | DELETE | READ_CONTROL, TRUE, 0) &&
            DuplicateHandle(self, drained, self, &inherited[3], SYNCHRONIZE, TRUE, 0) &&
            DuplicateHandle(self, ready, self, &inherited[4], EVENT_MODIFY_STATE, TRUE, 0) &&
            DuplicateHandle(self, generation, self, &inherited[5], SYNCHRONIZE, TRUE, 0) &&
            UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherited, sizeof(inherited), NULL, NULL) &&
            swprintf_s(command, ARRAYSIZE(command), L"Quarterdeck-watch.exe --quarterdeck-watch-launch %llx %llx %llx %llx %llx",
                (unsigned long long)(uintptr_t)inherited[0], (unsigned long long)(uintptr_t)inherited[1],
                (unsigned long long)(uintptr_t)inherited[2], (unsigned long long)(uintptr_t)inherited[3],
                (unsigned long long)(uintptr_t)inherited[4]) > 0) {
            STARTUPINFOEXW startup = {0};
            startup.StartupInfo.cb = sizeof(startup);
            startup.lpAttributeList = attributes;
            PROCESS_INFORMATION process = {0};
            /* The explicit allowlist includes generation protection even on a
             * startup timeout, never the selector gate, console, stdio or IPC. */
            HANDLE image = open_watcher_image(executable, ARRAYSIZE(executable));
            BOOL started = image != INVALID_HANDLE_VALUE && CreateProcessW(executable, command, NULL, NULL, TRUE,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, NULL, NULL, &startup.StartupInfo, &process);
            if (image != INVALID_HANDLE_VALUE) CloseHandle(image);
            if (started) {
                CloseHandle(process.hThread);
                /* Prefer exit if both are signalled. On timeout, refuse publication;
                 * even a delayed watcher will observe the launcher exiting. */
                HANDLE startup_signals[] = {process.hProcess, ready};
                if (WaitForMultipleObjects(ARRAYSIZE(startup_signals), startup_signals, FALSE, 5000) == WAIT_OBJECT_0 + 1)
                    watcher = process.hProcess;
                else CloseHandle(process.hProcess);
            }
        }
        DeleteProcThreadAttributeList(attributes);
    }
    for (unsigned i = 0; i < ARRAYSIZE(inherited); ++i) if (inherited[i]) CloseHandle(inherited[i]);
    if (ready) CloseHandle(ready);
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

int quarterdeck_begin_launch(const wchar_t *lock, HANDLE generation, QuarterdeckLaunchCustody *custody) {
    LaunchMarker marker;
    GUID launch;
    wchar_t identifier[40], extended[PATH_CAPACITY], path[PATH_CAPACITY], staging[PATH_CAPACITY], job_name[96];
    memset(custody, 0, sizeof(*custody));
    memcpy(marker.prefix.magic, marker_magic, sizeof(marker_magic));
    if (!boot_identifier(&marker.prefix.boot)) return 0;
    set_witness(&marker, system_birth());
    if (!marker.birth || FAILED(CoCreateGuid(&launch)) ||
        !StringFromGUID2(&launch, identifier, ARRAYSIZE(identifier)) ||
        !quarterdeck_io_path(lock, extended) ||
        _snwprintf_s(path, ARRAYSIZE(path), _TRUNCATE, L"%ls.launch-%ls", extended, identifier) < 0 ||
        _snwprintf_s(staging, ARRAYSIZE(staging), _TRUNCATE, L"%ls.pending-launch-%ls", extended, identifier) < 0 ||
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
        custody->watcher = start_watcher(custody->job, custody->marker, custody->drained, generation);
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
     * Retire the backup before reporting success or releasing the generation.
     * A stuck watcher still holds the delete-pending marker until it exits. */
    int retired = wait_for_job(custody->job, 1) && remove_marker(custody->marker) &&
        SetEvent(custody->drained) && WaitForSingleObject(custody->watcher, 2000) == WAIT_OBJECT_0;
    CloseHandle(custody->marker);
    CloseHandle(custody->job);
    CloseHandle(custody->drained);
    CloseHandle(custody->watcher);
    return retired;
}
