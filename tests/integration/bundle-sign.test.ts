/**
 * bundle/sign.ts + the build/open signing hooks (AD-9): the Ed25519 signer
 * and verifier built-ins, build-time signing with re-validation, the
 * AD-3-step-2 signature check (after meta_invalid, before any data read),
 * the tamper matrix (every manifest edit invalidates the payload), the
 * import helpers, and the drain integration (unsigned acks rejected with
 * signature_missing; signed applies).
 */

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { create_memory_backend } from "../../backend/memory.js";
import { build_bundle } from "../../bundle/build.js";
import { drain } from "../../bundle/drain.js";
import { create_memory_transport } from "../../bundle/memory-transport.js";
import { open_bundle } from "../../bundle/open.js";
import {
	ED25519_ALG,
	ed25519_signer,
	ed25519_verifier,
	import_ed25519_private_key,
	import_ed25519_public_key,
	type BundleSigner,
	type BundleVerifier,
} from "../../bundle/sign.js";
import type { BuiltBundle } from "../../bundle/types.js";
import { binary_codec, create_store, define_store } from "../../index.js";
import { err } from "../../types.js";
import type { Backend, BundleRejectReason, CorpusError, Result } from "../../types.js";
import { data_path, edit_json, flip_byte, manifest_path } from "../support/bundle-fixture.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const exists = async (path: string): Promise<boolean> => {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
};

const message_of = (error: CorpusError): string => ("message" in error && error.message) || JSON.stringify(error);

const META_SCHEMA = z.object({ project: z.string() });
const KEY_ID = "sign-1";

