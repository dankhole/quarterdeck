export function CompareWindowError({ message }: { message: string }): React.ReactElement {
	return (
		<main className="flex h-[100svh] items-center justify-center bg-surface-0 p-8 text-text-primary">
			<div role="alert" className="max-w-xl">
				<h1 className="mb-2 text-lg font-ui">Compare unavailable</h1>
				<p className="text-sm text-readable-gray">{message}</p>
			</div>
		</main>
	);
}
