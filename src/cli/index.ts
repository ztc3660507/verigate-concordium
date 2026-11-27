import { readFileSync } from "node:fs";
import { styleText } from "node:util";
import { verifyChain } from "../audit/ledger.js";
import { AGENT_REGISTRY, explorerContract } from "../concordium/config.js";
import { agentIdentifier } from "../concordium/registry.js";
import type { Verdict } from "../core/types.js";
import { scenarioLabels, scenarioNames } from "../demo/scenarios.js";
import { buildGateway } from "../server/gateway.js";
import { createRuntime } from "../server/runtime.js";
import { prepareWallet } from "../../scripts/testnet-setup.js";

const green = (value: string) => styleText("green", value);
const red = (value: string) => styleText("red", value);
const amber = (value: string) => styleText("yellow", value);
const dim = (value: string) => styleText("dim", value);
const bold = (value: string) => styleText("bold", value);

function printVerdict(verdict: Verdict) {
  console.log(`${verdict.decision === "ALLOW" ? green("ALLOW") : red("DENY")}  ${verdict.latencyMs} ms  ${verdict.policyVersion}`);
  for (const [index, check] of verdict.checks.entries()) {
    const color = check.status === "PASS" ? green : check.status === "FAIL" ? red : check.status === "PENDING" ? amber : dim;
    console.log(`  ${index + 1}. ${color(check.status.padEnd(7))} ${check.code.padEnd(33)} ${check.detail}`);
  }
  if (verdict.agent) console.log(`  Token #${verdict.agent.token_id}  ${verdict.agent.token_address}`);
  if (verdict.links.owner) console.log(`  Owner  ${verdict.links.owner}`);
  if (verdict.links.transaction) console.log(`  Payment  ${verdict.links.transaction}`);
  if (verdict.audit) console.log(`  Ledger #${verdict.audit.sequence}  ${verdict.audit.entryHash}`);
}

function usage() {
  console.log(`VeriGate / Concordium Testnet
  inspect <token-id-or-address> [--json]
  list-testnet [limit] [offset] [--json]
  verify-agent <token-id-or-address> [--json]
  demo-scenarios [--with-sponsored]
  audit-verify [ledger.jsonl]
  build-registration <owner-account> <https-card-uri> [token-id]`);
}

async function main() {
  const [command, arg, second, third] = process.argv.slice(2).filter((value) => value !== "--json");
  const asJson = process.argv.includes("--json");
  if (!command || command === "help" || command === "--help") return usage();
  if (command === "build-registration") {
    if (!arg || !second) throw new Error("Specify an owner account and public HTTPS card URI");
    await prepareWallet(arg, second, third);
    return;
  }
  if (command === "audit-verify" && arg) {
    const integrity = verifyChain(readFileSync(arg, "utf8"));
    console.log(JSON.stringify(integrity, null, 2));
    if (!integrity.valid) process.exitCode = 1;
    return;
  }

  const runtime = createRuntime();
  if (command === "demo-scenarios") {
    const { app, scenarios } = await buildGateway(runtime);
    try {
      const [list, status] = await Promise.all([runtime.registry.listAgents(2), runtime.registry.networkStatus(), runtime.registry.contractInfo()]);
      console.log(bold("VeriGate  /  Live Testnet decision run"));
      console.log(`${list.total.toLocaleString("en-US")} indexed agents  |  Finalized height ${status.latest_block_height.toLocaleString("en-US")}`);
      console.log(`Registry <${AGENT_REGISTRY.index}, ${AGENT_REGISTRY.subindex}>  ${explorerContract()}`);
      const inspected = await runtime.inspect(runtime.evidence.provider?.tokenId ?? "1");
      console.log("\n" + bold("Live registry inspection"));
      printVerdict(inspected);
      if (!inspected.agent || inspected.checks[0]?.status !== "PASS") throw new Error("Live agent resolution failed");

      const quote = await scenarios.quote();
      if (quote.status !== 200) throw new Error("Mutual-badge quote failed: " + quote.verdict.reasons.join(", "));
      console.log("\n" + green("ALLOW") + "  Mutual-badge quote and service response signature");

      const reasons = {
        revoked: "AGENT_REVOKED", tampered: "CARD_HASH_MISMATCH", transfer: "AGENT_WALLET_CLEARED",
        forged: "CALLER_SIGNATURE_INVALID", replay: "PAYMENT_TX_REPLAY",
      };
      for (const id of scenarioNames) {
        console.log("\n" + bold(scenarioLabels[id]));
        const result = await scenarios.run(id);
        printVerdict(result.verdict);
        const expected = id === "verified" ? result.verdict.decision === "ALLOW" :
          result.verdict.decision === "DENY" && result.verdict.reasons.includes(reasons[id]);
        if (!expected || result.verdict.checks.length !== 7 || !result.verdict.audit) throw new Error("Unexpected outcome for " + id);
      }
      if (process.argv.includes("--with-sponsored")) {
        console.log("\n" + bold("Protocol 10 sponsored-fee receipt"));
        const sponsored = await scenarios.run("verified", true);
        printVerdict(sponsored.verdict);
        if (sponsored.verdict.decision !== "ALLOW" || sponsored.proof?.kind !== "sponsored-voucher") throw new Error("Sponsored receipt failed");
      }
      const chain = runtime.store.snapshot().integrity;
      if (!chain.valid) throw new Error("Audit verification failed");
      console.log(`\n${green("CHAIN VERIFIED")}  ${chain.entries} entries  ${chain.head}`);
    } finally {
      await app.close();
    }
    return;
  }

  try {
    if (command === "inspect" || command === "verify-agent") {
      const verdict = await runtime.inspect(agentIdentifier.parse(arg));
      const rest = command === "verify-agent" && verdict.agent
        ? await runtime.registry.verifyAgentCardRest(verdict.agent.token_address).catch(() => null) : undefined;
      if (asJson) {
        console.log(JSON.stringify({ ...verdict, restCard: rest }, null, 2));
      } else {
        printVerdict(verdict);
        if (rest) console.log(`  Hosted REST card match  ${rest.match ? green("true") : red("false")}`);
        for (const event of verdict.history.slice(-6)) console.log(`  ${event.event_name.padEnd(22)} ${event.ccdscan}`);
      }
      if (!verdict.agent || (command === "verify-agent" && (verdict.checks[2]?.status !== "PASS" || !rest?.match))) process.exitCode = 1;
    } else if (command === "list-testnet") {
      const limit = Number(arg ?? 15);
      const offset = Number(second ?? 0);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 || !Number.isSafeInteger(offset) || offset < 0) throw new Error("Specify a limit from 1 to 500 and a nonnegative offset");
      const list = await runtime.registry.listAgents(limit, offset);
      if (asJson) console.log(JSON.stringify(list, null, 2));
      else {
        console.log(bold(`Concordium Testnet  /  ${list.total.toLocaleString("en-US")} indexed agents`));
        for (const entry of list.agents) console.log(`  #${entry.token_id.padEnd(6)} ${(entry.status === "Active" ? green : red)(entry.status.padEnd(8))} ${entry.owner_account}`);
      }
    } else if (command === "audit-verify") {
      const chain = runtime.store.snapshot().integrity;
      console.log(JSON.stringify(chain, null, 2));
      if (!chain.valid) process.exitCode = 1;
    } else {
      usage();
      process.exitCode = 1;
    }
  } finally {
    runtime.close();
  }
}

main().catch((error: unknown) => {
  console.error(red(error instanceof Error ? error.message : "VeriGate command failed"));
  process.exitCode = 1;
});