const key_pair = async (): Promise<CryptoKeyPair> =>
	(await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as CryptoKeyPair;

// Bun rejects generateKey with a ["verify"]-only usage set ("Usages cannot be
// empty"), so the no-sign-usage key under test is a normal pair's PUBLIC key:
// subtle.sign with it rejects with InvalidAccessError.

const signer_of = (pair: CryptoKeyPair, key_id: string): BundleSigner =>
	ed25519_signer({ key: pair.privateKey, key_id });

const verifier_of = (pair: CryptoKeyPair, key_id: string): BundleVerifier =>
	ed25519_verifier({ keys: { [key_id]: pair.publicKey } });

const fill_snapshots = async (staging: Backend): Promise<Result<unknown, CorpusError>> => {
	const store = create_store(staging, define_store("posts", binary_codec()));
	return store.put(utf8("signed bundle payload"));
};

const build_signed = async (root: string, signer?: BundleSigner): Promise<BuiltBundle<{ project: string }>> => {
	const built = await build_bundle({
		root,
		meta_schema: META_SCHEMA,
		meta: { project: "fixture" },
		fill: fill_snapshots,
		...(signer ? { signer } : {}),
	});
	if (!built.ok) throw new Error(`build_signed: ${message_of(built.error)}`);
	return built.value;
};

const expect_rejected = async (root: string, verifier: BundleVerifier, reason: BundleRejectReason): Promise<string> => {
	const opened = await open_bundle(root, { meta_schema: META_SCHEMA, verifier });
	expect(opened.ok).toBe(false);
	if (opened.ok) throw new Error("expected the bundle to be rejected");
	expect(opened.error.kind).toBe("bundle_rejected");
	if (opened.error.kind !== "bundle_rejected") throw new Error(`expected bundle_rejected, got ${opened.error.kind}`);
	expect(opened.error.reason).toBe(reason);
	return opened.error.message;
};

type ManifestDoc = {
	created_at: string;
	meta: unknown;
	stores: Record<string, { snapshot_count: number; digest: string }>;
	observations: { count: number; digest: string; source_stores: string[] };
	signature: { alg: string; key_id: string; value: string };
};

const tamper_meta = (doc: unknown): unknown => {
	const d = doc as ManifestDoc;
	return { ...d, meta: { project: "tampered" } };
};
const tamper_created_at = (doc: unknown): unknown => {
	const d = doc as ManifestDoc;
	return { ...d, created_at: "2026-02-02T02:02:02.000Z" };
};
const tamper_store_digest = (doc: unknown): unknown => {
	const d = doc as ManifestDoc;
	return { ...d, stores: { ...d.stores, posts: { ...d.stores.posts, digest: `sha256:${"0".repeat(64)}` } } };
};
const tamper_observations_digest = (doc: unknown): unknown => {
	const d = doc as ManifestDoc;
	return { ...d, observations: { ...d.observations, digest: `sha256:${"0".repeat(64)}` } };
};
const tamper_key_id = (doc: unknown): unknown => {
	const d = doc as ManifestDoc;
	return { ...d, signature: { ...d.signature, key_id: "other-key" } };
};
const tamper_alg = (doc: unknown): unknown => {
	const d = doc as ManifestDoc;
	return { ...d, signature: { ...d.signature, alg: "rsa" } };
};
const tamper_truncated = (doc: unknown): unknown => {
	const d = doc as ManifestDoc;
	return { ...d, signature: { ...d.signature, value: d.signature.value.slice(0, 40) } };
};
const tamper_non_base64 = (doc: unknown): unknown => {
	const d = doc as ManifestDoc;
	return { ...d, signature: { ...d.signature, value: "not+base64!!" } };
};

let tmp = "";

beforeEach(async () => {
	tmp = await make_tmp_dir("bundle-sign");
});

afterEach(async () => {
	await remove_tmp_dir(tmp);
});

describe("signed build / open round trip", () => {
	test("a signed build opens with the matching verifier; alg and key_id round-trip", async () => {
		const pair = await key_pair();
		const root = `${tmp}/bundle`;
		const built = await build_signed(root, signer_of(pair, KEY_ID));

		expect(built.manifest.signature?.alg).toBe(ED25519_ALG);
		expect(built.manifest.signature?.key_id).toBe(KEY_ID);

		const on_disk: unknown = JSON.parse(await Bun.file(manifest_path(root)).text());
		const doc = on_disk as ManifestDoc;
		expect(doc.signature.alg).toBe(ED25519_ALG);
		expect(doc.signature.key_id).toBe(KEY_ID);

		const opened = await open_bundle(root, { meta_schema: META_SCHEMA, verifier: verifier_of(pair, KEY_ID) });
		expect(opened.ok).toBe(true);
	});

	test("a signed bundle opens without a verifier (signature ignored)", async () => {
		const pair = await key_pair();
		const root = `${tmp}/bundle`;
		await build_signed(root, signer_of(pair, KEY_ID));
		const opened = await open_bundle(root, { meta_schema: META_SCHEMA });
		expect(opened.ok).toBe(true);
	});
});

describe("verifier present, unsigned bundle", () => {
	test("signature_missing", async () => {
		const pair = await key_pair();
		const root = `${tmp}/bundle`;
		await build_signed(root);
		const message = await expect_rejected(root, verifier_of(pair, KEY_ID), "signature_missing");
		expect(message).toContain("no signature");
	});
});

describe("tamper matrix → signature_invalid", () => {
	const cases: { name: string; edit: (doc: unknown) => unknown; reader_accepts?: boolean }[] = [
		{ name: "meta edited in the manifest", edit: tamper_meta, reader_accepts: true },
		{ name: "created_at edited", edit: tamper_created_at, reader_accepts: true },
		{ name: "store digest edited", edit: tamper_store_digest },
		{ name: "observations digest edited", edit: tamper_observations_digest },
		{ name: "wrong key_id", edit: tamper_key_id },
		{ name: "foreign alg", edit: tamper_alg },
		{ name: "truncated signature value", edit: tamper_truncated },
		{ name: "non-base64 signature value", edit: tamper_non_base64 },
	];

	for (const tc of cases) {
		test(`${tc.name} → signature_invalid, message never contains the signature value`, async () => {
			const pair = await key_pair();
			const root = `${tmp}/bundle`;
			const built = await build_signed(root, signer_of(pair, KEY_ID));
			const sig = built.manifest.signature;
			if (!sig) throw new Error("expected a signature on the built manifest");

			await edit_json(manifest_path(root), tc.edit);

			const message = await expect_rejected(root, verifier_of(pair, KEY_ID), "signature_invalid");
			expect(message).not.toContain(sig.value);

			if (tc.reader_accepts) {
				const without_verifier = await open_bundle(root, { meta_schema: META_SCHEMA });
				expect(without_verifier.ok).toBe(true);
			}
		});
	}

	test("a different key under the same key_id → signature_invalid", async () => {
		const signer_pair = await key_pair();
		const other_pair = await key_pair();
		const root = `${tmp}/bundle`;
		const built = await build_signed(root, signer_of(signer_pair, KEY_ID));
		const sig = built.manifest.signature;
		if (!sig) throw new Error("expected a signature on the built manifest");

		const message = await expect_rejected(root, verifier_of(other_pair, KEY_ID), "signature_invalid");
		expect(message).not.toContain(sig.value);
	});

	test("tampered meta + flipped blob byte → signature_invalid, not blob_hash_mismatch", async () => {
		const pair = await key_pair();
		const root = `${tmp}/bundle`;
		await build_signed(root, signer_of(pair, KEY_ID));

		const data_dir = join(root, "_data");
		const blobs = await readdir(data_dir);
		const blob = blobs[0];
		if (!blob) throw new Error("expected a data blob in the bundle");
		await flip_byte(data_path(root, "posts", blob.replace(/^posts_/, "").replace(/\.bin$/, "")), 0);
		await edit_json(manifest_path(root), tamper_meta);

		const message = await expect_rejected(root, verifier_of(pair, KEY_ID), "signature_invalid");
		expect(message).not.toContain("blob");
	});
});

describe("signer failures clean up the staging tree", () => {
	test("a no-sign-usage key (a public key) → build_bundle invalid_config, no root/root.building left", async () => {
		const pair = await key_pair();
		const root = `${tmp}/bundle`;
		const built = await build_bundle({
			root,
			meta_schema: META_SCHEMA,
			meta: { project: "fixture" },
			fill: fill_snapshots,
			signer: ed25519_signer({ key: pair.publicKey, key_id: KEY_ID }),
		});
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.error.kind).toBe("invalid_config");
		expect(message_of(built.error)).toContain("ed25519_signer:");
		expect(await exists(root)).toBe(false);
		expect(await exists(`${root}.building`)).toBe(false);
	});

	test("a custom signer returning err propagates and cleans up", async () => {
		const failing: BundleSigner = {
			sign: async () => err({ kind: "invalid_config", message: "custom signer boom" }),
		};
		const root = `${tmp}/bundle`;
		const built = await build_bundle({
			root,
			meta_schema: META_SCHEMA,
			meta: { project: "fixture" },
			fill: fill_snapshots,
			signer: failing,
		});
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.error.kind).toBe("invalid_config");
		expect(message_of(built.error)).toBe("custom signer boom");
		expect(await exists(root)).toBe(false);
		expect(await exists(`${root}.building`)).toBe(false);
	});

	test("ed25519_signer with an empty key_id → invalid_config", async () => {
		const pair = await key_pair();
		const signer = ed25519_signer({ key: pair.privateKey, key_id: "" });
		const signed = await signer.sign(utf8("payload"));
		expect(signed.ok).toBe(false);
		if (signed.ok) return;
		expect(signed.error.kind).toBe("invalid_config");
		expect(message_of(signed.error)).toContain("key_id");
	});
});

