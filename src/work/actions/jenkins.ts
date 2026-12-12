import { z } from "zod";
import type { WorkActionPayload, WorkItem, WorkProfileSettings } from "../../core/api/work.js";
import {
	JENKINS_IDENTITY_PATH,
	jenkinsApi,
	jenkinsAuthorization,
	jenkinsBase,
	jenkinsBuildNumber,
	jenkinsHeader,
	jenkinsIdentitySchema,
	jenkinsJobEndpoint,
	sameJenkinsUser,
} from "../sources/jenkins/api.js";
import { branchName } from "../sources/jenkins/builds.js";
import { redactJenkinsSecrets } from "../sources/jenkins/console.js";
import { jenkinsCommit, revisionFields } from "../sources/jenkins/revision.js";
import type { WorkActionContext, WorkActionExecutor, WorkHttpResult } from "../types.js";
import { type ActionHttp, actionHttp, blocked, type Checked, credential, failed, succeeded, unknown } from "./http.js";

const parameter = z.object({
	name: z.string().min(1).max(128),
	value: z.union([z.string().max(2000), z.boolean()]),
	_class: z.string().optional(),
});
const approvedBuild = z.object({
	number: jenkinsBuildNumber,
	building: z.literal(false),
	result: z.enum(["FAILURE", "UNSTABLE"]),
	actions: z.array(z.looseObject({ parameters: z.unknown().optional() })).max(100),
});
const currentJob = z.object({
	lastBuild: z.object({
		number: jenkinsBuildNumber,
		building: z.literal(false),
		result: z.enum(["FAILURE", "UNSTABLE"]),
	}),
	inQueue: z.literal(false),
	buildable: z.literal(true).optional(),
	property: z.unknown(),
});
const parameterActions = z.array(z.object({ parameters: z.array(parameter).max(100).nullish() })).max(100);
const parameterProperties = z
	.array(
		z.object({
			parameterDefinitions: z
				.array(
					z.object({
						name: z.string().min(1).max(128),
						type: z.string().optional(),
						_class: z.string().optional(),
					}),
				)
				.max(100)
				.nullish(),
		}),
	)
	.max(100);
const crumbSchema = z.object({
	crumbRequestField: z
		.string()
		.max(64)
		.regex(/^[A-Za-z0-9_-]*crumb[A-Za-z0-9_-]*$/i),
	crumb: z.string().regex(/^[!-~]{1,1024}$/),
});
const parameterTypes = new Map<string, string>([
	["StringParameterDefinition", "StringParameterValue"],
	["ChoiceParameterDefinition", "StringParameterValue"],
	["BooleanParameterDefinition", "BooleanParameterValue"],
]);
const reservedFields = new Set(["delay", "token", "json", "submit", "statuscode", "redirectto"]);
const UNSAFE_PARAMETERS = "This build has parameters Work can't show safely — rebuild it in Jenkins.";

function mayShowParameter(name: string, value: string): boolean {
	return (
		/^[A-Za-z_][\w .-]{0,127}$/.test(name) &&
		!reservedFields.has(name.toLowerCase()) &&
		!/password|passphrase|credential|secret|token|(?:api|access|private|signing)[ _.-]*key/i.test(name) &&
		!/[^\P{Cc}\n\r\t]|\p{Cs}/u.test(value) &&
		redactJenkinsSecrets(value) === value
	);
}

function replayParameters(
	build: z.infer<typeof approvedBuild>,
	job: z.infer<typeof currentJob>,
): Record<string, string> | null {
	const actions = parameterActions.safeParse(build.actions);
	const properties = parameterProperties.safeParse(job.property);
	if (!actions.success || !properties.success) return null;
	const parameters = actions.data.flatMap((action) => action.parameters ?? []);
	const definitions = properties.data.flatMap((property) => property.parameterDefinitions ?? []);
	const byName = new Map(definitions.map((definition) => [definition.name, definition]));
	if (
		parameters.length > 100 ||
		parameters.length !== definitions.length ||
		byName.size !== definitions.length ||
		new Set(parameters.map(({ name }) => name)).size !== parameters.length
	)
		return null;
	const form: [string, string][] = [];
	for (const { name, value, _class } of parameters) {
		const definition = byName.get(name);
		const type = definition?.type ?? definition?._class?.split(".").at(-1) ?? "";
		const supportedType = parameterTypes.get(type);
		if (
			!supportedType ||
			(_class && _class !== `hudson.model.${supportedType}`) ||
			(definition?._class && definition._class !== `hudson.model.${type}`) ||
			typeof value !== (type === "BooleanParameterDefinition" ? "boolean" : "string") ||
			!mayShowParameter(name, String(value))
		)
			return null;
		form.push([name, String(value)]);
	}
	return Object.fromEntries(form);
}

