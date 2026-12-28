/* The stable dispatcher understands one fixed-size ASCII wire format. Paths
 * are derived locally, never read from JSON or discovered by directory scan. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>
#include "windows-installation-admission.h"

/* Keep the protocol identifiable without executing a candidate image. */
__declspec(dllexport) const char quarterdeck_windows_selector_protocol[] = "Quarterdeck-Windows-Selector-v3";
/* Earlier v3 images parse the same record but do not forward its digest to the host. */
__declspec(dllexport) const char quarterdeck_windows_selector_forwarding[] = "Quarterdeck-Windows-Forward-Selector-SHA256-v1";

typedef struct { BYTE receipt[32], dispatcher[32], host[32]; } SelectionDigests;

static int hex_digit(unsigned value) {
    if (value >= '0' && value <= '9') return (int)(value - '0');
    if (value >= 'a' && value <= 'f') return (int)(value - 'a' + 10);
    return -1;
}

int quarterdeck_valid_install_id(const wchar_t *id, size_t length) {
    if (length != INSTALL_ID_LENGTH || id[14] != L'4' ||
        (id[19] != L'8' && id[19] != L'9' && id[19] != L'a' && id[19] != L'b')) return 0;
    for (size_t i = 0; i < length; ++i) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (id[i] != L'-') return 0;
        } else if (hex_digit(id[i]) < 0) return 0;
    }
    return 1;
}

int quarterdeck_canonical_lock(const wchar_t *admission, const wchar_t *candidate) {
    const wchar_t *slash = wcsrchr(admission, L'\\');
    if (!slash) return 0;
    int parent = (int)(slash + 1 - admission);
    if (wcslen(candidate) < (size_t)parent ||
        CompareStringOrdinal(admission, parent, candidate, parent, TRUE) != CSTR_EQUAL) return 0;
    const wchar_t *name = candidate + parent;
    if (!wcscmp(name, L"admission.lock")) return 1;
    const size_t prefix = ARRAYSIZE(L"generation-") - 1;
    return wcslen(name) == prefix + INSTALL_ID_LENGTH + ARRAYSIZE(L".lock") - 1 &&
        !wcsncmp(name, L"generation-", prefix) && !wcscmp(name + prefix + INSTALL_ID_LENGTH, L".lock") &&
        quarterdeck_valid_install_id(name + prefix, INSTALL_ID_LENGTH);
}

static int consume(const BYTE **cursor, const BYTE *end, const char *literal) {
    size_t size = strlen(literal);
    if ((size_t)(end - *cursor) < size || memcmp(*cursor, literal, size)) return 0;
    *cursor += size;
    return 1;
}

static int read_digest(const BYTE **cursor, const BYTE *end, BYTE digest[32]) {
    if (end - *cursor < 64) return 0;
    const BYTE *hex = *cursor;
    for (unsigned i = 0; i < 32; ++i) {
        int high = hex_digit(hex[2 * i]), low = hex_digit(hex[2 * i + 1]);
        if (high < 0 || low < 0) return 0;
        digest[i] = (BYTE)((high << 4) | low);
    }
    *cursor += 64;
    return 1;
}

static int read_selection(const wchar_t *path, QuarterdeckSelectedHost *selected, SelectionDigests *digests) {
    HANDLE file = quarterdeck_open_regular_file(path, 1);
    if (file == INVALID_HANDLE_VALUE) return 0;
    BYTE bytes[512];
    DWORD size = 0;
    BOOL ok = ReadFile(file, bytes, sizeof(bytes), &size, NULL);
    CloseHandle(file);
    if (!ok || size == sizeof(bytes)) return 0;
    /* Pin the same bytes we parse. A second open could see a new receipt under the same ID. */
    BYTE digest[32];
    if (!BCRYPT_SUCCESS(BCryptHash(BCRYPT_SHA256_ALG_HANDLE, NULL, 0, bytes, size, digest, sizeof(digest)))) return 0;
    static const wchar_t hex[] = L"0123456789abcdef";
    for (unsigned i = 0; i < sizeof(digest); ++i) {
        selected->selector_sha256[2 * i] = hex[digest[i] >> 4];
        selected->selector_sha256[2 * i + 1] = hex[digest[i] & 15];
    }
    selected->selector_sha256[2 * sizeof(digest)] = L'\0';
    wchar_t *id = selected->id;
    const BYTE *cursor = bytes, *end = bytes + size;
    if (!consume(&cursor, end, "{\n\t\"schemaVersion\": 3,\n\t\"installId\": \"") || end - cursor < INSTALL_ID_LENGTH) return 0;
    for (unsigned i = 0; i < INSTALL_ID_LENGTH; ++i) id[i] = *cursor++;
    id[INSTALL_ID_LENGTH] = L'\0';
    return quarterdeck_valid_install_id(id, INSTALL_ID_LENGTH) &&
        consume(&cursor, end, "\",\n\t\"receiptSha256\": \"") && read_digest(&cursor, end, digests->receipt) &&
        consume(&cursor, end, "\",\n\t\"dispatcherSha256\": \"") && read_digest(&cursor, end, digests->dispatcher) &&
        consume(&cursor, end, "\",\n\t\"hostSha256\": \"") && read_digest(&cursor, end, digests->host) &&
        consume(&cursor, end, "\"\n}\n") && cursor == end;
}

