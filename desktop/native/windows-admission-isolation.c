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
typedef HANDLE (__cdecl *GetOsHandle)(int);

__declspec(dllexport) napi_value __cdecl napi_register_module_v1(napi_env env, napi_value exports) {
    HMODULE image = GetModuleHandleW(NULL);
    if (!image) return exports;
    FARPROC resolve = GetProcAddress(image, "uv_get_osfhandle");
    FARPROC number = GetProcAddress(image, "napi_create_int32");
    if (!resolve || !number) return exports;
    GetOsHandle get_handle;
    CreateInt32 create_int32;
    memcpy(&get_handle, &resolve, sizeof(get_handle));
    memcpy(&create_int32, &number, sizeof(create_int32));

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
    /* Only the exact descriptor number is success. An unavailable API or any
     * ambiguous result leaves the default exports object and refuses startup. */
    napi_value result;
    return create_int32(env, fd, &result) == 0 ? result : exports;
}
