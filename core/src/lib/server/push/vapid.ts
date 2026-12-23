import * as webpush from 'web-push';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';

const keyPath = join(dirname(process.env.DATABASE_PATH ?? './data/dockposer.db'), 'vapid.json');

interface VapidKeys {
	publicKey: string;
	privateKey: string;
}

let keys: VapidKeys;
if (existsSync(keyPath)) {
	keys = JSON.parse(readFileSync(keyPath, 'utf8'));
} else {
	keys = webpush.generateVAPIDKeys();
	mkdirSync(dirname(keyPath), { recursive: true });
	writeFileSync(keyPath, JSON.stringify(keys), { mode: 0o600 });
	console.log('[push] Neue VAPID-Keys generiert →', keyPath);
}

// Kontaktangabe für die Push-Dienste. Apple lehnt localhost-Adressen ab — die
// eigene Adresse der Instanz ist immer gültig, sobald sie über HTTPS läuft.
const origin = process.env.ORIGIN ?? '';
const subject = process.env.VAPID_SUBJECT || (origin.startsWith('https://') ? origin : 'mailto:admin@localhost');
webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);

export const vapidPublicKey = keys.publicKey;
export { webpush };
