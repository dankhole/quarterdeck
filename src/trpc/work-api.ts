import type { WorkService } from "../work/work-service.js";

/** Work is global, and its transport does not own background workers or persistence. */
export type WorkApi = Omit<WorkService, "setEnabled" | "close" | "getDiagnosticsSnapshot">;
