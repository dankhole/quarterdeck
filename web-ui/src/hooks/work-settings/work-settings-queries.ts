import {
	type WorkCredentialSlot,
	type WorkProfileResponse,
	type workCreateProfileRequestSchema,
	workProfileResponseSchema,
	type workSaveProfileRequestSchema,
} from "@runtime-contract";
import type { RuntimeAppRouter } from "@runtime-trpc";
import { isTRPCClientError } from "@trpc/client";
import type { z } from "zod";
import { getWorkApi as api, invalidateWorkSettings } from "@/hooks/work/work-state";

async function mutate<T>(operation: Promise<T>, profileId?: string): Promise<T> {
	const result = await operation;
	invalidateWorkSettings(profileId);
	return result;
}

/** Fill defaults when an older runtime returns a profile without the new connection/watch fields. */
async function readProfileResponse(operation: Promise<WorkProfileResponse>) {
	return workProfileResponseSchema.parse(await operation);
}

/** Use direct calls for token writes: never retain secrets in query/mutation state. */
export const workSettingsQueries = {
	profile: (profileId: string) => readProfileResponse(api().getProfile.query({ profileId })),
	create: (name: string, template: z.input<typeof workCreateProfileRequestSchema>["template"]) =>
		mutate(readProfileResponse(api().createProfile.mutate({ name, template }))),
	save: (profile: z.input<typeof workSaveProfileRequestSchema>["profile"], expectedUpdatedAt: number) =>
		mutate(readProfileResponse(api().saveProfile.mutate({ profile, expectedUpdatedAt })), profile.id),
	setActive: (profileId: string) => mutate(api().setActiveProfile.mutate({ profileId }), profileId),
	setPaused: (profileId: string, paused: boolean) =>
		mutate(readProfileResponse(api().setProfilePaused.mutate({ profileId, paused })), profileId),
	deleteProfile: (profileId: string, confirmName: string) =>
		mutate(api().deleteProfile.mutate({ profileId, confirmName }), profileId),
	exportTemplate: (profileId: string) => api().exportProfileTemplate.query({ profileId }),
	setCredential: (profileId: string, slot: WorkCredentialSlot, secret: string, expectedProfileUpdatedAt: number) =>
		mutate(
			readProfileResponse(api().setCredential.mutate({ profileId, slot, secret, expectedProfileUpdatedAt })),
			profileId,
		),
	clearCredential: (profileId: string, slot: WorkCredentialSlot) =>
		mutate(readProfileResponse(api().clearCredential.mutate({ profileId, slot })), profileId),
	testConnection: (profileId: string, slot: WorkCredentialSlot) => api().testConnection.mutate({ profileId, slot }),
	startOutlookBrowserLogin: (profileId: string, expectedProfileUpdatedAt: number) =>
		api().startBrowserLogin.mutate({ profileId, expectedProfileUpdatedAt, connection: "outlook" }),
	startOutlookLogin: (profileId: string, expectedProfileUpdatedAt: number) =>
		api().startDeviceLogin.mutate({ profileId, expectedProfileUpdatedAt, connection: "outlook" }),
	pollOutlookLogin: async (profileId: string, loginId: string) => {
		const result = await api().pollDeviceLogin.mutate({ profileId, loginId });
		if (result.status === "succeeded") invalidateWorkSettings(profileId);
		return result;
	},
	cancelOutlookLogin: async (profileId: string, loginId: string) => {
		const result = await api().cancelDeviceLogin.mutate({ profileId, loginId });
		if (result.status === "completed") invalidateWorkSettings(profileId);
		return result;
	},
	deleteAll: () => mutate(api().deleteAllData.mutate({ confirm: "DELETE" })),
};

export function workSettingsErrorCode(error: unknown): string | undefined {
	return isTRPCClientError<RuntimeAppRouter>(error) ? error.data?.code : undefined;
}
