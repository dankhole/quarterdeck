#pragma once
#include <windows.h>

typedef struct {
    HANDLE job;
    HANDLE marker;
    HANDLE watcher;
} QuarterdeckLaunchCustody;

typedef enum {
    QUARTERDECK_LAUNCHES_DRAINED,
    QUARTERDECK_LAUNCHES_DRAINING,
    QUARTERDECK_LAUNCHES_UNCONFIRMED,
    QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE
} QuarterdeckLaunchDrain;

int quarterdeck_private_handle(HANDLE file);
QuarterdeckLaunchDrain quarterdeck_launches_drained(const wchar_t *lock);
int quarterdeck_watch_launch(const wchar_t *launcher, const wchar_t *job, const wchar_t *marker);
int quarterdeck_begin_launch(const wchar_t *lock, QuarterdeckLaunchCustody *custody);
int quarterdeck_end_launch(QuarterdeckLaunchCustody *custody);
