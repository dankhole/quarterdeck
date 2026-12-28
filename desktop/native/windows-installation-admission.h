#pragma once
#include <windows.h>

#ifdef __cplusplus
extern "C" {
#endif

#define PATH_CAPACITY 32768
#define INSTALL_ID_LENGTH 36

int quarterdeck_private_handle(HANDLE file);
int quarterdeck_safe_ancestors(const wchar_t *path, int protected_parent);
/* Only for Win32 I/O. Admission arguments, inherited paths and handle identity stay in DOS form. */
int quarterdeck_io_path(const wchar_t *path, wchar_t extended[PATH_CAPACITY]);
int quarterdeck_checked_path(const wchar_t *path, int protected_parent, wchar_t extended[PATH_CAPACITY]);
HANDLE quarterdeck_open_lock(const wchar_t *path, int exclusive, int *busy);
HANDLE quarterdeck_open_regular_file(const wchar_t *path, int metadata);

int quarterdeck_valid_install_id(const wchar_t *id, size_t length);
int quarterdeck_canonical_lock(const wchar_t *admission, const wchar_t *candidate);

typedef struct {
    wchar_t id[INSTALL_ID_LENGTH + 1];
    wchar_t selector_sha256[65];
    wchar_t lock[PATH_CAPACITY];
    wchar_t host[PATH_CAPACITY];
    HANDLE generation;
    HANDLE image;
} QuarterdeckSelectedHost;

/* Called only under shared admission. The caller owns both returned handles. */
int quarterdeck_select_host(const wchar_t *directory, const wchar_t *dispatcher, QuarterdeckSelectedHost *selected);

#ifdef __cplusplus
}
#endif
