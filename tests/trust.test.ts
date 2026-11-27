import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyChain } from "../src/audit/ledger.js";
import { GateStore } from "../src/audit/store.js";
import { newNonce, sha256, signEd25519 } from "../src/core/crypto.js";
import { evaluateTrustGate } from "../src/core/gate.js";
import { voucherMessage } from "../src/core/payment.js";
import { inspectionPolicy, quotePolicy } from "../src/core/types.js";
import type { PaymentProof } from "../src/core/types.js";
import { keyFromSeed } from "../src/concordium/registration.js";
import { fixture, prepare, publicCaller, publicProvider, REAL_TRANSFERS } from "./fixtures.js";

let f: ReturnType<typeof fixture>;
beforeEach(() => { f = fixture(); });
afterEach(() => f.cleanup());

const check = (verdict: Awaited<ReturnType<typeof evaluateTrustGate>>, id: string) =>
  verdict.checks.find((item) => item.id === id)?.code;
const run = (payment?: PaymentProof) => evaluateTrustGate(f.request(payment), f.policy, f.deps);

describe("ordered trust gate checks", () => {
  it("verifies all seven layers and records the exact receipt", async () => {
    const { proof } = await prepare(f);
    const verdict = await run(proof);
    expect(verdict.decision).toBe("ALLOW");
    expect(verdict.checks.map(({ status }) => status)).toEqual(new Array(7).fill("PASS"));
    expect(verdict.links.transaction).toContain(proof.txHash);
    expect(f.store.snapshot().entries.at(-1)).toMatchObject({
      decision: "ALLOW", token_address: f.caller.token_address, owner_account: f.caller.owner_account,
      agent_card_sha256: f.caller.metadata_hash_hex, cis8_key_bound: true, x402_tx_hash: proof.txHash,
      policy_version: f.policy.version,
    });
  });

  it("denies a missing, foreign or unavailable registry record", async () => {
    f.registry.resolve.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("upstream down"));
    expect(check(await run(), "registry")).toBe("AGENT_NOT_FOUND");
    expect(check(await run(), "registry")).toBe("REGISTRY_UNAVAILABLE");
  });

  it("blocks a revoked agent before requesting settlement", async () => {
    f.registry.isActive.mockResolvedValue({ active: false, exists: true, status: "Revoked" });
    const verdict = await run();
    expect(verdict.reasons).toContain("AGENT_REVOKED");
    expect(f.deps.finalizedTransfer).not.toHaveBeenCalled();
    expect(verdict.checks).toHaveLength(7);
  });

  it("denies different raw Agent Card bytes and an unreachable card", async () => {
    const good = await f.registry.verifyAgentCard();
    f.registry.verifyAgentCard.mockResolvedValueOnce({ ...good, fetched: { http_status: 200, sha256_hex: sha256("altered") }, match: false });
    expect((await run()).reasons).toContain("CARD_HASH_MISMATCH");
    f.registry.verifyAgentCard.mockResolvedValueOnce({ ...good, fetched: { http_status: 404, sha256_hex: sha256("404") }, match: false });
    expect((await run()).reasons).toContain("CARD_UNREACHABLE");
  });

  it("requires the Hosted badge even when the content hash matches", async () => {
    const good = await f.registry.checkBadge();
    f.registry.checkBadge.mockResolvedValueOnce({ ...good, badge_valid: false });
    expect((await run()).reasons).toContain("BADGE_INVALID");
  });

  it("skips integrity only when both card and badge checks are disabled in policy", async () => {
    const verdict = await evaluateTrustGate(f.request(), { ...quotePolicy, strictCard: false, requiresBadge: false }, f.deps);
    expect(verdict.decision).toBe("ALLOW");
    expect(check(verdict, "card")).toBe("CARD_POLICY_OPTIONAL");
  });

  it("rejects a forged key signature, a changed body and a different CIS-8 owner", async () => {
    expect((await evaluateTrustGate(f.request(undefined, newNonce()), f.policy, f.deps)).reasons).toContain("CALLER_SIGNATURE_INVALID");
    const signed = f.request();
    expect((await evaluateTrustGate({ ...signed, bodySha256: sha256("changed") }, f.policy, f.deps)).reasons).toContain("CALLER_SIGNATURE_INVALID");
    f.registry.ownerOfKey.mockResolvedValueOnce(publicProvider);
    expect((await run()).reasons).toContain("CIS8_OWNER_MISMATCH");
  });

  it("accepts a real EIP-191 secp256k1 request signature", async () => {
    const evm = fixture("ethereum");
    try {
      expect(check(await evaluateTrustGate(evm.request(), evm.policy, evm.deps), "key")).toBe("CIS8_KEY_VERIFIED");
      expect(check(await evaluateTrustGate(evm.request(undefined, newNonce()), evm.policy, evm.deps), "key")).toBe("CALLER_SIGNATURE_INVALID");
    } finally { evm.cleanup(); }
  });

  it("reports all seven inspection checks without granting the operation", async () => {
    const verdict = await evaluateTrustGate({ ...f.request(), auth: undefined, mode: "inspection" }, inspectionPolicy, f.deps);
    expect(verdict.decision).toBe("DENY");
    expect(verdict.reasons).toEqual(["CALLER_SIGNATURE_REQUIRED", "PAYMENT_PROOF_REQUIRED"]);
    expect(verdict.checks).toHaveLength(7);
  });

  it("blocks cleared wallets and missing external references after a transfer", async () => {
    f.registry.getAgentWallet.mockResolvedValueOnce({ agent_wallet: null });
    expect((await run()).reasons).toContain("AGENT_WALLET_CLEARED");
    f.caller.external_reference = null;
    expect((await run()).reasons).toContain("EXTERNAL_REFERENCE_MISSING");
  });
});

