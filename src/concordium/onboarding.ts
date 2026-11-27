import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  AccountAddress, ConcordiumHdWallet, TransactionHash, TransactionSummaryType, createCredentialPayload,
  createIdentityRequest, getAccountAddress, serializeCredentialDeploymentPayload, signCredentialTransaction,
} from "@concordium/web-sdk";
import type { IdentityObjectV1, IdentityProvider, Versioned } from "@concordium/web-sdk";
import { z } from "zod";
import { WALLET_PROXY, explorerTransaction } from "./config.js";
import { ConcordiumTestnetNode, expiryIn } from "./node.js";

const ISSUER = "https://id-service.testnet.concordium.com";
const VERIFIER = "https://id-verifier.testnet.concordium.com";
const CALLBACK = "http://127.0.0.1:4317/testnet-identity";
const SEED_FILE = "keys/testnet-seed.hex";
const issuanceEndpoint = ISSUER + "/api/v1/identity";

export async function testnetIdentityProvider() {
  const response = await fetch(WALLET_PROXY + "/v1/ip_info", { signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error("Testnet identity provider discovery failed");
  const providers = await response.json() as (IdentityProvider & { metadata: { issuanceStart: string } })[];
  const issuer = providers.find((item) => item.ipInfo.ipIdentity === 0 &&
    item.ipInfo.ipDescription.name === "Concordium testnet IP" && item.metadata.issuanceStart === issuanceEndpoint);
  if (!issuer) throw new Error("Concordium testnet issuer #0 not present at its pinned endpoint");
  return issuer;
}

function localSeed() {
  mkdirSync("keys", { recursive: true, mode: 0o700 });
  try {
    writeFileSync(SEED_FILE, randomBytes(64).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return z.string().regex(/^[0-9a-f]{128}$/).parse(readFileSync(SEED_FILE, "utf8").trim());
}

async function issueIdentity(start: URL, callbackOverride?: string): Promise<IdentityObjectV1> {
  let next = callbackOverride ? new URL(callbackOverride) : start;
  for (let step = 0; step < 8 && (next.origin === ISSUER || next.origin === VERIFIER); step++) {
    let response = await fetch(next, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    if (next.origin === VERIFIER && response.ok && /^\/api\/verify\/v1\/[0-9a-f]+\/[0-9a-f]+$/.test(next.pathname)) {
      const html = await response.text();
      const fields = new URLSearchParams();
      for (const name of ["id_cred_pub", "endpoint_version", "id_cred_pub_signature"]) {
        const value = html.match(new RegExp('name="' + name + '" value="([a-z0-9]+)"'))?.[1];
        if (!value) throw new Error("The pinned Testnet verifier form changed");
        fields.set(name, value);
      }
      if (!html.includes('action="/api/submit"') || /name="(?:username|password)"/.test(html)) {
        throw new Error("The Testnet verifier requires an interactive form");
      }
      // The official Testnet simulator accepts test attributes without identity documents.
      fields.set("firstName", "VeriGate");
      fields.set("lastName", "Testnet");
      const now = new Date();
      fields.set("expiry", String(now.getUTCFullYear() + 1) + "-" + String(now.getUTCMonth() + 1).padStart(2, "0"));
      response = await fetch(VERIFIER + "/api/submit", {
        method: "POST", body: fields, redirect: "manual", signal: AbortSignal.timeout(15_000),
      });
    }
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) {
      throw new Error(`Testnet issuer returned HTTP ${response.status} at ${next.pathname}. See the Wallet for Web fallback.`);
    }
    next = new URL(location, next);
  }
  if (next.origin + next.pathname !== CALLBACK) throw new Error("Testnet identity redirect did not reach the expected callback");
  const code = new URLSearchParams(next.hash.slice(1)).get("code_uri");
  if (!code) throw new Error("Testnet identity redirect had no code_uri");
  const identity = new URL(code, ISSUER);
  if (identity.origin !== ISSUER) throw new Error("Unexpected identity retrieval origin");
  for (let attempt = 0; attempt < 16; attempt++) {
    const response = await fetch(identity, { redirect: "error", signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error(`Testnet identity retrieval returned HTTP ${response.status}`);
    const result = await response.json() as { status: string; token?: { identityObject?: Versioned<IdentityObjectV1> } };
    if (result.status === "done" && result.token?.identityObject?.v === 0) return result.token.identityObject.value;
    if (result.status !== "pending") throw new Error(`Testnet identity issuance ended with status ${result.status}`);
    await new Promise((resolve) => setTimeout(resolve, 1250));
  }
  throw new Error("Testnet identity issuance is still pending");
}

export async function createDisposableAccounts(node: ConcordiumTestnetNode, callbackOverride?: string) {
  await node.assertTestnet();
  const seed = localSeed();
  const wallet = ConcordiumHdWallet.fromHex(seed, "Testnet");
  const [issuer, globalContext] = await Promise.all([testnetIdentityProvider(), node.sdk.getCryptographicParameters()]);
  const ip = issuer.ipInfo.ipIdentity;
  const identityIndex = 0;
  const accounts = [0, 1].map((index) => {
    const credentialId = wallet.getCredentialId(ip, identityIndex, index, globalContext).toString("hex");
    return { index, credentialId, address: getAccountAddress(credentialId).address,
      signingKey: wallet.getAccountSigningKey(ip, identityIndex, index).toString("hex") };
  });

  const exists = async (address: string) => {
    try {
      await node.sdk.getAccountInfo(AccountAddress.fromBase58(address));
      return true;
    } catch (error) {
      const code = (error as { code?: string | number }).code;
      if (code === "NOT_FOUND" || code === 5) return false;
      throw error;
    }
  };
  const missing = [];
  for (const account of accounts) if (!await exists(account.address)) missing.push(account);
  if (missing.length) {
    const identityInput = { arsInfos: issuer.arsInfos, ipInfo: issuer.ipInfo, globalContext, identityIndex };
    const identityRequest = createIdentityRequest({
      ...identityInput, arThreshold: Math.max(1, Math.min(Object.keys(issuer.arsInfos).length - 1, 255)), seed, net: "Testnet",
    });
    const start = new URL(issuanceEndpoint);
    start.search = new URLSearchParams({
      scope: "identity", response_type: "code", redirect_uri: CALLBACK, state: JSON.stringify({ idObjectRequest: identityRequest }),
    }).toString();
    const object = await issueIdentity(start, callbackOverride);

    for (const account of missing) {
      const expiry = expiryIn(360);
      const cdi = createCredentialPayload({
        ...identityInput, idObject: object, seedAsHex: seed, net: "Testnet", credNumber: account.index, revealedAttributes: [],
      }, expiry);
      if (cdi.unsignedCdi.credId !== account.credentialId) throw new Error("Credential derivation changed");
      const signature = await signCredentialTransaction(cdi, account.signingKey);
      const submitted = await node.sdk.sendCredentialDeploymentTransaction(serializeCredentialDeploymentPayload([signature], cdi), expiry);
      const txHash = TransactionHash.toHexString(submitted);
      console.log(`Credential ${account.index} submitted ${explorerTransaction(txHash)}`);
      const result = await node.waitForFinalized(submitted);
      if (result.summary?.type !== TransactionSummaryType.AccountCreation || result.summary.address.address !== account.address) {
        throw new Error(`Unexpected credential outcome for ${txHash}`);
      }
      writeFileSync(`keys/account-${account.index}-creation.txt`, txHash + "\n", { mode: 0o600 });
    }
  }
  return accounts;
}

export async function requestFaucet(node: ConcordiumTestnetNode, account: string) {
  await node.assertTestnet();
  const address = AccountAddress.fromBase58(account);
  const response = await fetch(WALLET_PROXY + "/v0/testnetGTUDrop/" + address.address, {
    method: "PUT", signal: AbortSignal.timeout(20_000), redirect: "error",
  });
  if (!response.ok) throw new Error(`Testnet faucet returned HTTP ${response.status}`);
  const receipt = z.object({ submissionId: z.string().regex(/^[0-9a-f]{64}$/i) }).parse(await response.json());
  const result = await node.waitForFinalized(TransactionHash.fromHexString(receipt.submissionId));
  if (!result.summary || !("transfer" in result.summary) || result.summary.transfer.to.address !== address.address) {
    throw new Error("Testnet faucet transfer did not settle to the expected recipient");
  }
  writeFileSync("keys/faucet-transaction.txt", receipt.submissionId + "\n", { mode: 0o600 });
  return receipt.submissionId;
}
