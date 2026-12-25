// @vitest-environment node

import { describe, expect, it } from "vitest";
import { resolveEffectivePrimaryStartAction, resolveTaskCreateDialogCopy } from "@/hooks/board/task-create-dialog";

describe("task-create-dialog", () => {
	it("falls back to the default start action when start-and-open is unavailable", () => {
		expect(resolveEffectivePrimaryStartAction("start_and_open", false)).toBe("start");
		expect(resolveEffectivePrimaryStartAction("start_and_open", true)).toBe("start_and_open");
	});

	it("keeps shortcut hints associated with their actions when the primary button changes", () => {
		expect(resolveTaskCreateDialogCopy("start")).toEqual({
			primaryStartLabel: "Start task",
			primaryStartIncludesShift: false,
			secondaryStartAction: "start_and_open",
			secondaryStartLabel: "Start and open",
			secondaryStartIncludesShift: true,
		});
		expect(resolveTaskCreateDialogCopy("start_and_open")).toEqual({
			primaryStartLabel: "Start and open",
			primaryStartIncludesShift: true,
			secondaryStartAction: "start",
			secondaryStartLabel: "Start task",
			secondaryStartIncludesShift: false,
		});
	});
});
