import type { RequestHandler } from './$types';
import { error } from '@sveltejs/kit';
import { updatingKeys } from '#lib/server/updates/running.ts';

/** Laufende Updates. Antwortet aus dem Speicher, ohne Agent und Datenbank. */
export const GET: RequestHandler = ({ locals }) => {
	if (!locals.user) error(401, 'nicht angemeldet');
	return Response.json(updatingKeys());
};
