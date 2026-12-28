// Consolidated form-state management for the settings dialog.
//
// Adding a new config field that flows through the main Save button requires:
//   1. Add it to SettingsFormValues, FIELD_SCOPES, and resolveInitialValues
//      in settings-form.ts (type, persistence scope, and initial value).
//   2. Add the control to the appropriate settings category section.
//
// The dirty check, reset-on-open, and save payload are handled automatically.
// Domain logic (types, initial values, equality) lives in `./settings-form.ts`.

import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import type { RuntimeConfigResponse, RuntimeConfigSaveRequest } from "@/runtime/types";
import {
	buildSettingsSaveRequest,
	getChangedSettingsScopes,
	reconcileSettingsFormValues,
	resolveInitialValues,
	type SettingsFormValues,
	type SettingsSaveScope,
} from "./settings-form";

export type { SettingsFormValues } from "./settings-form";
export { resolveInitialValues } from "./settings-form";

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export interface UseSettingsFormResult {
	/** Current form field values. */
	fields: SettingsFormValues;
	/** Type-safe setter for individual fields. */
	setField: <K extends keyof SettingsFormValues>(key: K, value: SettingsFormValues[K]) => void;
	buildSaveRequest: (hasProject: boolean) => RuntimeConfigSaveRequest;
	/** Acknowledge the committed prefix without discarding the project draft. */
	acceptSavedGlobals: () => void;
	/** Apply the authoritative response for a successful save without closing Settings. */
	acceptSavedValues: (saved: RuntimeConfigResponse) => void;
	/** Whether any field has been changed from its initial (server) value. */
	hasUnsavedChanges: boolean;
	/** Persistence destinations changed anywhere in the form, including hidden pages. */
	changedScopes: SettingsSaveScope[];
}

export function useSettingsForm(config: RuntimeConfigResponse | null, open: boolean): UseSettingsFormResult {
	const initialValues = useMemo(() => resolveInitialValues(config), [config]);
	const [{ fields, baseline }, setForm] = useState({ fields: initialValues, baseline: initialValues });

	const setField = useCallback(<K extends keyof SettingsFormValues>(key: K, value: SettingsFormValues[K]) => {
		setForm((prev) => ({ ...prev, fields: { ...prev.fields, [key]: value } }));
	}, []);

	useLayoutEffect(() => {
		// Missing data is not an authoritative change back to the defaults.
		if (open && !config) return;
		setForm((current) => ({
			baseline: initialValues,
			fields: open ? reconcileSettingsFormValues(current.fields, current.baseline, initialValues) : initialValues,
		}));
	}, [config, open, initialValues]);

	const acceptSavedValues = useCallback((saved: RuntimeConfigResponse) => {
		const values = resolveInitialValues(saved);
		setForm({ fields: values, baseline: values });
	}, []);

	const acceptSavedGlobals = () => {
		// A broadcast may already have delivered newer values. Otherwise record
		// the confirmed write now, even if the follow-up read fails or is delayed.
		const committed = { ...baseline, ...buildSettingsSaveRequest(fields, baseline, false) };
		setForm((current) => {
			const next = current.baseline === baseline ? committed : current.baseline;
			return { baseline: next, fields: reconcileSettingsFormValues(current.fields, committed, next) };
		});
	};

	const changedScopes = useMemo(() => getChangedSettingsScopes(fields, baseline), [fields, baseline]);

	return {
		fields,
		setField,
		buildSaveRequest: (hasProject) => buildSettingsSaveRequest(fields, baseline, hasProject),
		acceptSavedGlobals,
		acceptSavedValues,
		hasUnsavedChanges: changedScopes.length > 0,
		changedScopes,
	};
}