async function crumbHeaders(
	context: WorkActionContext,
	base: string,
	authorization: string,
): Promise<Checked<Record<string, string>>> {
	if (context.signal.aborted) return { ok: false, result: failed("Cancelled before sending the Jenkins action.") };
	try {
		const response = await context.http.request({
			method: "GET",
			url: `${base}/crumbIssuer/api/json`,
			headers: { Accept: "application/json", Authorization: authorization },
			signal: context.signal,
		});
		if (response.kind === "http_error" && response.status === 404) return { ok: true, value: {} };
		if (response.kind !== "ok")
			return { ok: false, result: failed("Jenkins did not provide its CSRF status. No build was requested.") };
		const parsed = crumbSchema.safeParse(response.body);
		if (!parsed.success)
			return { ok: false, result: failed("Jenkins returned an invalid CSRF token. No build was requested.") };
		const { crumbRequestField, crumb } = parsed.data;
		// Session-bound crumbs need the same Jenkins session on the POST. Never relay unrelated cookies.
		const session = jenkinsHeader(response.headers, "set-cookie")?.match(
			/(?:^|,\s*)(JSESSIONID(?:\.[A-Za-z0-9_-]+)?=[A-Za-z0-9._-]{1,256})(?:;|,|$)/,
		)?.[1];
		return { ok: true, value: { [crumbRequestField]: crumb, ...(session && { Cookie: session }) } };
	} catch {
		return {
			ok: false,
			result: failed("Jenkins could not be reached to check its CSRF status. No build was requested."),
		};
	}
}

function queueUrl(response: { headers: Record<string, string> }, base: string): string | null {
	const location = jenkinsHeader(response.headers, "location");
	if (!location) return null;
	const target = URL.parse(location, `${base}/`);
	const site = new URL(`${base}/`);
	const basePath = site.pathname;
	return target &&
		target.origin === site.origin &&
		!target.username &&
		!target.password &&
		!target.search &&
		!target.hash &&
		target.pathname.startsWith(basePath) &&
		/^queue\/item\/[1-9]\d*\/?$/.test(target.pathname.slice(basePath.length))
		? target.href
		: null;
}

function writeOutcome(response: WorkHttpResult, base: string, jobUrl: string) {
	const ambiguous = unknown(
		"Jenkins did not confirm the rebuilt job. Check the queue and build history before trying again.",
	);
	if (response.kind === "ok" || response.kind === "http_error") {
		const queued = queueUrl(response, base);
		if (
			response.status === 201 ||
			response.status === 202 ||
			response.status === 204 ||
			(queued && (response.status === 302 || response.status === 303))
		) {
			return succeeded(queued ?? jobUrl, "Jenkins accepted the new build request.");
		}
		if ([404, 409, 410, 412].includes(response.status))
			return blocked("The Jenkins job changed or is no longer available. Check it before approving again.");
		if (response.status >= 400 && response.status < 500 && response.status !== 408)
			return failed(`Jenkins rejected the build request (HTTP ${response.status}).`);
		return ambiguous;
	}
	return response.notSent ? failed("The request did not reach Jenkins. No build was requested.") : ambiguous;
}

type Rebuild = Extract<WorkActionPayload, { kind: "jenkins_rebuild" }>;

type PreparationContext = Omit<WorkActionContext, "item"> & { item: WorkItem | null };
const originalTree = `number,building,result,actions[parameters[name,value,_class]{0,101},${revisionFields}]{0,101}`;
const latestTree =
	"lastBuild[number,building,result],inQueue,buildable,property[parameterDefinitions[name,type,_class]{0,101}]{0,101}";

function watchFor(payload: Rebuild, profile: WorkProfileSettings) {
	const parent = payload.jobPath.slice(0, payload.jobPath.lastIndexOf("/"));
	const watches = profile.watch.jenkins.jobs.filter((job) => job.hostId === payload.hostId);
	return watches.find((job) => job.jobPath === payload.jobPath) ?? watches.find((job) => job.jobPath === parent);
}

