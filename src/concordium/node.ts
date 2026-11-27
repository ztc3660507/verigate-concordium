import {
  AccountAddress, AccountTransactionType, BlockHash, CcdAmount, ConcordiumGRPCClient, ContractAddress, DataBlob, Energy,
  Parameter, ReceiveName, Transaction, TransactionExpiry, TransactionHash, TransactionKindString,
  TransactionSummaryType, buildBasicAccountSigner, cborEncode, signTransaction,
} from "@concordium/web-sdk";
import type { AccountTransaction } from "@concordium/web-sdk";
import { credentials } from "@concordium/web-sdk/nodejs";
import { GrpcTransport } from "@protobuf-ts/grpc-transport";
import { TESTNET_GENESIS, TESTNET_NODE } from "./config.js";
import { hex32 } from "./registry.js";
import type { SignReady } from "./registry.js";

const endpoint = new URL(TESTNET_NODE);

function isNotFound(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "NOT_FOUND" || error.code === 5);
}
export interface FinalTransfer {
  hash: string;
  sender: string;
  recipient: string;
  amountMicroCcd: string;
  blockTimeMs: number;
  memoHex: string | null;
  blockHash: string;
  feeSponsor: string | null;
}

export class ConcordiumTestnetNode {
  private readonly transport = new GrpcTransport({ host: endpoint.host, channelCredentials: credentials.createSsl(), timeout: 9000 });
  readonly sdk = new ConcordiumGRPCClient(this.transport);
  private checked?: Promise<void>;

  close() { this.transport.close(); }

  assertTestnet() {
    return this.checked ??= this.sdk.getConsensusStatus().then(({ genesisBlock }) => {
      if (BlockHash.toHexString(genesisBlock) !== TESTNET_GENESIS) throw new Error("Unexpected Concordium genesis");
    }).catch((error: unknown) => {
      this.checked = undefined;
      throw error;
    });
  }

  async finalizedTransfer(inputHash: string): Promise<FinalTransfer | null> {
    await this.assertTestnet();
    const hash = hex32.parse(inputHash);
    const status = await this.sdk.getBlockItemStatus(TransactionHash.fromHexString(hash)).catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
    if (status?.status !== "finalized") return null;
    const { blockHash, summary } = status.outcome;
    if (!summary || summary.type !== TransactionSummaryType.AccountTransaction ||
        (summary.transactionType !== TransactionKindString.Transfer && summary.transactionType !== TransactionKindString.TransferWithMemo) ||
        TransactionHash.toHexString(summary.hash) !== hash) return null;
    const block = await this.sdk.getBlockInfo(blockHash);
    return {
      hash, sender: summary.sender.address, recipient: summary.transfer.to.address,
      amountMicroCcd: summary.transfer.amount.microCcdAmount.toString(),
      memoHex: summary.transactionType === TransactionKindString.TransferWithMemo ? summary.memo.memo.toLowerCase() : null,
      blockTimeMs: block.blockSlotTime.valueOf(),
      blockHash: BlockHash.toHexString(blockHash),
      feeSponsor: summary.sponsor?.sponsor.address ?? null,
    };
  }

  async update(payload: SignReady, key: string) {
    const nonce = await this.getNonce(payload.sender);
    return this.submit({
      type: AccountTransactionType.Update,
      header: { sender: AccountAddress.fromBase58(payload.sender), nonce, expiry: expiryIn(120) },
      payload: {
        address: ContractAddress.create(payload.contract_address.index, payload.contract_address.subindex),
        amount: CcdAmount.fromMicroCcd(0n),
        receiveName: ReceiveName.fromString(payload.receive_name),
        message: Parameter.fromHexString(payload.parameter_hex),
        maxContractExecutionEnergy: Energy.create(BigInt(payload.suggested_energy)),
      },
    }, key);
  }

