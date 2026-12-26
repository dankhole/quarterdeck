import type { webcrypto } from "node:crypto";
import { importRelayGrant } from "./relay-crypto.js";

type CryptoKey = webcrypto.CryptoKey;
export interface PhoneGrant {
	room: string;
	key: CryptoKey;
	expires: number;
}

// Minimal browser storage surface: root runtime TS intentionally does not include lib.dom.
interface GrantRequest<T> {
	result: T;
	onerror: (() => void) | null;
}
interface GrantTransaction {
	error: Error | null;
	oncomplete: (() => void) | null;
	onabort: (() => void) | null;
	onerror: (() => void) | null;
	objectStore(name: string): {
		get(key: string): GrantRequest<unknown>;
		put(value: PhoneGrant, key: string): GrantRequest<unknown>;
		delete(key: string): GrantRequest<unknown>;
	};
}
interface GrantDatabase {
	transaction(name: string, mode: "readonly" | "readwrite"): GrantTransaction;
	close(): void;
}
interface OpenRequest extends GrantRequest<GrantDatabase> {
	onupgradeneeded: (() => void) | null;
	onsuccess: (() => void) | null;
}
const database = "quarterdeck-companion-grant";
const store = "grant";

function openDatabase(): Promise<GrantDatabase> {
	return new Promise((resolve, reject) => {
		const factory = (globalThis as unknown as { indexedDB?: { open(name: string, version: number): OpenRequest } })
			.indexedDB;
		if (!factory) {
			reject(new Error("Persistent phone storage unavailable"));
			return;
		}
		const request = factory.open(database, 1);
		request.onupgradeneeded = () => {
			(request.result as GrantDatabase & { createObjectStore(name: string): void }).createObjectStore(store);
		};
		request.onerror = () => reject(new Error("Persistent phone storage unavailable"));
		request.onsuccess = () => resolve(request.result);
	});
}

async function transact(
	mode: "readonly" | "readwrite",
	operation: (tx: GrantTransaction) => GrantRequest<unknown>,
): Promise<unknown> {
	const db = await openDatabase();
	try {
		return await new Promise<unknown>((resolve, reject) => {
			const tx = db.transaction(store, mode);
			const request = operation(tx);
			tx.oncomplete = () => resolve(request.result);
			tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("Phone grant storage unavailable"));
		});
	} finally {
		db.close();
	}
}

/** IndexedDB stores a nonextractable WebCrypto key, never a QR secret or a raw grant. */
export function createPhoneGrantStore() {
	let memory: PhoneGrant | undefined;
	let persisted = false;
	return {
		async read(): Promise<PhoneGrant | undefined> {
			let value = memory;
			if (!memory || persisted) {
				try {
					value = (await transact("readonly", (tx) => tx.objectStore(store).get("device"))) as
						| PhoneGrant
						| undefined;
				} catch {
					/* Private browsing may disallow IndexedDB; current-tab pairing still works. */
				}
			}
			if (
				!value ||
				!/^[a-f0-9]{32}$/.test(value.room) ||
				!Number.isFinite(value.expires) ||
				value.expires <= Date.now() ||
				!value.key ||
				value.key.type !== "secret" ||
				value.key.extractable ||
				value.key.algorithm.name !== "HKDF" ||
				!value.key.usages.includes("deriveBits")
			) {
				if (value) await this.clear();
				return undefined;
			}
			memory = value;
			return value;
		},
		async save(room: string, secret: string, expires: number): Promise<PhoneGrant> {
			const value = { room, key: await importRelayGrant(secret), expires };
			memory = value;
			try {
				await transact("readwrite", (tx) => tx.objectStore(store).put(value, "device"));
				persisted = true;
			} catch {
				persisted = false; /* Never fall back to storing an extractable secret. */
			}
			return value;
		},
		async clear(): Promise<void> {
			memory = undefined;
			persisted = false;
			try {
				await transact("readwrite", (tx) => tx.objectStore(store).delete("device"));
			} catch {
				/* Inaccessible storage cannot authorize another request. */
			}
		},
	};
}
