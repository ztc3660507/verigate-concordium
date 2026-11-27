import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { AccountAddress, ContractName, EntrypointName, ModuleReference, Parameter, getEmbeddedModuleSchema, getUpdateContractParameterSchema, TransactionKindString, TransactionSummaryType, getSummaryContractUpdateLogs } from "@concordium/web-sdk";
import { z } from "zod";
import { ConcordiumTestnetNode } from "../src/concordium/node.js";
import { createDisposableAccounts, requestFaucet, testnetIdentityProvider } from "../src/concordium/onboarding.js";
import { AGENT_REGISTRY, explorerTransaction } from "../src/concordium/config.js";
import { ConcordiumRegistry, accountAddress, hex32, signReadySchema, tokenId } from "../src/concordium/registry.js";
import { agentCardBase, buildCis8, buildMint, buildPinCard, buildWalletUpdate, keyFromSeed, registeredCard, validateUpdate } from "../src/concordium/registration.js";
import { sha256 } from "../src/core/crypto.js";

import type { SignReady } from "../src/concordium/registry.js";

const node = new ConcordiumTestnetNode();
const registry = new ConcordiumRegistry();
const origin = process.env.VERIGATE_PUBLIC_ORIGIN ?? "http://127.0.0.1:4317";
const cardPath = "public/.well-known/agent-card.json";
const localState = "keys/testnet-agents.json";
const publicEvidence = "docs-ref/verigate-testnet.json";

interface AgentEvidence {
  address: string;
  tokenId: string;
  tokenAddress: string;
  registrationTx: string;
  bindingTx?: string;
  cardTx?: string;
  walletTx?: string;
  transferTx?: string;
  revokeTx?: string;
  cardHash?: string;
  badgeValid?: boolean;
  cardUri?: string;
}
type Evidence = Partial<Record<"provider" | "caller" | "transfer" | "revoked" | "tampered", AgentEvidence>>;

