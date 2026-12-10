// Leave room for the response envelope and JWE expansion below the 256 KiB wire limit.
const maxViewBytes = 180 * 1024;
const maxTasks = 512;

export class RelayProjectionTooLarge extends Error {}

export class RelayProjectionBudget {
	private bytes = 0;
	private tasks = 0;
	constructor(projectName: string) {
		if (projectName.length > 1024) throw new RelayProjectionTooLarge();
		this.bytes = Buffer.byteLength(JSON.stringify({ projectName, tasks: [] }));
	}
	admitColumn(count: number) {
		this.tasks += count;
		if (this.tasks > maxTasks) throw new RelayProjectionTooLarge();
	}
	admitView(view: unknown) {
		this.bytes += Buffer.byteLength(JSON.stringify(view)) + 1;
		if (this.bytes > maxViewBytes) throw new RelayProjectionTooLarge();
	}
}
