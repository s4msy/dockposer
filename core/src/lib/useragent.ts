/** Grobe Gerätebezeichnung aus dem User-Agent — zum Wiedererkennen, nicht mehr. */
export function deviceLabel(ua: string | null): string {
	if (!ua) return '?';
	const find = (list: [RegExp, string][]) => list.find(([re]) => re.test(ua))?.[1];
	const browser = find([
		[/Edg(A|iOS)?\//, 'Edge'],
		[/OPR\//, 'Opera'],
		[/Firefox\/|FxiOS\//, 'Firefox'],
		[/Chrome\/|CriOS\//, 'Chrome'],
		[/Safari\//, 'Safari']
	]);
	const os = find([
		[/Android/, 'Android'],
		[/iPhone|iPad/, 'iOS'],
		[/Windows/, 'Windows'],
		[/Mac OS X/, 'macOS'],
		[/Linux/, 'Linux']
	]);
	return [browser, os].filter(Boolean).join(' · ') || ua.slice(0, 40);
}
