/**
 * @module Bundle/Sign
 * @description Signing hooks (AD-9): the {@link BundleSigner} and
 * {@link BundleVerifier} ports plus the built-in Ed25519 implementations
 * over `crypto.subtle`. Errors from the verifier are always
 * `bundle_rejected("signature_invalid")` so a drain acks the bundle as
 * rejected; signer/import failures are `invalid_config` because they are
 * caller configuration, not bundle defects. No error message ever echoes
 * signature values or key material.
 */

import type { CorpusError, Result } from "../types.js";
import { err, ok } from "../types.js";
import { try_catch_async } from "../result.js";
import { bundle_rejected, type RawBundleManifest } from "./manifest.js";

/**
 * A manifest `signature` block: the algorithm label, the signer's key id
 * (looked up by verifiers), and the base64 signature value.
 * @category Bundle
 * @group Bundle Types
 */
export type BundleSignature = NonNullable<RawBundleManifest["signature"]>;

/**
 * The producer-side signing port (AD-9). `build_bundle` passes
 * `signing_payload(manifest)` — canonical JSON of the manifest without
 * `signature`, UTF-8 encoded. Implementations must return a
 * `Result`, never throw.
 * @category Bundle
 * @group Bundle Types
 */
export type BundleSigner = {
	sign: (payload: Uint8Array) => Promise<Result<BundleSignature, CorpusError>>;
};

/**
 * The consumer-side verification port (AD-3 step 2). Receives the same
 * payload plus the manifest's `signature` block. Authenticity failures
 * SHOULD be `bundle_rejected("signature_invalid")` so a `drain` acks the
 * bundle as rejected rather than retrying it; infrastructure errors (a
 * keystore outage) may return any other `CorpusError` kind, which stops
 * the drain with no ack.
 * @category Bundle
 * @group Bundle Types
 */
export type BundleVerifier = {
	verify: (payload: Uint8Array, signature: BundleSignature) => Promise<Result<void, CorpusError>>;
};

/**
 * The `signature.alg` label used by the built-in Ed25519 signer and
 * verifier.
 * @category Bundle
 * @group Bundle
 */
export const ED25519_ALG = "ed25519";

/** Ed25519 signatures are 64 bytes — exactly 86 base64 chars plus `==`. */
const SIGNATURE_VALUE_RE = /^[A-Za-z0-9+/]{86}==$/;

/** Non-empty base64 (the import helpers' input gate; no padding tolerance). */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const to_message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const signature_invalid = (check: string, key_id: string): CorpusError =>
	bundle_rejected("signature_invalid", `${check} (key_id ${JSON.stringify(key_id)})`);

/**
 * An Ed25519 {@link BundleSigner} over `crypto.subtle` (AD-9). An empty
 * `key_id` fails the sign call with `invalid_config`; a WebCrypto
 * rejection (wrong key usage, non-Ed25519 key, unsupported runtime) is
 * `invalid_config` with the engine's message — caller configuration, not
 * a bundle defect.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
 * const signer = ed25519_signer({ key: pair.privateKey, key_id: "sign-1" })
 * const built = await build_bundle({ root, meta_schema, meta, fill, signer })
 * ```
 */
export const ed25519_signer = ({ key, key_id }: { key: CryptoKey; key_id: string }): BundleSigner => ({
	sign: async (payload) => {
		if (key_id === "") {
			return err({ kind: "invalid_config", message: "ed25519_signer: key_id must be a non-empty string" });
		}
		const signed = await try_catch_async(
			() => crypto.subtle.sign("Ed25519", key, new Uint8Array(payload)),
			(cause) => ({ kind: "invalid_config" as const, message: `ed25519_signer: ${to_message(cause)}` }),
		);
		if (!signed.ok) return err(signed.error);
		return ok({ alg: ED25519_ALG, key_id, value: Buffer.from(signed.value).toString("base64") });
	},
});

