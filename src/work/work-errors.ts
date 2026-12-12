export class WorkError extends Error {
	constructor(
		readonly code: "NOT_FOUND" | "BAD_REQUEST" | "CONFLICT" | "PRECONDITION_FAILED",
		message: string,
	) {
		super(message);
		this.name = "WorkError";
	}
}