describe("import helpers", () => {
	test("raw/pkcs8 export → base64 → import round trip signs+verifies", async () => {
		const pair = await key_pair();
		const raw_base64 = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64");
		const pkcs8_base64 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");

		const imported_public = await import_ed25519_public_key(raw_base64);
		const imported_private = await import_ed25519_private_key(pkcs8_base64);
		expect(imported_public.ok).toBe(true);
		expect(imported_private.ok).toBe(true);
		if (!imported_public.ok || !imported_private.ok) return;

		const payload = utf8("round-trip payload");
		const signed = await ed25519_signer({ key: imported_private.value, key_id: "imported" }).sign(payload);
		expect(signed.ok).toBe(true);
		if (!signed.ok) return;
		expect(signed.value.alg).toBe(ED25519_ALG);
		expect(signed.value.key_id).toBe("imported");

		const verified = await ed25519_verifier({ keys: { imported: imported_public.value } }).verify(
			payload,
			signed.value,
		);
		expect(verified.ok).toBe(true);

		const original = await ed25519_signer({ key: pair.privateKey, key_id: "k" }).sign(payload);
		expect(original.ok).toBe(true);
		if (!original.ok) return;
		const cross = await ed25519_verifier({ keys: { k: imported_public.value } }).verify(payload, original.value);
		expect(cross.ok).toBe(true);
	});

	test("garbage base64 → invalid_config, message does not echo the input", async () => {
		const not_base64 = "!!not base64!!";
		const public_bad = await import_ed25519_public_key(not_base64);
		const private_bad = await import_ed25519_private_key(not_base64);
		for (const result of [public_bad, private_bad]) {
			expect(result.ok).toBe(false);
			if (result.ok) continue;
			expect(result.error.kind).toBe("invalid_config");
			expect(message_of(result.error)).not.toContain(not_base64);
		}
	});

	test("valid base64 that is not a key → invalid_config, message does not echo the input", async () => {
		const junk = "AAAA";
		const public_bad = await import_ed25519_public_key(junk);
		const private_bad = await import_ed25519_private_key(junk);
		for (const result of [public_bad, private_bad]) {
			expect(result.ok).toBe(false);
			if (result.ok) continue;
			expect(result.error.kind).toBe("invalid_config");
			expect(message_of(result.error)).not.toContain(junk);
		}
	});
});

