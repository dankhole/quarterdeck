#pragma once
#include <windows.h>

typedef struct {
    HANDLE job;
    HANDLE marker;
    HANDLE watcher;
    HANDLE drained;
} QuarterdeckLaunchCustody;

typedef enum {
    QUARTERDECK_LAUNCHES_DRAINED,
    QUARTERDECK_LAUNCHES_DRAINING,
    QUARTERDECK_LAUNCHES_UNCONFIRMED,
    QUARTERDECK_LAUNCH_EVIDENCE_UNREADABLE
} QuarterdeckLaunchDrain;

/* Bounded PIDs and fixed category hints; never evidence of admission or drain. */
void quarterdeck_report_launch_blockers(const wchar_t *lock);
QuarterdeckLaunchDrain quarterdeck_launches_drained(const wchar_t *lock);
int quarterdeck_watch_launch(const wchar_t *launcher, const wchar_t *job, const wchar_t *marker,
    const wchar_t *drained, const wchar_t *ready);
/* The caller retains the generation lock through end_launch; the watcher
 * gets its own duplicate. Neither monitor needs the active-use gate to drain. */
int quarterdeck_begin_launch(const wchar_t *lock, HANDLE generation, QuarterdeckLaunchCustody *custody);
int quarterdeck_end_launch(QuarterdeckLaunchCustody *custody);
