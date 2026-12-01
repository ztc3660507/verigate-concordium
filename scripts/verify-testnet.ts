import assert from "node:assert/strict";
import {
  BlockHash, Parameter, ReceiveName, TransactionHash, TransactionKindString,
  TransactionSummaryType, cborDecode, tokenAddressFromBase58,
} from "@concordium/web-sdk";
import record from "../docs-ref/verigate-testnet.json" with { type: "json" };
import decisions from "../web/src/recorded-decisions.json" with { type: "json" };
import { AGENT_REGISTRY, KEY_REGISTRY, explorerTransaction } from "../src/concordium/config.js";
import { ConcordiumTestnetNode } from "../src/concordium/node.js";
import { ConcordiumRegistry, externalReferenceSchema } from "../src/concordium/registry.js";

const { provider, caller, transfer, revoked, tampered } = record.agents;
const registry = new ConcordiumRegistry();
const node = new ConcordiumTestnetNode();
type PublishedAgent = { tokenId: string; tokenAddress: string; address: string };

async function liveAgent(item: PublishedAgent) {
  const agent = await registry.resolve(item.tokenAddress);
  assert(agent && agent.token_id === item.tokenId, `Registry identity mismatch for #${item.tokenId}`);
  return agent;
}

async function receipt(hash: string) {
  await node.assertTestnet();
  const status = await node.sdk.getBlockItemStatus(TransactionHash.fromHexString(hash));
  assert(status?.status === "finalized", "Transaction has not finalized");
  const { blockHash, summary } = status.outcome;
  assert(summary?.type === TransactionSummaryType.AccountTransaction, "Missing finalized account transaction");
  assert.equal(TransactionHash.toHexString(summary.hash), hash, "Receipt hash mismatch");
  const block = await node.sdk.getBlockInfo(blockHash);
  assert(block.finalized, "Receipt block has not finalized");
  return {
    summary, blockHash: BlockHash.toHexString(blockHash),
    blockHeight: block.blockHeight.toString(), protocolVersion: block.protocolVersion,
  };
}

type Receipt = Awaited<ReturnType<typeof receipt>>;

async function registryEvent(item: PublishedAgent, tx: Receipt, entrypoint: string, eventName: string) {
  const { summary } = tx;
  assert(summary.transactionType === TransactionKindString.Update, "Expected a successful contract update");
  assert.equal(summary.sender.address, item.address, "Unexpected registry transaction sender");
  const updated = summary.events.some(event => event?.tag === "Updated" &&
    event.address.index === BigInt(AGENT_REGISTRY.index) && event.address.subindex === BigInt(AGENT_REGISTRY.subindex) &&
    event.receiveName.value === `CIS-8004.${entrypoint}`);
  assert(updated, `Missing CIS-8004.${entrypoint} update on the Testnet registry`);
  const history = await registry.agentHistory(item.tokenId);
  assert(history.events.some(event => event.event_name === eventName &&
    event.tx_hash === TransactionHash.toHexString(summary.hash) && String(event.block_height) === tx.blockHeight),
  `No matching ${eventName} event for #${item.tokenId} in the finalized block`);
}

async function identity(item: typeof provider, tx: Receipt, ethereum: boolean) {
  const [agent, badge] = await Promise.all([liveAgent(item), registry.checkBadge(item.tokenAddress)]);
  await registryEvent(item, tx, "register", "Mint");
  assert(agent.status === "Active" && agent.owner_account === item.address, "Agent is inactive or the owner changed");
  assert(badge.badge_valid && badge.token_address === item.tokenAddress && badge.token_id === item.tokenId &&
    badge.on_chain.status === "Active" && badge.on_chain.owner_account === agent.owner_account &&
    badge.card_sha256 === item.cardHash && badge.on_chain.metadata_hash_hex === item.cardHash,
  "Badge, owner or card hash mismatch");
  const { contract_address, key } = externalReferenceSchema.parse(agent.external_reference);
  assert.deepEqual(contract_address, KEY_REGISTRY, "Wrong CIS-8 contract");
  if (ethereum) {
    assert(key.namespace === "eip155:11155111" && key.key_type.startsWith("secp256k1-"), "Expected an Ethereum secp256k1 key");
  } else {
    assert(key.key_type === "ed25519", "Expected an Ed25519 key");
  }
  assert.equal(await registry.ownerOfKey(key), agent.owner_account, "CIS-8 key owner mismatch");
  return { detail: `Active, badge verified, ${key.key_type} owner matched`, owner: agent.owner_account, key };
}

async function clearedWallet(tx: Receipt) {
  await registryEvent(transfer, tx, "transfer", "Transfer");
  const agent = await liveAgent(transfer);
  assert.equal(agent.owner_account, caller.address, "Transferred token has the wrong owner");
  assert.equal(agent.agent_wallet, null, "Transferred token still has a payment wallet");
  // The hosted client normalizes an omitted wallet to null. Confirm an explicit None on-chain.
  const { contract, id } = tokenAddressFromBase58(transfer.tokenAddress);
  const { lastFinalizedBlock } = await node.sdk.getConsensusStatus();
  const wallet = await node.sdk.invokeContract({
    contract, method: ReceiveName.fromString("CIS-8004.getAgentWallet"),
    parameter: Parameter.fromHexString("08" + id), // CIS-2 length-prefixed, eight-byte token ID
  }, lastFinalizedBlock);
  assert(wallet.tag === "success" && wallet.returnValue?.toString() === "00", "Contract did not return None for agent_wallet");
  return { detail: "AGENT_WALLET_CLEARED", owner: agent.owner_account, agentWallet: null };
}