  async transfer(sender: string, recipient: string, amount: string, key: string, memo?: string) {
    const nonce = await this.getNonce(sender);
    return this.submit({
      type: memo ? AccountTransactionType.TransferWithMemo : AccountTransactionType.Transfer,
      header: { sender: AccountAddress.fromBase58(sender), nonce, expiry: expiryIn(120) },
      payload: {
        toAddress: AccountAddress.fromBase58(recipient), amount: CcdAmount.fromMicroCcd(BigInt(amount)),
        ...(memo ? { memo: new DataBlob(Uint8Array.from(cborEncode(memo)).buffer) } : {}),
      },
    }, key);
  }

  private async getNonce(sender: string) {
    await this.assertTestnet();
    return (await this.sdk.getNextAccountNonce(AccountAddress.fromBase58(sender))).nonce;
  }

  private async submit(transaction: AccountTransaction, ed25519KeyHex: string) {
    const signature = await signTransaction(transaction, buildBasicAccountSigner(ed25519KeyHex));
    const hash = await this.sdk.sendAccountTransaction(transaction, signature);
    return this.waitForSuccess(hash);
  }

  async sponsoredTransfer(sender: string, recipient: string, amount: string, senderKey: string, memo: string,
    sponsor: { account: string; signingKey: string }) {
    const nonce = await this.getNonce(sender);
    const unsigned = Transaction.transfer({
      toAddress: AccountAddress.fromBase58(recipient), amount: CcdAmount.fromMicroCcd(BigInt(amount)),
      memo: new DataBlob(Uint8Array.from(cborEncode(memo)).buffer),
    }).addMetadata({ sender: AccountAddress.fromBase58(sender), nonce, expiry: expiryIn(120) })
      .addSponsor(AccountAddress.fromBase58(sponsor.account)).build();
    const withSponsor = await Transaction.sponsor(unsigned, buildBasicAccountSigner(sponsor.signingKey));
    const signed = await Transaction.sign(withSponsor, buildBasicAccountSigner(senderKey));
    return this.waitForSuccess(await this.sdk.sendTransaction(Transaction.finalize(signed)));
  }

  async waitForFinalized(hash: TransactionHash.Type, timeoutMs = 70_000) {
    const deadline = Date.now() + timeoutMs;
    do {
      const state = await this.sdk.getBlockItemStatus(hash).catch((error: unknown) => {
        if (isNotFound(error)) return null;
        throw error;
      });
      if (state?.status === "finalized") return state.outcome;
      await new Promise((resume) => setTimeout(resume, Math.max(0, Math.min(1_250, deadline - Date.now()))));
    } while (Date.now() < deadline);
    throw new Error("The Testnet transaction has not finalized");
  }
  private async waitForSuccess(hash: TransactionHash.Type) {
    const hashHex = TransactionHash.toHexString(hash);
    const outcome = await this.waitForFinalized(hash).catch(() => {
      throw new Error(`Testnet submitted ${hashHex}. Finality is still unknown. Check CCDScan before retrying.`);
    });
    if (!outcome.summary || outcome.summary.type !== TransactionSummaryType.AccountTransaction ||
        outcome.summary.transactionType === TransactionKindString.Failed) {
      const reason = outcome.summary && "rejectReason" in outcome.summary ? outcome.summary.rejectReason : null;
      throw new Error(`Testnet transaction ${hashHex} rejected: ${JSON.stringify(reason && "tag" in reason ? { tag: reason.tag, code: "rejectReason" in reason ? reason.rejectReason : undefined } : null)}`);
    }
    return { hash: hashHex, outcome };
  }
}

export function expiryIn(seconds: number) {
  return TransactionExpiry.fromDate(new Date(Date.now() + seconds * 1000));
}

export function paymentMemo(nonce: string) {
  return `verigate:x402:${nonce}`;
}

export function paymentMemoHex(nonce: string) {
  return Buffer.from(cborEncode(paymentMemo(nonce))).toString("hex");
}
