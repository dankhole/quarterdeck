#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shlobj.h>
#include <shldisp.h>
#include <exdisp.h>
#include <servprov.h>
#include <wrl/client.h>
#include <cstdio>
#include <string>

using Microsoft::WRL::ComPtr;
extern "C" int quarterdeck_private_handle(HANDLE file);
extern "C" int quarterdeck_safe_ancestors(const wchar_t *path, int protected_parent);

class ShellValue {
public:
    VARIANT value;
    explicit ShellValue(const wchar_t *text) { VariantInit(&value); value.vt=VT_BSTR; value.bstrVal=SysAllocString(text); }
    explicit ShellValue(int number) { VariantInit(&value); value.vt=VT_I4; value.lVal=number; }
    ~ShellValue() { VariantClear(&value); }
    ShellValue(const ShellValue&)=delete;
    ShellValue& operator=(const ShellValue&)=delete;
};

enum class DesktopOperation { Update, OpenTarget };

static const char *operation_label(DesktopOperation operation) {
    return operation==DesktopOperation::Update ? "Quarterdeck update window" : "Quarterdeck desktop target";
}

static int desktop_failure(DesktopOperation operation, const char *stage, HRESULT result) {
    std::fprintf(stderr,"%s: %s failed (HRESULT 0x%08lX).\n",operation_label(operation),stage,static_cast<unsigned long>(result));
    return 73;
}

static int open_from_desktop(DesktopOperation operation, const wchar_t *target,
        const wchar_t *parameters, const wchar_t *directory, int show_mode) {
    const bool update=operation==DesktopOperation::Update;
    ComPtr<IShellWindows> windows;
    HRESULT result=CoCreateInstance(CLSID_ShellWindows,nullptr,CLSCTX_LOCAL_SERVER,IID_PPV_ARGS(&windows));
    if(FAILED(result)) return desktop_failure(operation,"create ShellWindows",result);
    // For SWC_DESKTOP, Microsoft's FindDesktopFolderView example uses
    // VT_I4(CSIDL_DESKTOP) for the location and VT_EMPTY for the root. The
    // FindWindowSW reference describes the PIDL form for ordinary folders.
    // https://devblogs.microsoft.com/oldnewthing/20130318-00/?p=4933
    VARIANT empty; VariantInit(&empty);
    ShellValue desktop(CSIDL_DESKTOP);
    long window=0;
    ComPtr<IDispatch> dispatch;
    result=windows->FindWindowSW(&desktop.value,&empty,SWC_DESKTOP,&window,SWFO_NEEDDISPATCH,&dispatch);
    if(result==S_FALSE && !dispatch) {
        std::fprintf(stderr,"%s: Explorer desktop automation was not found "
            "(FindWindowSW returned S_FALSE, HRESULT 0x00000001); no %s launched.\n",
            operation_label(operation),update ? "worker" : "target");
        return 73;
    }
    if(result!=S_OK) return desktop_failure(operation,"find desktop shell window",result);
    if(!dispatch) return desktop_failure(operation,"find desktop shell window",E_UNEXPECTED);
    ComPtr<IServiceProvider> provider;
    ComPtr<IShellBrowser> browser;
    ComPtr<IShellView> view;
    ComPtr<IDispatch> background;
    ComPtr<IShellFolderViewDual> folder;
    ComPtr<IDispatch> application;
    ComPtr<IShellDispatch2> shell;
    result=dispatch.As(&provider);
    if(FAILED(result)) return desktop_failure(operation,"query desktop service provider",result);
    result=provider->QueryService(SID_STopLevelBrowser,IID_PPV_ARGS(&browser));
    if(FAILED(result)) return desktop_failure(operation,"query desktop browser service",result);
    result=browser->QueryActiveShellView(&view);
    if(FAILED(result)) return desktop_failure(operation,"query desktop shell view",result);
    result=view->GetItemObject(SVGIO_BACKGROUND,IID_PPV_ARGS(&background));
    if(FAILED(result)) return desktop_failure(operation,"get desktop folder view dispatch",result);
    result=background.As(&folder);
    if(FAILED(result)) return desktop_failure(operation,"query desktop folder view",result);
    result=folder->get_Application(&application);
    if(FAILED(result) || !application) return desktop_failure(operation,"get desktop application dispatch",result);
    result=application.As(&shell);
    if(FAILED(result)) return desktop_failure(operation,"query Explorer broker",result);
    std::wstring powershell, worker_arguments;
    if(update) {
        wchar_t system[32768];
        UINT length=GetSystemDirectoryW(system,32768);
        if(!length) return desktop_failure(operation,"get system directory",HRESULT_FROM_WIN32(GetLastError()));
        if(length>=32768) return desktop_failure(operation,"get system directory",HRESULT_FROM_WIN32(ERROR_INSUFFICIENT_BUFFER));
        powershell=std::wstring(system)+L"\\WindowsPowerShell\\v1.0\\powershell.exe";
        worker_arguments=L"-NoLogo -NoProfile -ExecutionPolicy Bypass -File \""+std::wstring(target)+L"\"";
        target=powershell.c_str();
        parameters=worker_arguments.c_str();
    }
    ShellValue executable(target), arguments(parameters), cwd(directory), verb(L"open"), show(show_mode);
    if(!executable.value.bstrVal || !arguments.value.bstrVal || !cwd.value.bstrVal || !verb.value.bstrVal)
        return desktop_failure(operation,update ? "allocate worker arguments" : "allocate target arguments",E_OUTOFMEMORY);
    // Explorer owns the new process outside the application's non-breakaway job.
    // Never set BREAKAWAY_OK on that job: Chromium/crashpad must remain covered.
    result=shell->ShellExecute(executable.value.bstrVal,arguments.value,cwd.value,verb.value,show.value);
    return result==S_OK ? 0 : desktop_failure(operation,update ? "launch PowerShell from Explorer" : "open target from Explorer",result);
}

