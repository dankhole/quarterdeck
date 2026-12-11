export function withoutWorkspacePreviewEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const previewKeys = Object.keys(environment).filter((key) => /^QUARTERDECK_PREVIEW_(PORT|TOKEN)$/iu.test(key));
	if (!previewKeys.length) return environment;
	const sanitized = { ...environment };
	for (const key of previewKeys) delete sanitized[key];
	return sanitized;
}