function describe(payload: Rebuild, profile: WorkProfileSettings, item?: WorkItem): string {
	const settings = profile.connections.jenkins.find(({ id }) => id === payload.hostId);
	const site = settings && jenkinsBase(settings);
	const separator = payload.jobPath.lastIndexOf("/");
	const parent = payload.jobPath.slice(0, separator);
	const branch =
		item?.facet.source === "jenkins"
			? item.facet.branch
			: separator > 0 &&
					profile.watch.jenkins.jobs.some((job) => job.hostId === payload.hostId && job.jobPath === parent)
				? branchName(payload.jobPath.slice(separator + 1))
				: null;
	const target = branch ? `${parent} (branch ${branch})` : payload.jobPath;
	const heading = `Trigger a new build on ${site ?? "Jenkins"} · ${target} as you (${settings?.username || "unconfirmed account"}), using build #${payload.buildNumber}'s original parameters.`;
	const commit =
		payload.commit && /^[a-f0-9]{40,64}$/i.test(payload.commit)
			? `\n\nBuild #${payload.buildNumber} used commit ${payload.commit}.${branch ? " This rebuild uses the branch's current head, which may differ." : ""}`
			: "";
	const entries = Object.entries(payload.parameters ?? {}).sort(([a], [b]) => a.localeCompare(b));
	const details = !entries.length
		? payload.parameters
			? "\n\nNo parameters."
			: "\n\nParameters have not been verified."
		: entries.every(([name, value]) => mayShowParameter(name, value))
			? `\n\n${entries.map(([name, value]) => `${name}=${JSON.stringify(value)}`).join("\n")}`
			: `\n\n${UNSAFE_PARAMETERS}`;
	return `${heading}${commit}${details}`;
}

async function connect(
	payload: Rebuild,
	context: PreparationContext,
): Promise<Checked<{ endpoint: string; base: string; http: ActionHttp; authorization: string }>> {
	const endpoint = jenkinsJobEndpoint(payload.jobPath);
	if (!endpoint || !jenkinsBuildNumber.safeParse(payload.buildNumber).success) {
		return { ok: false, result: failed("The Jenkins build destination is invalid.") };
	}
	const facet = context.item?.facet;
	if (
		!context.item ||
		context.item.sourceClosed ||
		facet?.source !== "jenkins" ||
		facet.hostId !== payload.hostId ||
		facet.jobPath !== payload.jobPath ||
		facet.buildNumber !== payload.buildNumber
	) {
		return { ok: false, result: blocked("Reopen the current failed Jenkins build before approving a rebuild.") };
	}
	const settings = context.profile.connections.jenkins.find(({ id }) => id === payload.hostId);
	const base = settings && jenkinsBase(settings);
	if (!settings || !base)
		return { ok: false, result: blocked("Set up the Jenkins controller and username in Work Settings.") };
	const token = await credential(context, `jenkins:${settings.id}`);
	if (!token.ok) return token;
	const authorization = jenkinsAuthorization(settings.username, token.value);
	const http = actionHttp(context, authorization);
	const identityResponse = await http("read", { method: "GET", url: `${base}${JENKINS_IDENTITY_PATH}` });
	if (!identityResponse.ok) return identityResponse;
	const identity = jenkinsIdentitySchema.safeParse(identityResponse.value);
	if (!identity.success || !sameJenkinsUser(identity.data.id, settings.username)) {
		return {
			ok: false,
			result: blocked("Jenkins did not confirm your account. Check the username and API token in Work Settings."),
		};
	}
	return { ok: true, value: { endpoint, base, http, authorization } };
}

type JenkinsTarget = Extract<Awaited<ReturnType<typeof connect>>, { ok: true }>["value"];

async function originalBuild(target: JenkinsTarget, number: number): Promise<Checked<z.infer<typeof approvedBuild>>> {
	const response = await target.http("read", {
		method: "GET",
		url: `${target.base}${jenkinsApi(`${target.endpoint}/${number}`, originalTree)}`,
	});
	if (!response.ok) return response;
	const original = approvedBuild.safeParse(response.value);
	return original.success && original.data.number === number
		? { ok: true, value: original.data }
		: {
				ok: false,
				result: blocked(
					"Jenkins did not confirm the failed build and its original parameters. No build was requested.",
				),
			};
}