static int delegate_to_desktop(DesktopOperation operation, const wchar_t *target,
        const wchar_t *parameters, const wchar_t *directory, int show_mode) {
    HRESULT initialized=CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED);
    if(FAILED(initialized)) return desktop_failure(operation,"initialize COM",initialized);
    int result=open_from_desktop(operation,target,parameters,directory,show_mode);
    CoUninitialize();
    return result;
}

#ifdef QUARTERDECK_ADMISSION_TEST
#pragma comment(lib, "user32.lib")

static HRESULT probe_desktop_automation() {
    // Independent control: reproduce Microsoft's ATL example (whose default
    // activation context is CLSCTX_ALL), not the product lookup or launch path.
    ComPtr<IShellWindows> windows;
    HRESULT result=CoCreateInstance(CLSID_ShellWindows,nullptr,CLSCTX_ALL,IID_PPV_ARGS(&windows));
    if(FAILED(result)) return result;
    if(!windows) return E_UNEXPECTED;
    VARIANT location, root;
    VariantInit(&location);
    VariantInit(&root);
    location.vt=VT_I4;
    location.lVal=CSIDL_DESKTOP;
    long window=0;
    ComPtr<IDispatch> dispatch;
    result=windows->FindWindowSW(&location,&root,SWC_DESKTOP,&window,SWFO_NEEDDISPATCH,&dispatch);
    if((result==S_OK && !dispatch) || (result==S_FALSE && dispatch)) return E_UNEXPECTED;
    return result;
}

extern "C" int quarterdeck_test_explorer() {
    const char *shell=GetShellWindow() ? "present" : "absent";
    HRESULT initialized=CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED);
    if(FAILED(initialized)) return desktop_failure(DesktopOperation::Update,"initialize desktop probe",initialized);
    HRESULT result=probe_desktop_automation();
    CoUninitialize();
    if(result!=S_OK && result!=S_FALSE) return desktop_failure(DesktopOperation::Update,"probe desktop automation",result);
    std::printf("%s %s\n",shell,result==S_OK ? "registered" : "not-found");
    return 0;
}
#endif

