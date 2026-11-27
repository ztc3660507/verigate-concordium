import { useEffect, useState } from "react";
import * as CcdAmount from "@concordium/web-sdk/types/CcdAmount";
import * as ContractAddress from "@concordium/web-sdk/types/ContractAddress";
import * as Energy from "@concordium/web-sdk/types/Energy";
import * as ReceiveName from "@concordium/web-sdk/types/ReceiveName";
import type { AccountTransactionType } from "@concordium/web-sdk";
import { detectConcordiumProvider, SchemaType } from "@concordium/browser-wallet-api-helpers";
import type { SmartContractParameters } from "@concordium/browser-wallet-api-helpers";
import { KeyRound, WalletCards } from "lucide-react";
import { TESTNET_GENESIS, explorerTransaction } from "../../src/concordium/config";
import { api } from "./api";
import { CopyButton, ErrorText, ExternalLink, Notice } from "./components";

const updateContract = 2 satisfies AccountTransactionType.Update;

interface Payload {
  receive_name: string;
  contract_address: { index: number; subindex: number };
  sender: string;
  suggested_energy: number | string;
  parameter_hex: string;
  parameter_json: SmartContractParameters;
  parameter_schema_base64: string;
}
interface Prepared { network: "testnet"; owner: string; uri: string; metadata_hash: string; hostedMatches: boolean; transactions: Payload[] }

export default function WalletSetup({ token }: { token: string }) {
  const [prepared, setPrepared] = useState<Prepared>();
  const [error, setError] = useState<unknown>();
  const [submitting, setSubmitting] = useState(false);
  const [hash, setHash] = useState<string>();
  useEffect(() => {
    void api<Prepared>("/api/setup/wallet", { token }).then(setPrepared).catch(setError);
  }, [token]);

  async function sign(payload: Payload) {
    setSubmitting(true);
    setError(undefined);
    try {
      const chain = payload.contract_address;
      const permitted = chain.subindex === 0 && (chain.index === 12801 && payload.receive_name.endsWith(".registerExternalKey") ||
        chain.index === 12802 && /\.(register|setAgentURI|setAgentWallet)$/.test(payload.receive_name));
      if (!permitted || !prepared || payload.sender !== prepared.owner) throw new Error("Unexpected Testnet wallet transaction.");

      const wallet = await detectConcordiumProvider().catch(() => { throw new Error("Install or unlock Concordium Wallet for Web, then try again."); });
      if (await wallet.getSelectedChain() !== TESTNET_GENESIS) throw new Error("Select Concordium Testnet in the wallet.");
      const accounts = await wallet.requestAccounts();
      if (!accounts.includes(payload.sender)) throw new Error("Connect the Testnet owner account used to prepare this payload.");
      const tx = await wallet.sendTransaction(payload.sender, updateContract, {
        address: ContractAddress.create(chain.index, chain.subindex),
        amount: CcdAmount.fromMicroCcd(0n),
        receiveName: ReceiveName.fromString(payload.receive_name),
        maxContractExecutionEnergy: Energy.create(BigInt(payload.suggested_energy)),
      }, payload.parameter_json, { type: SchemaType.Parameter, value: payload.parameter_schema_base64 });
      setHash(tx);
    } catch (issue) {
      setError(issue);
    } finally {
      setSubmitting(false);
    }
  }

  return <>
    <div className="page-heading"><div><h1>Wallet setup</h1><p>Sign a prepared registration in Concordium Wallet for Web.</p></div></div>
    <section className="panel wallet-panel"><div className="panel-heading"><div><h2>Prepared transaction</h2><p>CIS-8 binding, CIS-8004 mint or Agent Card update</p></div><WalletCards size={20} /></div>
      {error ? <ErrorText error={error} /> : !prepared && <Notice>Looking for a prepared Testnet registration…</Notice>}
      {!prepared && <div className="wallet-command"><code>npm run cli -- build-registration &lt;owner&gt; &lt;https-card-uri&gt; [token-id]</code></div>}
      {prepared && <>
        <dl className="wallet-fields"><div><dt>Testnet owner</dt><dd>{prepared.owner}<CopyButton value={prepared.owner} /></dd></div>
          <div><dt>Agent Card SHA-256</dt><dd>{prepared.metadata_hash}<CopyButton value={prepared.metadata_hash} /></dd></div></dl>
        {!prepared.hostedMatches && <Notice>Publish the exact card bytes at the prepared HTTPS URI, then reload this page.</Notice>}
        {prepared.transactions.map((payload) => <div className="wallet-action" key={payload.receive_name}>
          <span className="mono">{payload.receive_name}</span>
          <button className="button primary" disabled={submitting || !!hash || !prepared.hostedMatches} onClick={() => { void sign(payload); }}><KeyRound size={15} />{submitting ? "Waiting for wallet" : "Sign in wallet"}</button>
        </div>)}
        {hash && <Notice>Wallet submitted the transaction. <ExternalLink href={explorerTransaction(hash)}>Check finality on CCDScan</ExternalLink></Notice>}
      </>}
    </section>
  </>;
}