function writeJson(file: string, value: unknown) {
  mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

function externalSeed(role: string) {
  mkdirSync("keys", { recursive: true, mode: 0o700 });
  const path = `keys/${role}-external.hex`;
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
  return hex32.parse(readFileSync(path, "utf8").trim());
}

async function provision() {
  const accounts = await createDisposableAccounts(node);
  const [provider, caller] = accounts;
  if (!provider || !caller) throw new Error("Two disposable Testnet accounts are required");
  const info = await node.sdk.getAccountInfo(AccountAddress.fromBase58(provider.address));
  if (info.accountAmount.microCcdAmount === 0n) {
    console.log("Testnet faucet finalized", explorerTransaction(await requestFaucet(node, provider.address)));
  }
  const peer = await node.sdk.getAccountInfo(AccountAddress.fromBase58(caller.address));
  if (peer.accountAmount.microCcdAmount < 250_000_000n) {
    const funding = await node.transfer(provider.address, caller.address, "2000000000", provider.signingKey);
    console.log("Peer funding finalized", explorerTransaction(funding.hash));
  }
  console.log(JSON.stringify({ provider: provider.address, caller: caller.address }, null, 2));
  return { provider, caller };
}

async function walletPayload(payload: SignReady, typedJson: unknown = payload.parameter_json, mustMatch = true) {
  const info = await registry.contractInfo();
  await node.assertTestnet();
  const ref = payload.contract_address.index === 12801 ? info.cis8_module_ref : info.cis8004_module_ref;
  const module = await node.sdk.getModuleSource(ModuleReference.fromHexString(ref));
  const schema = await getEmbeddedModuleSchema(module);
  if (!schema) throw new Error("The registry module does not expose a parameter schema");
  const [contract, entrypoint] = payload.receive_name.split(".");
  if (!contract || !entrypoint) throw new Error("Invalid contract receive name");
  const raw = getUpdateContractParameterSchema(schema.buffer, ContractName.fromString(contract),
    EntrypointName.fromString(entrypoint), schema.type === "unversioned" ? schema.version : undefined);
  const parameter_schema_base64 = Buffer.from(raw).toString("base64");
  const parameter_hex = Parameter.toHexString(Parameter.fromBase64SchemaType(parameter_schema_base64, typedJson));
  if (mustMatch && parameter_hex !== payload.parameter_hex) throw new Error("Live module schema disagrees with the prepared wire bytes");
  return { ...payload, parameter_json: typedJson, parameter_hex, parameter_schema_base64 };
}
async function register(publish: boolean) {
  await registry.contractInfo();
  const accounts = await provision();
  const state: Evidence = existsSync(localState) ? JSON.parse(readFileSync(localState, "utf8")) : {};
  const save = () => {
    writeJson(localState, state);
    writeJson(publicEvidence, { network: "testnet", agents: state });
  };
  const log = (name: string, hash: string) => console.log(`${name} finalized ${explorerTransaction(hash)}`);

  async function mint(role: keyof Evidence, owner: string, key: string, externalKey?: ReturnType<typeof keyFromSeed>): Promise<AgentEvidence> {
    const known = state[role];
    if (known) return known;
    const minted = await node.update(await buildMint(registry, owner, externalKey), key);
    log(`${role} CIS-8004 mint`, minted.hash);
    const { summary } = minted.outcome;
    if (summary?.type !== TransactionSummaryType.AccountTransaction || summary.transactionType !== TransactionKindString.Update) {
      throw new Error("CIS-8004 mint returned no contract update");
    }
    const events = getSummaryContractUpdateLogs(summary).filter((item) => item?.address.index === BigInt(AGENT_REGISTRY.index));
    const mintLog = events.flatMap((item) => item?.events ?? [])
      .find((item) => item && Buffer.from(item.buffer).subarray(0, 2).equals(Buffer.from([254, 8])));
    if (!mintLog) throw new Error(`CIS-8004 mint log missing, transaction ${minted.hash}`);
    const id = Buffer.from(mintLog.buffer).readBigUInt64LE(2).toString();
    const record = await registry.agentOf(id);
    if (!record || record.owner_account !== owner) throw new Error(`Minted token #${id} could not be resolved`);
    const evidence = { address: owner, tokenId: id, tokenAddress: record.token_address, registrationTx: minted.hash };
    state[role] = evidence;
    save();
    return evidence;
  }

  for (const role of ["provider", "caller"] as const) {
    const account = accounts[role];
    const seed = externalSeed(role);
    const key = keyFromSeed(seed, role === "provider" ? "ed25519" : "ethereum");
    const currentOwner = await registry.ownerOfKey(key);
    let bindingHash: string | undefined;
    if (!currentOwner) {
      const binding = await node.update(await buildCis8(registry, account.address, key, seed), account.signingKey);
      log(`${role} CIS-8 binding`, binding.hash);
      bindingHash = binding.hash;
      writeFileSync(`keys/${role}-binding.txt`, binding.hash + "\n", { mode: 0o600 });
    } else if (currentOwner !== account.address) {
      throw new Error("Disposable key is bound to an unexpected account");
    }
    const evidence = await mint(role, account.address, account.signingKey, key);
    const bindingFile = `keys/${role}-binding.txt`;
    evidence.bindingTx ??= bindingHash ?? (existsSync(bindingFile) ? readFileSync(bindingFile, "utf8").trim() : undefined);
    const agent = await registry.agentOf(evidence.tokenId);
    if (!agent) throw new Error("The new agent disappeared");
    if (!agent.agent_wallet) {
      const updated = await node.update(await buildWalletUpdate(registry, agent.token_id, account.address, account.address, account.signingKey), account.signingKey);
      evidence.walletTx = updated.hash;
      log(`${role} wallet routing`, updated.hash);
    }

    const record = await registry.agentOf(evidence.tokenId);
    if (!record) throw new Error("Agent lookup failed after wallet update");
    const card = await registeredCard(registry, role === "provider" ? "VeriGate" : "VeriGate Testnet Caller", record, origin);
    const file = role === "provider" ? cardPath : "public/.well-known/testnet-caller.json";
    mkdirSync("public/.well-known", { recursive: true });
    writeFileSync(file, card.bytes);
    const hosted = role === "provider" ? process.env.VERIGATE_PROVIDER_CARD_URI : process.env.VERIGATE_CALLER_CARD_URI;
    let uri = hosted ?? (evidence.cardHash === card.hash ? evidence.cardUri : undefined);
    if (!uri && publish) {
      const published = execFileSync("gh", ["gist", "create", file, "--desc", "VeriGate Concordium Testnet Agent Card"], {
        encoding: "utf8", timeout: 25_000, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const gist = new URL(published);
      const id = gist.pathname.split("/").at(-1);
      if (gist.origin !== "https://gist.github.com" || !id || !/^[a-f0-9]+$/.test(id)) throw new Error("GitHub returned an unexpected Gist URL");
      const details = z.object({ files: z.record(z.string(), z.object({ raw_url: z.url() })) }).parse(JSON.parse(
        execFileSync("gh", ["api", "gists/" + id], { encoding: "utf8", timeout: 25_000, stdio: ["ignore", "pipe", "pipe"] }),
      ));
      uri = details.files[file.split("/").at(-1)!]?.raw_url;
      if (!uri || new URL(uri).origin !== "https://gist.githubusercontent.com") throw new Error("The published Agent Card has no immutable raw URL");
      evidence.cardUri = uri;
      evidence.cardHash = card.hash;
      save();
    }
    if (!uri) {
      evidence.badgeValid = false;
      console.log(`${role} card staged at ${file} with SHA-256 ${card.hash}`);
      save();
      continue;
    }
    if (!uri.startsWith("https://")) throw new Error("Card hosting must use HTTPS.");
    const response = await fetch(uri, { signal: AbortSignal.timeout(12_000), redirect: "error" });
    if (!response.ok || sha256(Buffer.from(await response.arrayBuffer())) !== card.hash) throw new Error("Hosted card bytes differ from the generated card");
    evidence.cardUri = uri;
    if (record.metadata_hash_hex !== card.hash || record.agent_uri !== uri) {
      const pinned = await node.update(await buildPinCard(registry, account.address, evidence.tokenId, uri, card.hash), account.signingKey);
      evidence.cardTx = pinned.hash;
      log(`${role} Agent Card hash`, pinned.hash);
    }
    evidence.cardHash = card.hash;
    evidence.badgeValid = (await registry.checkBadge(evidence.tokenAddress)).badge_valid;
    console.log(`${role} badge ${evidence.tokenAddress} valid=${evidence.badgeValid}`);
    save();
  }

  if (!state.provider?.badgeValid || !state.caller?.badgeValid) {
    console.log("Publish the staged cards and set their HTTPS URI variables, or rerun with --publish-demo-cards.");
    return;
  }

  const { provider, caller } = accounts;
  const transferSeed = externalSeed("transfer");
  const transferKey = keyFromSeed(transferSeed, "ed25519");
  const transferBindingFile = "keys/transfer-binding.txt";
  if (!await registry.ownerOfKey(transferKey)) {
    const binding = await node.update(await buildCis8(registry, provider.address, transferKey, transferSeed), provider.signingKey);
    writeFileSync(transferBindingFile, binding.hash + "\n", { mode: 0o600 });
    log("Transfer probe CIS-8 binding", binding.hash);
  }
  const hygiene = await mint("transfer", provider.address, provider.signingKey, transferKey);
  hygiene.bindingTx ??= existsSync(transferBindingFile) ? readFileSync(transferBindingFile, "utf8").trim() : undefined;
  if (!hygiene.transferTx) {
    const payload = validateUpdate(await registry.build("build_transfer", {
      token_id: hygiene.tokenId, from: provider.address, to: caller.address, sender: provider.address,
    }, signReadySchema), provider.address, "transfer");
    const tokenBytes = Buffer.alloc(8);
    tokenBytes.writeBigUInt64LE(BigInt(hygiene.tokenId));
    const typed = z.array(z.record(z.string(), z.unknown())).length(1).parse(payload.parameter_json);
    const exact = await walletPayload(payload, [{ ...typed[0], token_id: tokenBytes.toString("hex") }], false);
    const transfer = await node.update(exact, provider.signingKey);
    hygiene.transferTx = transfer.hash;
    log("Transfer hygiene probe", transfer.hash);
    const after = await registry.agentOf(hygiene.tokenId);
    if (!after || after.owner_account !== caller.address || after.agent_wallet !== null || after.external_reference !== null) {
      throw new Error("CIS-8004 post-transfer fields did not clear as expected");
    }
    save();
  }

  const revoked = await mint("revoked", provider.address, provider.signingKey);
  if (!revoked.revokeTx) {
    const payload = validateUpdate(await registry.build("build_revoke", {
      token_id: revoked.tokenId, sender: provider.address,
    }, signReadySchema), provider.address, "revoke");
    revoked.revokeTx = (await node.update(payload, provider.signingKey)).hash;
    log("Revocation probe", revoked.revokeTx);
    save();
  }

  const tampered = await mint("tampered", provider.address, provider.signingKey);
  if (!tampered.cardTx) {
    const providerCard = state.provider;
    if (!providerCard?.cardUri) throw new Error("The public VeriGate card is needed for the integrity probe");
    const changed = JSON.stringify({ ...JSON.parse(readFileSync(cardPath, "utf8")), name: "VeriGate Integrity Probe" });
    const hash = sha256(changed);
    tampered.cardTx = (await node.update(
      await buildPinCard(registry, provider.address, tampered.tokenId, providerCard.cardUri, hash), provider.signingKey,
    )).hash;
    tampered.cardUri = providerCard.cardUri;
    tampered.cardHash = hash;
    log("Mismatched card anchor probe", tampered.cardTx);
    save();
  }
}

async function prepareWalletPayload(owner: string, uri: string, id?: string) {
  accountAddress.parse(owner);
  if (new URL(uri).protocol !== "https:") throw new Error("Supply the public HTTPS Agent Card URI");
  const seed = externalSeed("wallet");
  const key = keyFromSeed(seed, "ed25519");
  const data: Record<string, unknown> = { network: "testnet", owner, uri, externalKey: key, transactions: [] };
  if (!id) {
    const json = JSON.stringify(agentCardBase("VeriGate", origin));
    mkdirSync("data", { recursive: true });
    writeFileSync("data/registration-agent-card.json", json);
    data.metadata_hash = sha256(json);
    const binding = await registry.ownerOfKey(key);
    if (binding && binding !== owner) throw new Error("The local wallet binding belongs to another owner");
    data.transactions = binding
      ? [await buildMint(registry, owner, key, { uri, hash: data.metadata_hash as string })]
      : [await buildCis8(registry, owner, key, seed)];
  } else {
    const agent = await registry.agentOf(tokenId.parse(id));
    if (!agent || agent.owner_account !== owner) throw new Error("The supplied wallet does not own this token");
    const { bytes, hash } = await registeredCard(registry, "VeriGate", agent, origin);
    mkdirSync("data", { recursive: true });
    writeFileSync("data/registration-agent-card.json", bytes);
    data.metadata_hash = hash;
    data.transactions = [await buildPinCard(registry, owner, agent.token_id, uri, hash)];
  }
  data.transactions = await Promise.all((data.transactions as SignReady[]).map((payload) => walletPayload(payload)));
  writeJson("data/wallet-registration.json", data);
  console.log("Saved sign-ready Testnet payload and hash to data/wallet-registration.json");
  console.log("Publish the exact bytes of data/registration-agent-card.json at your supplied URL before pinning its hash.");
}

export async function prepareWallet(owner: string, uri: string, id?: string) {
  try {
    await prepareWalletPayload(owner, uri, id);
  } finally {
    node.close();
  }
}
async function main() {
  const [command = "probe", owner, uri, id] = process.argv.slice(2);
  if (command === "probe") {
    const [issuer] = await Promise.all([testnetIdentityProvider(), node.assertTestnet(), registry.contractInfo()]);
    console.log(JSON.stringify({ provider: issuer.ipInfo.ipDescription.name, issuance: issuer.metadata.issuanceStart, network: "testnet" }, null, 2));
  } else if (command === "provision") {
    await provision();
  } else if (command === "register") {
    await register(process.argv.includes("--publish-demo-cards"));
  } else if (command === "prepare-wallet" && owner && uri) {
    await prepareWalletPayload(owner, uri, id);
  } else {
    throw new Error("Usage: testnet:setup -- probe | provision | register | prepare-wallet <owner> <https-card-uri> [token-id]");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().finally(() => node.close()).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Testnet setup failed");
  process.exitCode = 1;
});