/**
 * An Ed25519 {@link BundleVerifier} over `crypto.subtle` (AD-9). `keys`
 * maps trusted `key_id`s to public keys (looked up with `Object.hasOwn`,
 * so prototype keys are never trusted). EVERY failure is
 * `signature_invalid` naming the failed check and the `key_id` — never
 * the signature value or key material: a foreign `alg`, an unknown
 * `key_id`, a value that is not an Ed25519-length base64 string, and a
 * failed or rejected `crypto.subtle.verify`.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const verifier = ed25519_verifier({ keys: { "sign-1": pair.publicKey } })
 * const opened = await open_bundle(root, { meta_schema, verifier })
 * ```
 */
export const ed25519_verifier = ({ keys }: { keys: Readonly<Record<string, CryptoKey>> }): BundleVerifier => ({
	verify: async (payload, signature) => {
		const key_id = signature.key_id;
		if (signature.alg !== ED25519_ALG) {
			return err(
				signature_invalid(
					`signature alg ${JSON.stringify(signature.alg)} is not supported (expected "ed25519")`,
					key_id,
				),
			);
		}
		if (!Object.hasOwn(keys, key_id)) {
			return err(signature_invalid("signature key_id is not in the trusted key set", key_id));
		}
		if (!SIGNATURE_VALUE_RE.test(signature.value)) {
			return err(signature_invalid("signature value is not an Ed25519-length base64 signature", key_id));
		}
		const key: CryptoKey | undefined = keys[key_id];
		if (!key) {
			return err(signature_invalid("signature key_id is not in the trusted key set", key_id));
		}
		const verified = await try_catch_async(
			() => crypto.subtle.verify("Ed25519", key, Buffer.from(signature.value, "base64"), new Uint8Array(payload)),
			(cause) => signature_invalid(`signature verification failed: ${to_message(cause)}`, key_id),
		);
		if (!verified.ok) return err(verified.error);
		return verified.value
			? ok(undefined)
			: err(signature_invalid("signature verification failed: signature does not match payload", key_id));
	},
});

const import_ed25519_key = async (
	encoded: string,
	label: string,
	format: "raw" | "pkcs8",
	usages: ("sign" | "verify")[],
): Promise<Result<CryptoKey, CorpusError>> => {
	if (!BASE64_RE.test(encoded) || encoded.length % 4 !== 0) {
		return err({ kind: "invalid_config", message: `${label}: input is not valid base64` });
	}
	return try_catch_async(
		() => crypto.subtle.importKey(format, Buffer.from(encoded, "base64"), { name: "Ed25519" }, true, usages),
		(cause) => ({ kind: "invalid_config" as const, message: `${label}: import failed: ${to_message(cause)}` }),
	);
};

/**
 * Import a raw Ed25519 public key from base64 (the format
 * `crypto.subtle.exportKey("raw", publicKey)` produces) for use with
 * {@link ed25519_verifier}. Bad base64 or a rejected import is
 * `invalid_config` WITHOUT echoing the input.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const imported = await import_ed25519_public_key(distributed_base64)
 * if (imported.ok) console.log(imported.value.type) // "public"
 * ```
 */
export const import_ed25519_public_key = (raw_base64: string): Promise<Result<CryptoKey, CorpusError>> =>
	import_ed25519_key(raw_base64, "import_ed25519_public_key", "raw", ["verify"]);

/**
 * Import a PKCS#8 Ed25519 private key from base64 (the format
 * `crypto.subtle.exportKey("pkcs8", privateKey)` produces) for use with
 * {@link ed25519_signer}. Bad base64 or a rejected import is
 * `invalid_config` WITHOUT echoing the input.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const imported = await import_ed25519_private_key(stored_pkcs8_base64)
 * const signer = imported.ok ? ed25519_signer({ key: imported.value, key_id: "sign-1" }) : undefined
 * ```
 */
export const import_ed25519_private_key = (pkcs8_base64: string): Promise<Result<CryptoKey, CorpusError>> =>
	import_ed25519_key(pkcs8_base64, "import_ed25519_private_key", "pkcs8", ["sign"]);