extern "C" int quarterdeck_update_window(const wchar_t *script) {
    if(!script || wcspbrk(script,L"\"\r\n") || !quarterdeck_safe_ancestors(script,1)) return 73;
    const wchar_t *name=wcsrchr(script,L'\\');
    if(!name || wcscmp(name+1,L"Update.ps1")) return 73;
    HANDLE file=CreateFileW(script,GENERIC_READ|READ_CONTROL,FILE_SHARE_READ,nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
    BY_HANDLE_FILE_INFORMATION info;
    bool valid=file!=INVALID_HANDLE_VALUE && GetFileInformationByHandle(file,&info) && info.nNumberOfLinks==1 &&
        !(info.dwFileAttributes&(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT)) &&
        info.nFileSizeHigh==0 && info.nFileSizeLow<=16384 && quarterdeck_private_handle(file);
    if(file!=INVALID_HANDLE_VALUE) CloseHandle(file);
    if(!valid) return 73;
#ifdef QUARTERDECK_ADMISSION_TEST
    const int show_mode=SW_HIDE;
#else
    const int show_mode=SW_SHOWNORMAL;
#endif
    return delegate_to_desktop(DesktopOperation::Update,script,L"",L"",show_mode);
}

static bool path_separator(wchar_t c) { return c==L'\\' || c==L'/'; }

static bool absolute_shell_path(const std::wstring& path) {
    if(path.size()<3) return false;
    bool drive=(path[0]>=L'A' && path[0]<=L'Z') || (path[0]>=L'a' && path[0]<=L'z');
    if(drive && path[1]==L':' && path_separator(path[2])) return true;
    if(!path_separator(path[0]) || !path_separator(path[1])) return false;
    // Ordinary UNC requires both a server and a share, not a Win32 device prefix.
    auto server_end=path.find_first_of(L"\\/",2);
    if(server_end==path.npos || server_end==2 || server_end+1==path.size()) return false;
    auto server=path.substr(2,server_end-2);
    auto share=path.substr(server_end+1);
    share=share.substr(0,share.find_first_of(L"\\/"));
    return server!=L"." && server!=L".." && server!=L"?" && !share.empty() && share!=L"." && share!=L"..";
}

static bool supported_shell_url(const wchar_t *text) {
    // Electron supplies a typed URL. Narrow the native surface to these schemes;
    // do not let Explorer interpret malformed web URLs as paths or other schemes.
    std::wstring url(text);
    if(url.find_first_of(L"\\ \t")!=url.npos) return false;
    if(!_wcsnicmp(text,L"mailto:",7)) return true;
    size_t authority_start;
    if(!_wcsnicmp(text,L"https://",8)) authority_start=8;
    else if(!_wcsnicmp(text,L"http://",7)) authority_start=7;
    else return false;
    auto authority=url.substr(authority_start);
    authority=authority.substr(0,authority.find_first_of(L"/?#"));
    return !authority.empty() && authority.front()!=L':' && authority.find(L'@')==authority.npos;
}

extern "C" int quarterdeck_open_desktop_target(const wchar_t *target, const wchar_t *parameters, const wchar_t *directory) {
    constexpr size_t command_limit=32767; // Windows process command line, including terminator.
    size_t target_length=wcsnlen(target,command_limit);
    size_t parameters_length=wcsnlen(parameters,command_limit);
    size_t directory_length=wcsnlen(directory,command_limit);
    if(!target_length || target_length+parameters_length+directory_length>=command_limit ||
        wcspbrk(target,L"\"\r\n") || wcspbrk(parameters,L"\r\n") || wcspbrk(directory,L"\"\r\n") ||
        (*directory && !absolute_shell_path(directory)) ||
        (!absolute_shell_path(target) && (*parameters || *directory || !supported_shell_url(target)))) {
        std::fputs("Quarterdeck desktop target: invalid open arguments.\n",stderr);
        return 73;
    }
    return delegate_to_desktop(DesktopOperation::OpenTarget,target,parameters,directory,SW_SHOWNORMAL);
}
