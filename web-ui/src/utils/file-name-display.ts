const FILE_NAME_TAIL_LENGTH = 8;

/** Keep a complete extension and a short suffix while CSS truncates the head to fit. */
export function splitFileNameForTruncation(name: string): { head: string; tail: string } {
	const points = Array.from(name);
	const lastDot = points.lastIndexOf(".");
	const extensionLength = lastDot > 0 ? points.length - lastDot : 0;
	const tailLength = Math.max(FILE_NAME_TAIL_LENGTH, extensionLength);
	if (points.length <= tailLength + 1) return { head: name, tail: "" };
	return { head: points.slice(0, -tailLength).join(""), tail: points.slice(-tailLength).join("") };
}
