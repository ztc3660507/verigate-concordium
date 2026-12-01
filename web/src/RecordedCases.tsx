import { useState } from "react";
import type { LucideIcon } from "lucide-react";
import { Archive, ShieldCheck } from "lucide-react";
import { explorerTransaction } from "../../src/concordium/config";
import type { ScenarioId } from "./api";
import { ExternalLink, Tag } from "./components";
import records from "./recorded-decisions.json";

type Case = { id: ScenarioId; title: string; text: string; icon: LucideIcon; expect: string };

export function RecordedCases({ cases }: { cases: readonly Case[] }) {
  const [selected, setSelected] = useState<ScenarioId>("verified");
  const [sponsored, setSponsored] = useState(false);
  const entry = sponsored && selected === "verified" ? records.sponsored
    : sponsored && selected === "replay" ? records.sponsoredReplay : records[selected];
  const isPayment = selected === "verified" || selected === "replay";
  return <div className="playground-layout">
    <section className="panel"><div className="panel-heading"><div><h2>Recorded scenarios</h2><p>Inspect a previous Testnet run</p></div><Archive size={18} /></div>
      {cases.map((item) => <button key={item.id} className="scenario-row" aria-pressed={item.id === selected} onClick={() => setSelected(item.id)}>
        <span className="scenario-icon"><item.icon size={17} /></span><span><strong>{item.title}</strong><small>{item.text}</small></span>
        <Tag tone={records[item.id].decision === "ALLOW" ? "green" : "danger"}>{records[item.id].decision}</Tag></button>)}
      {isPayment && <div className="sponsor"><label><input type="checkbox" checked={sponsored} onChange={event => setSponsored(event.target.checked)} /> Show fee-sponsored fixture</label></div>}
    </section>
    <section className="panel"><div className="panel-heading"><div><h2>{cases.find(item => item.id === selected)?.title}</h2><p>Archived decision · Testnet</p></div>
      <Tag tone={entry.decision === "ALLOW" ? "green" : "danger"} dot>{entry.decision}</Tag></div>
      <div className="record-fields"><dl>
        <dt>Caller token address</dt><dd>{entry.token_address}</dd>
        <dt>Recorded at (UTC)</dt><dd>{entry.timestamp}</dd>
        <dt>Audit sequence</dt><dd>#{entry.sequence}</dd>
        <dt>Decision reasons</dt><dd>{entry.reason_codes.length ? entry.reason_codes.join(" · ") : "All required checks passed"}</dd>
        <dt>Entry hash</dt><dd>{entry.entryHash}</dd>
      </dl></div>
      {entry.x402_tx_hash && <div className="receipt"><ShieldCheck size={18} /><div><strong>{sponsored ? "Protocol-10 fee-sponsored transfer" : "Direct CCD transfer"}</strong><small className="mono">250,000 microCCD</small></div><ExternalLink href={explorerTransaction(entry.x402_tx_hash)}>View settlement</ExternalLink></div>}
    </section>
  </div>;
}
