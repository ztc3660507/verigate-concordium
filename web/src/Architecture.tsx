import { ArrowUpRight, CornerDownRight } from "lucide-react";
import { explorerTransaction } from "../../src/concordium/config";
import proofs from "../../docs-ref/verigate-testnet.json";
import registryPlate from "./art/registry.svg";
import signaturePlate from "./art/signature.svg";
import settlementPlate from "./art/settlement.svg";
import receiptPlate from "./art/receipt.svg";

export function ProofStrip() {
  return <div className="proof-strip"><div className="shell proof-inner">
    <span className="protocols">CIS-8 <i>·</i> x402 <i>·</i> Protocol-10 Sponsored</span>
    <div className="mint-links"><span>Finalized mints</span>
      {(["provider", "caller"] as const).map((role) => {
        const agent = proofs.agents[role];
        return <a key={role} href={explorerTransaction(agent.registrationTx)} target="_blank" rel="noreferrer">
          <code>#{agent.tokenId}</code> {role}<ArrowUpRight size={13} />
        </a>;
      })}
    </div>
  </div></div>;
}

const gates = [
  { title: "Registry & card hash", detail: "CIS-8004 agent · CIS-8 key registry", plate: registryPlate },
  { title: "Cross-chain signature", detail: "Ed25519 or EVM secp256k1", plate: signaturePlate },
  { title: "x402 settlement", detail: "Direct CCD or Protocol-10 sponsored", plate: settlementPlate },
  { title: "Signed decision receipt", detail: "Response attestation · SHA-256 ledger", plate: receiptPlate },
];

export function GatePipeline() {
  return <section className="architecture" aria-labelledby="architecture-title">
    <div className="plate-caption"><h2 id="architecture-title"><CornerDownRight size={17} />Verification pipeline</h2>
      <span>4 gates <i>/</i> 7 checks</span></div>
    <ol className="gates">{gates.map((gate, index) => <li key={gate.title}>
      <div className="drawing"><img src={gate.plate} alt="" /></div>
      <h3><span>0{index + 1}</span>{gate.title}</h3>
      <p>{gate.detail}</p>
    </li>)}</ol>
  </section>;
}
