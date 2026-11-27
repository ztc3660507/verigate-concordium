import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import { SigningKey, getBytes, hashMessage } from "ethers";
import { externalKeySchema, hex32 } from "../concordium/registry.js";
import type { ExternalKey } from "../concordium/registry.js";

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
    }
    return item;
  });
}

export function sha256(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

export function hashJson(value: unknown) {
  return sha256(canonicalJson(value));
}

export function newNonce() {
  return randomBytes(32).toString("hex");
}

export function privateEd25519(key: string) {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, Buffer.from(hex32.parse(key), "hex")]), type: "pkcs8", format: "der",
  });
}

export function ed25519PublicKey(seed: string) {
  return createPublicKey(privateEd25519(seed)).export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
}

export function signEd25519(data: Uint8Array, seed: string) {
  return sign(null, data, privateEd25519(seed)).toString("hex");
}

export function sameKey(a: ExternalKey, b: ExternalKey) {
  return a.namespace === b.namespace && a.key_type === b.key_type && a.public_key_hex === b.public_key_hex;
}

export function verifyExternalSignature(key: ExternalKey, data: Uint8Array, signatureHex: string) {
  if (!externalKeySchema.safeParse(key).success) return false;
  try {
    if (key.key_type === "ed25519") {
      if (!/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
      const publicKey = createPublicKey({
        key: Buffer.concat([SPKI_ED25519, Buffer.from(key.public_key_hex, "hex")]), type: "spki", format: "der",
      });
      return verify(null, data, publicKey, Buffer.from(signatureHex, "hex"));
    }
    if (!key.namespace.startsWith("eip155:") || !/^[0-9a-f]{130}$/i.test(signatureHex)) return false;
    const recovered = SigningKey.recoverPublicKey(hashMessage(data), "0x" + signatureHex);
    return SigningKey.computePublicKey(recovered, key.key_type === "secp256k1-compressed").slice(2).toLowerCase() === key.public_key_hex;
  } catch {
    return false;
  }
}

export function signEthereum(data: Uint8Array, privateKey: string) {
  return new SigningKey(getBytes("0x" + hex32.parse(privateKey))).sign(hashMessage(data)).serialized.slice(2);
}