async function revocation(tx: Receipt) {
  await registryEvent(revoked, tx, "revoke", "Revoked");
  const agent = await liveAgent(revoked);
  assert.equal(agent.status, "Revoked", "Agent is not revoked");
  return { detail: "AGENT_REVOKED", status: agent.status };
}

async function cardMismatch(tx: Receipt) {
  await registryEvent(tampered, tx, "setAgentURI", "URIUpdated");
  const [agent, card] = await Promise.all([liveAgent(tampered), registry.verifyAgentCardRest(tampered.tokenAddress)]);
  assert(agent.metadata_hash_hex === tampered.cardHash && card.on_chain_hash_hex === agent.metadata_hash_hex &&
    card.token_id === tampered.tokenId && card.on_chain_uri === tampered.cardUri, "Card anchor or URI mismatch");
  const fetchedHash = card.fetched?.sha256_hex;
  assert(card.fetched?.http_status === 200 && fetchedHash, "Hosted verifier could not fetch and hash the card");
  assert(card.match === false && fetchedHash !== agent.metadata_hash_hex, "Fetched card matches the on-chain anchor");
  return { detail: "CARD_HASH_MISMATCH", anchor: agent.metadata_hash_hex, fetchedHash };
}

async function settlement({ summary, protocolVersion }: Receipt, sponsored: boolean) {
  assert(summary.transactionType === TransactionKindString.TransferWithMemo, "Expected a successful CCD transfer with memo");
  const [payer, payee] = await Promise.all([liveAgent(caller), liveAgent(provider)]);
  assert(summary.sender.address === payer.owner_account && payer.owner_account === caller.address, "Wrong transfer sender");
  assert(summary.transfer.to.address === payee.owner_account && payee.owner_account === provider.address, "Wrong transfer recipient");
  assert.equal(summary.transfer.amount.microCcdAmount, 250_000n, "Incorrect transfer amount");
  const memo = cborDecode(Buffer.from(summary.memo.memo, "hex"));
  assert(typeof memo === "string" && /^verigate:x402:[a-f0-9]{64}$/.test(memo), "Missing VeriGate x402 challenge memo");
  if (sponsored) {
    assert.equal(protocolVersion, 10n, "Expected a Protocol-10 settlement block");
    assert(summary.sponsor?.sponsor.address === payee.owner_account && payee.owner_account !== payer.owner_account,
      "Provider must sponsor the caller's transfer");
    assert(summary.cost === 0n && summary.sponsor.cost.microCcdAmount > 0n, "Expected only the sponsor to pay a fee");
  } else {
    assert(summary.sponsor === undefined && summary.cost > 0n, "Expected only the caller to pay a fee");
  }
  return {
    detail: `250,000 microCCD, ${sponsored ? "provider" : "caller"} paid fee`,
    sender: summary.sender.address, recipient: summary.transfer.to.address,
    amountMicroCcd: summary.transfer.amount.microCcdAmount.toString(), protocolVersion: protocolVersion.toString(), memo,
    feePayer: summary.sponsor?.sponsor.address ?? summary.sender.address,
    senderFeeMicroCcd: summary.cost.toString(), sponsorFeeMicroCcd: (summary.sponsor?.cost.microCcdAmount ?? 0n).toString(),
  };
}

async function check(name: string, hash: string, verify: (tx: Receipt) => Promise<{ detail: string }>) {
  const start = performance.now();
  let blockHeight: string | null = null;
  let blockHash: string | null = null;
  const source = { name, hash, url: explorerTransaction(hash) };
  try {
    assert.equal(record.network, "testnet", "Unexpected network in the published agent record");
    const tx = await receipt(hash);
    ({ blockHeight, blockHash } = tx);
    const evidence = await verify(tx);
    return { ...source, pass: true, blockHeight, blockHash, elapsedMs: Math.round(performance.now() - start), ...evidence };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ...source, pass: false, blockHeight, blockHash, elapsedMs: Math.round(performance.now() - start), detail };
  }
}

try {
  const start = performance.now();
  const checks = [
    await check("Provider #1536", provider.registrationTx, tx => identity(provider, tx, false)),
    await check("Cross-chain caller #1537", caller.registrationTx, tx => identity(caller, tx, true)),
    await check("Post-transfer #1538", transfer.transferTx, clearedWallet),
    await check("Revocation #1539", revoked.revokeTx, revocation),
    await check("Tampered card #1540", tampered.cardTx, cardMismatch),
    await check("Direct x402", decisions.verified.x402_tx_hash, tx => settlement(tx, false)),
    await check("Protocol-10 sponsored x402", decisions.sponsored.x402_tx_hash, tx => settlement(tx, true)),
  ];
  const passed = checks.filter(row => row.pass).length;
  const elapsedMs = Math.round(performance.now() - start);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ network: record.network, passed, total: checks.length, elapsedMs, checks }, null, 2));
  } else {
    console.log("VeriGate | Concordium Testnet\n");
    console.log("Result  Check                       Finalized block      ms  Evidence");
    for (const row of checks) {
      console.log(`[${row.pass ? "PASS" : "FAIL"}]  ${row.name.padEnd(26)}  ${(row.blockHeight ?? "-").padStart(15)}  ${String(row.elapsedMs).padStart(6)}  ${row.detail}`);
      console.log(`        ${row.url}`);
    }
    console.log(`\n${passed}/${checks.length} passed in ${elapsedMs} ms`);
  }
  process.exitCode = passed === checks.length ? 0 : 1;
} finally {
  node.close();
}
