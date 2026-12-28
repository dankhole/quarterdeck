import { act } from "react";
import { vi } from "vitest";

/** Dispatch the real input event, but let the test decide when FileReader finishes. */
export function startImageRead(
	container: HTMLElement,
	source: "picker" | "drop" | "paste",
	name: string,
): (outcome?: "load" | "error") => void {
	let finish: ((outcome?: "load" | "error") => void) | undefined;
	vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(function (this: FileReader) {
		finish = (outcome = "load") => {
			if (outcome === "load") Object.defineProperty(this, "result", { value: "data:image/png;base64,YQ==" });
			this.dispatchEvent(new ProgressEvent(outcome));
		};
	});
	const files = [new File(["a"], name, { type: "image/png" })];
	act(() => {
		if (source === "picker") {
			const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
			Object.defineProperty(input, "files", { configurable: true, value: files });
			input.dispatchEvent(new Event("change", { bubbles: true }));
		} else {
			const transfer = source === "paste" ? "clipboardData" : "dataTransfer";
			const event = new Event(source, { bubbles: true, cancelable: true });
			Object.defineProperty(event, transfer, { value: { files } });
			container.querySelector("textarea")!.dispatchEvent(event);
		}
	});
	if (!finish) throw new Error(`Expected ${source} to start reading ${name}`);
	return finish;
}