describe("drain with a verifier", () => {
	test("unsigned acks rejected with signature_missing; signed applies", async () => {
		const pair = await key_pair();
		const unsigned_root = `${tmp}/unsigned`;
		const signed_root = `${tmp}/signed`;
		await build_signed(unsigned_root);
		await build_signed(signed_root, signer_of(pair, KEY_ID));

		const transport = create_memory_transport();
		const sent_unsigned = await transport.send(unsigned_root);
		const sent_signed = await transport.send(signed_root);
		expect(sent_unsigned.ok).toBe(true);
		expect(sent_signed.ok).toBe(true);
		if (!sent_unsigned.ok || !sent_signed.ok) return;

		const dest = create_memory_backend();
		const drained = await drain(transport, dest, {
			open: { meta_schema: META_SCHEMA, verifier: verifier_of(pair, KEY_ID) },
		});
		expect(drained.ok).toBe(true);
		if (!drained.ok) return;

		expect(drained.value.rejected).toHaveLength(1);
		expect(drained.value.applied).toHaveLength(1);
		const rejected_entry = drained.value.rejected[0];
		const applied_entry = drained.value.applied[0];
		if (!rejected_entry || !applied_entry) return;
		expect(rejected_entry.reason).toBe("signature_missing");
		expect(String(rejected_entry.ref)).toBe(String(sent_unsigned.value));
		expect(String(applied_entry.ref)).toBe(String(sent_signed.value));

		const rejected_ack = transport.acked.get(rejected_entry.ref);
		expect(rejected_ack?.kind).toBe("rejected");
		if (rejected_ack?.kind === "rejected") expect(rejected_ack.reason).toBe("signature_missing");
		const done_ack = transport.acked.get(applied_entry.ref);
		expect(done_ack?.kind).toBe("done");

		const listed: unknown[] = [];
		for await (const meta of dest.metadata.list("posts")) listed.push(meta);
		expect(listed).toHaveLength(1);
	});
});
