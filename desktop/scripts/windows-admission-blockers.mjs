// The native helper prints this bounded snapshot on selected refusal paths.
// Never relay arbitrary native output, paths, command lines, or handle values.
export function formatWindowsAdmissionBlockers(stdout) {
	if (typeof stdout !== "string" || stdout.length > 256) return "";
	let report;
	try {
		report = JSON.parse(stdout);
	} catch {
		return "";
	}
	const blockers = report?.blockers;
	if (
		!blockers ||
		Object.keys(report).length !== 1 ||
		typeof blockers !== "object" ||
		Object.keys(blockers).length !== (Object.hasOwn(blockers, "hints") ? 3 : 2)
	)
		return "";
	const { pids, incomplete, hints = 0 } = blockers;
	if (
		!Number.isInteger(hints) ||
		hints < 0 ||
		hints > 7 ||
		typeof incomplete !== "boolean" ||
		!Array.isArray(pids) ||
		pids.length === 0 ||
		pids.length > 16 ||
		!pids.every((pid) => Number.isInteger(pid) && pid >= 1 && pid <= 0xffffffff) ||
		new Set(pids).size !== pids.length
	)
		return "";
	// Fixed categories only. Native image names are hints, not proof of ownership.
	const guidance = [
		hints & 1 ? " A browser appears in the job and may still be running in the background." : "",
		hints & 2
			? " A Visual C++ telemetry helper (vctip.exe) appears in the job. Let builds finish before retrying."
			: "",
		hints & 4 ? " An editor appears in the job. Save work before closing it normally." : "",
	].join("");
	return `${guidance} Windows still sees these PIDs in Quarterdeck launch jobs: ${pids.join(", ")}.${incomplete ? " The list may be incomplete." : ""} Use Task Manager’s Details tab to identify apps you can close normally. Do not end the launcher or its cleanup helper. PIDs can change, and this list does not prove which process holds the installation lock.`;
}
