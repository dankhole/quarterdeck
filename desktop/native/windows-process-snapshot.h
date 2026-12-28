#pragma once

#include <stddef.h>

/* Process-only exit codes shared with windows-native-process-snapshot.ts. */
enum {
    QUARTERDECK_PROCESS_FAILURE = 73,
    QUARTERDECK_INVALID_SNAPSHOT = 78,
    QUARTERDECK_OBSERVER_MISSING = 79,
    QUARTERDECK_TARGET_CHANGED = 80
};

/* Strictly metadata-only: no target process handles are opened. */
int quarterdeck_process_snapshot(void);
/* One exact target from an owned snapshot; never a subtree or executable name. */
int quarterdeck_terminate_process(const wchar_t *pid, const wchar_t *creation_ticks);