static int matches_digest(HANDLE file, const BYTE expected[32]) {
    BCRYPT_ALG_HANDLE algorithm = NULL;
    BCRYPT_HASH_HANDLE hash = NULL;
    BYTE buffer[65536], digest[32];
    int ok = BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, NULL, 0)) &&
        BCRYPT_SUCCESS(BCryptCreateHash(algorithm, &hash, NULL, 0, NULL, 0, 0));
    while (ok) {
        DWORD size = 0;
        ok = ReadFile(file, buffer, sizeof(buffer), &size, NULL);
        if (!ok || !size) break;
        ok = BCRYPT_SUCCESS(BCryptHashData(hash, buffer, size, 0));
    }
    ok = ok && BCRYPT_SUCCESS(BCryptFinishHash(hash, digest, sizeof(digest), 0)) && !memcmp(expected, digest, sizeof(digest));
    if (hash) BCryptDestroyHash(hash);
    if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
    return ok;
}

static int verify_file(const wchar_t *path, int metadata, const BYTE expected[32]) {
    HANDLE file = quarterdeck_open_regular_file(path, metadata);
    if (file == INVALID_HANDLE_VALUE) return 0;
    int ok = matches_digest(file, expected);
    CloseHandle(file);
    return ok;
}

int quarterdeck_select_host(const wchar_t *directory, const wchar_t *dispatcher, QuarterdeckSelectedHost *selected) {
    wchar_t path[PATH_CAPACITY], transaction[PATH_CAPACITY];
    SelectionDigests digests;
    const wchar_t *slash = wcsrchr(dispatcher, L'\\');
    if (!slash || swprintf_s(path, PATH_CAPACITY, L"%lstransaction.json", directory) < 0 ||
        !quarterdeck_io_path(path, transaction) || GetFileAttributesW(transaction) != INVALID_FILE_ATTRIBUTES ||
        GetLastError() != ERROR_FILE_NOT_FOUND ||
        swprintf_s(path, PATH_CAPACITY, L"%lsmanaged-installation.json", directory) < 0 ||
        !read_selection(path, selected, &digests) || !verify_file(dispatcher, 0, digests.dispatcher) ||
        swprintf_s(selected->lock, PATH_CAPACITY, L"%lsgeneration-%ls.lock", directory, selected->id) < 0 ||
        swprintf_s(selected->host, PATH_CAPACITY, L"%.*ls\\versions\\%ls\\app\\host\\Quarterdeck.exe",
            (int)(slash - dispatcher), dispatcher, selected->id) < 0 ||
        swprintf_s(path, PATH_CAPACITY, L"%lsgenerations\\%ls\\receipt.json", directory, selected->id) < 0) return 0;

    /* Acquire before opening any generation bytes. Keep the verified host open
     * without write/delete sharing through creation of the child process. */
    selected->generation = quarterdeck_open_lock(selected->lock, 0, NULL);
    if (selected->generation == INVALID_HANDLE_VALUE) return 0;
    if (verify_file(path, 1, digests.receipt)) {
        selected->image = quarterdeck_open_regular_file(selected->host, 0);
        if (selected->image != INVALID_HANDLE_VALUE) {
            if (matches_digest(selected->image, digests.host)) return 1;
            CloseHandle(selected->image);
        }
    }
    CloseHandle(selected->generation);
    return 0;
}