async function latestJob(target: JenkinsTarget, number: number): Promise<Checked<z.infer<typeof currentJob>>> {
	const response = await target.http("read", {
		method: "GET",
		url: `${target.base}${jenkinsApi(target.endpoint, latestTree)}`,
	});
	if (!response.ok) return response;
	const latest = currentJob.safeParse(response.value);
	return latest.success && latest.data.lastBuild.number === number
		? { ok: true, value: latest.data }
		: {
				ok: false,
				result: blocked(
					"The Jenkins job has a newer, running or queued build, or is no longer available for rebuild. Check it before approving again.",
				),
			};
}

function sameParameters(expected: Record<string, string> | undefined, actual: Record<string, string>): boolean {
	if (!expected) return false;
	return (
		Object.keys(expected).length === Object.keys(actual).length &&
		Object.entries(actual).every(([name, value]) => Object.hasOwn(expected, name) && expected[name] === value)
	);
}

export function createJenkinsActionExecutor(): WorkActionExecutor {
	return {
		kinds: ["jenkins_rebuild"],
		describe(payload, profile, item) {
			if (payload.kind !== "jenkins_rebuild") return "This is not a Jenkins rebuild.";
			const preview = describe(payload, profile, item);
			return preview.length <= 2000 ? preview : UNSAFE_PARAMETERS;
		},
		practiceVariant: () => null,
		async prepare(payload, context) {
			if (payload.kind !== "jenkins_rebuild") return { ok: false, blocked: "This is not a Jenkins rebuild." };
			const target = await connect(payload, context);
			if (!target.ok) return { ok: false, blocked: target.result.message };
			const original = await originalBuild(target.value, payload.buildNumber);
			if (!original.ok) return { ok: false, blocked: original.result.message };
			const latest = await latestJob(target.value, payload.buildNumber);
			if (!latest.ok) return { ok: false, blocked: latest.result.message };
			const parameters = replayParameters(original.value, latest.value);
			if (!parameters) return { ok: false, blocked: UNSAFE_PARAMETERS };
			const commit = jenkinsCommit(
				original.value.actions,
				watchFor(payload, context.profile)?.repository ?? null,
				context.profile,
			);
			const prepared = { ...payload, parameters, commit };
			if (describe(prepared, context.profile, context.item ?? undefined).length > 2000)
				return { ok: false, blocked: UNSAFE_PARAMETERS };
			return { ok: true, payload: prepared };
		},
		async execute(action, context) {
			const { payload } = action;
			if (payload.kind !== "jenkins_rebuild") return failed("This is not a Jenkins rebuild.");
			if (action.practice || context.profile.practiceMode) return blocked("Jenkins cannot save a draft rebuild.");
			const target = await connect(payload, context);
			if (!target.ok) return target.result;
			const { base, endpoint, authorization } = target.value;
			const original = await originalBuild(target.value, payload.buildNumber);
			if (!original.ok) return original.result;
			const crumb = await crumbHeaders(context, base, authorization);
			if (!crumb.ok) return crumb.result;

			// Recheck immediately before submitting. Jenkins core does not offer an atomic conditional enqueue.
			const latest = await latestJob(target.value, payload.buildNumber);
			if (!latest.ok) return latest.result;
			const form = replayParameters(original.value, latest.value);
			if (!form) return blocked(UNSAFE_PARAMETERS);
			const commit = jenkinsCommit(
				original.value.actions,
				watchFor(payload, context.profile)?.repository ?? null,
				context.profile,
			);
			if (!sameParameters(payload.parameters, form) || payload.commit !== commit) {
				return blocked(
					"The Jenkins build details differ from the approved preview. Propose a new rebuild to check the current parameters and commit.",
				);
			}
			if (context.signal.aborted) return failed("Cancelled before sending the Jenkins action.");
			const jobUrl = `${base}${endpoint}`;
			const parameterized = Object.keys(form).length > 0;
			try {
				const response = await context.http.request({
					method: "POST",
					url: `${jobUrl}/${parameterized ? "buildWithParameters" : "build"}`,
					headers: { Accept: "application/json", Authorization: authorization, ...crumb.value },
					signal: context.signal,
					...(parameterized ? { form } : {}),
				});
				return writeOutcome(response, base, `${jobUrl}/`);
			} catch {
				return unknown(
					"Jenkins did not confirm the rebuilt job. Check the queue and build history before trying again.",
				);
			}
		},
	};
}
