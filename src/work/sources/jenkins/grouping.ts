/** Canonical PR identity for comparing group keys. Raw stored keys keep their existing format and case. */
export function canonicalPrGroupKey(key: string): string | null {
	const parts = /^pr:([\w-]{1,64}):([^/#]+)\/([^/#]+)#([1-9]\d*)$/i.exec(key);
	if (!parts || !Number.isSafeInteger(Number(parts[4]))) return null;
	return key.toLowerCase();
}
