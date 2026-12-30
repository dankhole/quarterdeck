/* A CRT descriptor explicitly inherited from the bootstrap can still be an
 * inheritable Win32 HANDLE. libuv's stdio list does not suppress unrelated
 * inheritable handles. Clear that bit in the receiving process, not in a
 * sibling or a parent. An explicit fd 4 handoff still makes its own duplicate. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <string.h>
#include <wchar.h>

/* Resolve just the public Node-API v1 and libuv entry points from the current
 * host. Electron and the bundled node.exe need not use the same CRT or ABI.
 * Never resolve another DLL, guess a HANDLE from its fd, or open a new lock. */
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef int (__cdecl *CreateInt32)(napi_env, int32_t, napi_value *);
typedef int (__cdecl *SetNamedProperty)(napi_env, napi_value, const char *, napi_value);
typedef HANDLE (__cdecl *GetOsHandle)(int);

/* Ask Windows to give the desktop's window and draft preflight a turn before
 * ordinary application shutdown, and the consoleless IPC helper a later turn.
 * Shutdown priority is not a barrier that can guarantee either stays alive. */
static DWORD configure_shutdown_order(int fd) {
    DWORD requested = fd == 198 ? 0x300 : 0x180;
    DWORD requested_flags = fd == 4 ? SHUTDOWN_NORETRY : 0;
    DWORD level = 0, flags = 0;
    if (!SetProcessShutdownParameters(requested, requested_flags) ||
        !GetProcessShutdownParameters(&level, &flags) || level != requested ||
        (flags & SHUTDOWN_NORETRY) != requested_flags) return 0;
    return level;
}

__declspec(dllexport) napi_value __cdecl napi_register_module_v1(napi_env env, napi_value exports) {
    HMODULE image = GetModuleHandleW(NULL);
    if (!image) return exports;
    FARPROC resolve = GetProcAddress(image, "uv_get_osfhandle");
    FARPROC number = GetProcAddress(image, "napi_create_int32");
    FARPROC property = GetProcAddress(image, "napi_set_named_property");
    if (!resolve || !number || !property) return exports;
    GetOsHandle get_handle;
    CreateInt32 create_int32;
    SetNamedProperty set_named_property;
    memcpy(&get_handle, &resolve, sizeof(get_handle));
    memcpy(&create_int32, &number, sizeof(create_int32));
    memcpy(&set_named_property, &property, sizeof(set_named_property));

    wchar_t value[4];
    DWORD length = GetEnvironmentVariableW(L"QUARTERDECK_INSTALLATION_LOCK_FD", value, ARRAYSIZE(value));
    if (!length || length >= ARRAYSIZE(value)) return exports;
    int fd = !wcscmp(value, L"198") ? 198 : !wcscmp(value, L"4") ? 4 : -1;
    if (fd < 0) return exports;
    HANDLE file = get_handle(fd);
    DWORD flags = 0;
    if (!file || file == INVALID_HANDLE_VALUE || GetFileType(file) != FILE_TYPE_DISK ||
        !SetHandleInformation(file, HANDLE_FLAG_INHERIT, 0) || !GetHandleInformation(file, &flags) ||
        (flags & HANDLE_FLAG_INHERIT)) return exports;
    /* Publish the exact isolated fd before attempting optional diagnostics. */
    napi_value isolated;
    if (create_int32(env, fd, &isolated) != 0 ||
        set_named_property(env, exports, "isolatedFd", isolated) != 0) return exports;

    /* Report the verified OS level (zero if either level or NORETRY disagrees). */
    napi_value level;
    if (create_int32(env, (int32_t)configure_shutdown_order(fd), &level) == 0)
        (void)set_named_property(env, exports, "shutdownLevel", level);
    return exports;
}