describe("x402 settlement and persistent replay control", () => {
  it.each([
    ["PAYMENT_SENDER_MISMATCH", { sender: publicProvider }],
    ["PAYMENT_RECIPIENT_MISMATCH", { recipient: publicCaller }],
    ["PAYMENT_AMOUNT_MISMATCH", { amountMicroCcd: "249999" }],
    ["PAYMENT_MEMO_MISMATCH", { memoHex: "00" }],
    ["PAYMENT_OUTSIDE_WINDOW", { blockTimeMs: 0 }],
  ])("checks the finalized transaction fields (%s)", async (reason, change) => {
    const { proof, model } = await prepare(f);
    f.deps.finalizedTransfer.mockResolvedValueOnce({ ...model, ...change });
    expect((await run(proof)).reasons).toContain(reason);
  });

  it("requires finality, exact scope, and a fresh issued challenge", async () => {
    const { proof, challenge } = await prepare(f);
    f.deps.finalizedTransfer.mockResolvedValueOnce(null);
    expect((await run(proof)).reasons).toContain("PAYMENT_TX_NOT_FINAL");
    expect((await run({ ...proof, nonce: newNonce() })).reasons).toContain("PAYMENT_CHALLENGE_UNKNOWN");
    const signed = f.request(proof);
    const expired = { ...signed, path: "/api/different-resource" };
    expect((await evaluateTrustGate(expired, f.policy, f.deps)).reasons).toContain("CALLER_SIGNATURE_INVALID");
    const priceChanged = { ...f.policy, payment: { amount: "3", ttlSeconds: 300 } };
    expect((await evaluateTrustGate(f.request(proof), priceChanged, f.deps)).reasons).toContain("PAYMENT_SCOPE_MISMATCH");
    f.now.mockReturnValue(challenge.expiresAt + 1);
    expect((await run(proof)).reasons).toContain("PAYMENT_CHALLENGE_EXPIRED");
  });

  it("does not issue two challenges for the same request nonce", async () => {
    const request = f.request();
    expect((await evaluateTrustGate(request, f.policy, f.deps)).challenge).toBeDefined();
    const duplicate = await evaluateTrustGate(request, f.policy, f.deps);
    expect(duplicate.challenge).toBeUndefined();
    expect(duplicate.reasons).toContain("CALLER_NONCE_REPLAY");
  });

  it("accepts only one concurrent submission and persists replay state across connections", async () => {
    const { proof } = await prepare(f);
    const other = new GateStore(f.directory);
    try {
      const [first, second] = await Promise.all([
        run(proof), evaluateTrustGate(f.request(proof), f.policy, { ...f.deps, store: other }),
      ]);
      expect([first.decision, second.decision].sort()).toEqual(["ALLOW", "DENY"]);
      expect([first, second].find(({ decision }) => decision === "DENY")?.reasons).toContain("PAYMENT_TX_REPLAY");
    } finally { other.close(); }
    const restarted = new GateStore(f.directory);
    try {
      const replay = await evaluateTrustGate(f.request(proof), f.policy, { ...f.deps, store: restarted });
      expect(replay.reasons).toContain("PAYMENT_TX_REPLAY");
      const nonce = { ...proof, txHash: REAL_TRANSFERS.faucet };
      expect((await run(nonce)).reasons).toContain("PAYMENT_NONCE_REPLAY");
    } finally { restarted.close(); }
  });

  it("accepts a sponsored voucher only with the trusted signature and matching final fee sponsor", async () => {
    const seed = newNonce();
    const relayer = { account: publicProvider, publicKeyHex: keyFromSeed(seed, "ed25519").public_key_hex };
    const deps = { ...f.deps, relayer };
    const start = await evaluateTrustGate(f.request(), f.policy, deps);
    const challenge = start.challenge!;
    const voucherId = newNonce();
    const txHash = REAL_TRANSFERS.funding;
    const proof: PaymentProof = { kind: "sponsored-voucher", txHash, nonce: challenge.nonce,
      voucherId, signatureHex: signEd25519(voucherMessage(challenge, txHash, voucherId), seed) };
    const otherKey = signEd25519(voucherMessage(challenge, txHash, voucherId), newNonce());
    expect((await evaluateTrustGate(f.request({ ...proof, signatureHex: otherKey }), f.policy, deps)).reasons).toContain("PAYMENT_VOUCHER_INVALID");
    const { model } = await prepare(f);
    f.deps.finalizedTransfer.mockResolvedValue({ ...model, memoHex: (await import("../src/concordium/node.js")).paymentMemoHex(challenge.nonce) });
    expect((await evaluateTrustGate(f.request(proof), f.policy, deps)).reasons).toContain("PAYMENT_SPONSOR_MISMATCH");
    const model2 = (await f.deps.finalizedTransfer(txHash))!;
    f.deps.finalizedTransfer.mockResolvedValue({ ...model2, feeSponsor: publicProvider });
    expect((await evaluateTrustGate(f.request(proof), f.policy, deps)).decision).toBe("ALLOW");
  });
});

describe("audit chain", () => {
  it("detects a one-byte change and refuses to authorize a further decision", async () => {
    await run();
    const raw = readFileSync(f.store.ledgerPath);
    expect(verifyChain(raw.toString("utf8")).valid).toBe(true);
    const first = raw.indexOf("PAYMENT_REQUIRED");
    expect(first).toBeGreaterThanOrEqual(0);
    raw[first] = 0x51;
    writeFileSync(f.store.ledgerPath, raw);
    expect(verifyChain(raw.toString("utf8"))).toMatchObject({ valid: false, invalidLine: 1 });
    expect(f.store.snapshot().integrity.valid).toBe(false);
    expect((await run()).reasons).toContain("AUDIT_UNAVAILABLE");
  });

  it("detects record truncation when given an independent checkpoint", async () => {
    await run();
    await run();
    const { integrity, raw } = f.store.snapshot();
    const truncated = raw.slice(0, raw.indexOf("\n") + 1);
    expect(verifyChain(truncated).valid).toBe(true);
    expect(verifyChain(truncated, integrity).valid).toBe(false);
  });
});
