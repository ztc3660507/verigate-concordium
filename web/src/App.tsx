import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  Activity, ArrowLeft, ArrowRight, Atom, BadgeCheck, Blocks, CircleHelp, Database, Download, ExternalLink as LinkIcon,
  FileCheck2, Fingerprint, FlaskConical, Grid2X2, History, KeyRound, Layers3, RefreshCw, Search, Shield, WalletCards, Zap,
} from "lucide-react";
import { GatePipeline, ProofStrip } from "./Architecture";
import { RecordedCases } from "./RecordedCases";
import brandMark from "./art/verigate.svg";
import { api, ApiError, ccd, compact, downloadAudit, exactNumber, labelFor } from "./api";
import type { AgentList, AuditData, Health, Inspection, ScenarioId, ScenarioRun } from "./api";
import { CheckList, CopyButton, ErrorText, ExternalLink, LoadingChecks, Notice, Tag } from "./components";

type Tab = "inspector" | "playground" | "audit" | "wallet";
const pages = [
  ["inspector", "Live inspector", Grid2X2],
  ["playground", "Trust playground", FlaskConical],
  ["audit", "Audit trail", FileCheck2],
] as const;
const WalletSetup = lazy(() => import("./WalletSetup"));

const demoCases = [
  { id: "verified", title: "Verified agent + payment", text: "Mutual badges and a finalized CCD transfer", icon: BadgeCheck, expect: "Allow" },
  { id: "revoked", title: "Revoked agent", text: "An inactive token attempts access", icon: Shield, expect: "Deny" },
  { id: "tampered", title: "Tampered Agent Card", text: "Card bytes disagree with the chain anchor", icon: FileCheck2, expect: "Deny" },
  { id: "transfer", title: "Post-transfer wallet", text: "Ownership changed and payment routing cleared", icon: WalletCards, expect: "Deny" },
  { id: "forged", title: "Forged signature", text: "A different key signs the caller request", icon: Fingerprint, expect: "Deny" },
  { id: "replay", title: "Replayed receipt", text: "A settled transaction is submitted again", icon: History, expect: "Deny" },
] as const;

export function App() {
  const [tab, setTab] = useState<Tab>("inspector");
  const [health, setHealth] = useState<Health>();
  const [healthError, setHealthError] = useState(false);
  const [token, setToken] = useState("");
  const refreshHealth = useCallback(() => {
    void api<Health>("/api/live/status").then((value) => {
      setHealth(value);
      setHealthError(false);
    }).catch(() => {
      setHealthError(true);
      setHealth(previous => previous && { ...previous, connected: false, height: null, blockHash: null });
    });
  }, []);
  useEffect(refreshHealth, [refreshHealth]);

  return <div className="app">
    <a className="skip" href="#main-content">Skip to workbench</a>
    <header className="topbar">
      <div className="shell topbar-inner">
        <button className="brand" onClick={() => setTab("inspector")} aria-label="VeriGate, open live inspector">
          <img className="brand-mark" src={brandMark} alt="" />
          <span>VeriGate<small>Concordium Trusted Agent Gateway</small></span>
        </button>
        <nav aria-label="Console sections" className="tabs">
          {pages.map(([id, label, Icon]) => <button key={id} aria-current={tab === id ? "page" : undefined} onClick={() => setTab(id)}>
            <Icon size={16} strokeWidth={1.8} />{label}
          </button>)}
        </nav>
        <div className="top-actions">
          <Tag tone={health?.connected && !healthError ? "green" : "amber"} dot>{healthError || health?.connected === false ? "Testnet delayed" : health?.connected ? "Testnet live" : "Connecting"}</Tag>
          <button className="icon-button" title="Wallet setup" aria-label="Wallet setup" aria-pressed={tab === "wallet"} onClick={() => setTab("wallet")}><KeyRound size={17} /></button>
        </div>
      </div>
    </header>
    <ProofStrip />

    <main className="shell main" id="main-content" tabIndex={-1}>
      {tab === "inspector" && <Inspector health={health} healthError={healthError} refreshHealth={refreshHealth} openDemo={() => setTab("playground")} />}
      {tab === "playground" && <Playground health={health} token={token} />}
      {tab === "audit" && <Audit token={token} setToken={setToken} />}
      {tab === "wallet" && <Suspense fallback={<Notice>Loading Wallet for Web setup…</Notice>}><WalletSetup token={token} /></Suspense>}
    </main>
    <footer className="shell footer">
      <span><Atom size={14} /> Concordium Testnet · CIS-8004 / CIS-8</span>
      <a href="https://testnet.ccdscan.io/" target="_blank" rel="noopener noreferrer">CCDScan <LinkIcon size={13} /></a>
    </footer>
  </div>;
}

function PageHeader({ heading, text, children }: { heading: string; text: string; children?: React.ReactNode }) {
  return <div className="page-heading">
    <div><h1>{heading}</h1><p>{text}</p></div>
    {children}
  </div>;
}

function Inspector({ health, healthError, refreshHealth, openDemo }: { health?: Health; healthError: boolean; refreshHealth: () => void; openDemo: () => void }) {
  const [text, setText] = useState("");
  const [explicit, setExplicit] = useState("");
  const [inputError, setInputError] = useState("");
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [list, setList] = useState<AgentList>();
  const [listError, setListError] = useState<unknown>();
  const [inspection, setInspection] = useState<Inspection>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const selected = explicit || health?.agent;
  const pageSize = 7;

  useEffect(() => {
    const control = new AbortController();
    setListError(undefined);
    void api<AgentList>(`/api/live/agents?limit=${pageSize}&offset=${page * pageSize}`, { signal: control.signal })
      .then(setList).catch((issue: unknown) => { if (!control.signal.aborted) setListError(issue); });
    return () => control.abort();
  }, [page, refresh]);

  useEffect(() => {
    if (!selected) return;
    const control = new AbortController();
    setBusy(true);
    setError(undefined);
    setInspection(undefined);
    void api<Inspection>("/api/live/inspect/" + encodeURIComponent(selected), { signal: control.signal })
      .then((value) => { if (!control.signal.aborted) setInspection(value); })
      .catch((issue: unknown) => { if (!control.signal.aborted) setError(issue); })
      .finally(() => { if (!control.signal.aborted) setBusy(false); });
    return () => control.abort();
  }, [selected, refresh]);

  function search(event: FormEvent) {
    event.preventDefault();
    const id = text.trim().replace(/^#/, "");
    if (!/^\d{1,20}$|^[1-9A-HJ-NP-Za-km-z]{10,36}$/.test(id)) {
      setInputError("Enter a token ID or canonical CIS-2 token address.");
      return;
    }
    setInputError("");
    if (id === selected) setRefresh((count) => count + 1);
    setExplicit(id);
  }

  const agent = inspection?.agent;
  const card = inspection?.checks.find((check) => check.id === "card");
  const displayToken = agent?.token_id ?? selected ?? "…";

  return <>
    <PageHeader heading="Verification workbench" text="Inspect an agent’s credentials or send a signed request through the gateway.">
      <div className="heading-actions">
      <button className="button secondary refresh-button" onClick={() => { refreshHealth(); setRefresh((value) => value + 1); }}>
        <RefreshCw size={15} className={busy ? "spin" : undefined} /> Refresh data
      </button>
      <button className="button primary" onClick={openDemo}>Run a scenario <ArrowRight size={15} /></button>
      </div>
    </PageHeader>

    <GatePipeline />
    <section className="telemetry" aria-label="Testnet registry summary">
      <div className="metric"><span className="metric-icon"><Blocks size={18} /></span><div><p>CIS-8004 registry</p><strong>{health ? `<${health.registry.index}, ${health.registry.subindex}>` : "<12802, 0>"}</strong></div>{health && <a className="metric-link" href={health.explorer} target="_blank" rel="noreferrer" aria-label="View registry contract on CCDScan"><LinkIcon size={14} /></a>}</div>
      <div className="metric"><span className="metric-icon"><Database size={17} /></span><div><p>Indexed agents</p><strong>{list ? exactNumber(list.total) : "—"}</strong></div></div>
      <div className="metric"><span className="metric-icon"><Activity size={18} /></span><div><p>Finalized block</p><strong>{health?.height ? "#" + exactNumber(health.height) : "—"}</strong></div><Tag tone={health?.connected ? "green" : "neutral"} dot>{health?.connected ? "Live" : "Unavailable"}</Tag></div>
    </section>

    <div className="inspector-layout">
      <aside className="panel agent-picker">
        <div className="panel-heading"><div><h2>Agent registry</h2><p>Search by token ID or address</p></div><Layers3 size={17} /></div>
        <form className="search" onSubmit={search}>
          <div className="search-field"><Search size={17} /><input aria-label="Token ID or token address" placeholder="Token ID or address" value={text} onChange={(event) => { setText(event.target.value); setInputError(""); }} maxLength={48} /></div>
          <button className="button primary" type="submit">Inspect</button>
        </form>
        {inputError && <p className="form-error" role="alert">{inputError}</p>}
        {health?.agents.provider && <button className="featured-agent" aria-pressed={selected === health.agents.provider} onClick={() => setExplicit(health.agents.provider ?? "")}>
          <span className="featured-icon"><BadgeCheck size={19} /></span><span><strong>VeriGate provider</strong><small>Token #{health.agents.provider}</small></span><ArrowRight size={16} />
        </button>}
        <div className="registry-table">
          <div className="registry-table-head"><span>Token</span><span>Registry status</span></div>
          {listError ? <ErrorText error={listError} /> : list ? list.agents.map((row) => (
            <button className="registry-row" key={row.token_id} aria-pressed={row.token_id === displayToken} onClick={() => setExplicit(row.token_id)}>
              <span><strong>{labelFor(row.token_id, health)}</strong><small>{compact(row.owner_account, 8, 5)}</small></span>
              <Tag tone={row.status === "Active" ? "green" : "danger"} dot>{row.status}</Tag>
            </button>
          )) : <Notice>Loading live Testnet agents…</Notice>}
          {list?.count === 0 && <Notice>This page has no indexed agents.</Notice>}
        </div>
        <div className="paging">
          <span>{list && list.count ? `${exactNumber(page * pageSize + 1)}–${exactNumber(page * pageSize + list.count)} of ${exactNumber(list.total)}` : "—"}</span>
          <div><button className="icon-button" aria-label="Previous registry page" disabled={page === 0} onClick={() => setPage((value) => value - 1)}><ArrowLeft size={15} /></button>
            <button className="icon-button" aria-label="Next registry page" disabled={!list || (page + 1) * pageSize >= list.total} onClick={() => setPage((value) => value + 1)}><ArrowRight size={15} /></button></div>
        </div>
      </aside>

      <div className="evidence-stack">
        <section className="panel subject" aria-label="Selected agent">
          <div className="subject-header">
            <span className="subject-icon"><Fingerprint size={26} strokeWidth={1.6} /></span>
            <div className="subject-title"><div className="subject-kicker">Selected agent {agent && <code>#{agent.token_id}</code>}</div><h2>{selected ? labelFor(displayToken, health) : "Registry evidence"}</h2>
              <div className="inline"><span className="mono truncate" title={agent?.token_address}>{agent?.token_address ?? (selected ? `Token ${selected}` : "Select an agent")}</span>
              {agent && <CopyButton value={agent.token_address} label="Copy token address" />}</div></div>
            {card?.evidence?.badgeVerified ? <Tag tone="green"><BadgeCheck size={13} /> Verified badge</Tag>
              : agent && <Tag tone={agent.status === "Active" ? "neutral" : "danger"} dot>{agent.status}</Tag>}
          </div>
          {agent && <div className="subject-fields">
            <span title={agent.owner_account}><small>Owner account</small><span><code>{compact(agent.owner_account, 12, 6)}</code><CopyButton value={agent.owner_account} label="Copy owner account" /></span></span>
            <span title={agent.agent_wallet ?? "Wallet cleared"}><small>Payment wallet</small><span><code>{compact(agent.agent_wallet, 12, 6)}</code>{agent.agent_wallet && <CopyButton value={agent.agent_wallet} label="Copy payment wallet" />}</span></span>
            <span><small>On-chain record</small>{inspection?.links.owner && <ExternalLink href={inspection.links.owner}>Owner on CCDScan</ExternalLink>}</span>
          </div>}
        </section>

        <section className="panel pipeline">
          <div className="panel-heading">
            <div><h2>Trust checks</h2><p>Expand a check to inspect its evidence</p></div>
            {inspection ? <span className="check-count"><strong>{inspection.checks.filter((check) => check.status === "PASS").length}<i>/</i>7</strong> passed</span> : <span className="check-count"><strong>7</strong> checks</span>}
          </div>
          {error ? <ErrorText error={error} /> : inspection ? <CheckList key={selected} verdict={inspection} /> : !selected && healthError ? <Notice>Gateway status is unavailable. Refresh data or inspect a token by ID.</Notice> : <LoadingChecks />}
          {inspection && <div className="pipeline-footer"><span><CircleHelp size={15} /> The playground runs signed requests and CCD settlements.</span><button className="text-button" onClick={openDemo}>Open playground <ArrowRight size={14} /></button></div>}
        </section>

        {inspection?.agent && <section className="panel chain-history">
          <div className="panel-heading"><div><h2>On-chain history</h2><p>Finalized CIS-8004 and CIS-2 events</p></div><History size={18} /></div>
          {inspection.history.length ? inspection.history.slice(-5).toReversed().map((entry) => <div className="history-row" key={entry.tx_hash + entry.event_name}>
            <span>{entry.event_name}</span><time dateTime={entry.timestamp}>{new Date(entry.timestamp).toLocaleString()}</time><ExternalLink href={entry.ccdscan}>{compact(entry.tx_hash, 9, 5)}</ExternalLink>
          </div>) : <Notice>{inspection.historyAvailable ? "No indexed history is available for this token." : "The live history indexer is unavailable."}</Notice>}
        </section>}
      </div>
    </div>
  </>;
}

function Playground({ health, token }: { health?: Health; token: string }) {
  const [current, setCurrent] = useState<ScenarioId>();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ScenarioRun>();
  const [outcomes, setOutcomes] = useState<Partial<Record<ScenarioId, string>>>({});
  const [error, setError] = useState<unknown>();
  const [sponsored, setSponsored] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const plan = demoCases.find((item) => item.id === current);
  const price = health?.price ? ccd(health.price) + " test CCD" : "test CCD";

  async function run(id: ScenarioId) {
    setCurrent(id);
    setRunning(true);
    setResult(undefined);
    setError(undefined);
    try {
      const response = await api<ScenarioRun>("/api/simulate/scenario", { body: { id, sponsored }, token });
      setResult(response);
      setOutcomes((value) => ({ ...value, [id]: response.verdict.decision }));
    } catch (issue) {
      setError(issue);
    } finally {
      setRunning(false);
    }
  }

  return <>
    <PageHeader heading="Trust playground" text="Run signed requests through the live gateway and inspect the outcome.">
      <div className="mode-picker" aria-label="Scenario source"><button aria-pressed={!recorded} disabled={running} onClick={() => setRecorded(false)}>Live runs</button><button aria-pressed={recorded} disabled={running} onClick={() => setRecorded(true)}>Recorded fixtures</button></div>
    </PageHeader>
    {recorded ? <RecordedCases cases={demoCases} /> : <div className="playground-layout">
      <section className="panel scenario-panel">
        <div className="panel-heading"><div><h2>Scenarios</h2><p>Select a case to run it</p></div><FlaskConical size={18} /></div>
        {health?.demoAvailable === false && <Notice>Provision the local demo accounts to run signed scenarios.</Notice>}
        {demoCases.map((item) => <button className="scenario-row" key={item.id} disabled={running || !health?.demoAvailable}
          aria-pressed={current === item.id} onClick={() => { void run(item.id); }}>
          <span className="scenario-icon"><item.icon size={17} /></span>
          <span><strong>{item.title}</strong><small>{item.text}</small></span>
          <Tag tone={outcomes[item.id] === "ALLOW" ? "green" : outcomes[item.id] === "DENY" ? "danger" : "neutral"}>{outcomes[item.id] ?? item.expect}</Tag>
        </button>)}
        <div className="sponsor"><label><input type="checkbox" checked={sponsored} disabled={running || !health?.sponsored} onChange={(event) => setSponsored(event.target.checked)} /> Use sponsored fees</label><p>New settlements spend {price} from the disposable caller. A replay can use the last receipt.</p></div>
      </section>

      <div className="evidence-stack">
        <section className="panel scenario-result">
          <div className="panel-heading"><div><h2>{plan?.title ?? "Run evidence"}</h2><p>{result ? `HTTP ${result.status} · ${result.verdict.latencyMs} ms gate evaluation` : running ? "Resolving live evidence…" : "Inspect badges, transaction finality and the resulting decision"}</p></div>
          {result && <Tag tone={result.verdict.decision === "ALLOW" ? "green" : "danger"} dot>{result.verdict.decision}</Tag>}</div>
          {error ? <ErrorText error={error} /> : result ? <>
            <div className="result-meta"><span><small>Caller token</small><strong>#{result.verdict.agent?.token_id ?? "—"}</strong></span>
              <span><small>Mutual signature</small><strong>{result.attested ? "Verified" : "—"}</strong></span>
              <span><small>Audit entry</small><strong>#{result.verdict.audit?.sequence ?? "—"}</strong></span></div>
            {result.verdict.links.transaction && <div className="receipt"><Zap size={17} /><div><strong>{result.proof?.kind === "sponsored-voucher" ? "Protocol-10 sponsored receipt" : "Finalized Testnet receipt"}</strong><small className="mono">{compact(result.proof?.txHash, 18, 12)}</small></div><ExternalLink href={result.verdict.links.transaction}>View on CCDScan</ExternalLink></div>}
            {result.verdict.audit && <details className="receipt-detail"><summary>Decision receipt</summary><dl><dt>Audit entry hash</dt><dd><code>{result.verdict.audit.entryHash}</code></dd><dt>Service response signature</dt><dd>{result.attested ? "Verified by the scenario client" : "No verified attestation returned"}</dd></dl></details>}
          </> : <div className="result-empty"><span><Zap size={23} /></span><h3>{running ? "Running live scenario" : "Select a scenario"}</h3><p>{running ? "CCD settlement can take several blocks. The verdict appears after finality." : "The console will show the gate verdict and the supporting evidence."}</p></div>}
        </section>
        {result && <section className="panel pipeline"><div className="panel-heading"><div><h2>Trust checks</h2><p>{result.verdict.policyVersion}</p></div></div><CheckList key={result.verdict.audit?.sequence} verdict={result.verdict} /></section>}
      </div>
    </div>}
  </>;
}

function Audit({ token, setToken }: { token: string; setToken: (token: string) => void }) {
  const [result, setResult] = useState<AuditData>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState("");
  const [filter, setFilter] = useState<"all" | "ALLOW" | "DENY">("all");
  const [exporting, setExporting] = useState<string>();
  const refresh = useCallback(() => {
    setLoading(true);
    setError(undefined);
    void api<AuditData>("/api/audit/ledger", { token, audit: true }).then(setResult).catch((issue: unknown) => {
      setError(issue);
      setResult(undefined);
    }).finally(() => setLoading(false));
  }, [token]);
  useEffect(refresh, [refresh]);

  async function download(format: "json" | "csv") {
    setExporting(format);
    try { await downloadAudit(format, token); }
    catch (issue) { setError(issue); }
    finally { setExporting(undefined); }
  }

  const rows = result?.entries.filter((entry) => filter === "all" || filter === entry.decision);
  return <>
    <PageHeader heading="Audit trail" text="Review the decision ledger and export EU AI Act Article 12 evidence.">
      <button className="button secondary" disabled={loading} onClick={refresh}><RefreshCw size={15} className={loading ? "spin" : undefined} />Refresh ledger</button>
    </PageHeader>
    <div className="telemetry audit-metrics">
      <div className="metric"><span className="metric-icon"><Shield size={18} /></span><div><p>Ledger integrity</p><strong>{result ? result.integrity.valid ? "Verified" : "Broken" : "—"}</strong></div>
        {result && <Tag tone={result.integrity.valid ? "green" : "danger"} dot>SHA-256 chain</Tag>}</div>
      <div className="metric"><span className="metric-icon"><Database size={17} /></span><div><p>Recorded decisions</p><strong>{result ? exactNumber(result.integrity.entries) : "—"}</strong></div></div>
      <div className="metric"><span className="metric-icon"><LinkIcon size={16} /></span><div><p>Current chain head</p><strong title={result?.integrity.head}>{compact(result?.integrity.head, 9, 6)}</strong></div>{result && <CopyButton value={result.integrity.head} label="Copy chain head hash" />}</div>
    </div>
    {error instanceof ApiError && error.status === 401 ? <section className="panel token-panel"><h2>Operator access</h2><form onSubmit={(event) => { event.preventDefault(); setToken(draft); }}><input aria-label="Operator access token" type="password" value={draft} onChange={(event) => setDraft(event.target.value)} /><button className="button primary">Unlock audit trail</button></form></section> :
      error ? <ErrorText error={error} /> : null}
    {result?.integrity.valid === false && <Notice tone="danger">The audit chain failed at record {result.integrity.invalidLine}. Exports are disabled.</Notice>}
    <section className="panel audit-table-panel">
      <div className="panel-heading"><div><h2>Recorded decisions</h2><p>Most recent 100 records. Exports include the full chain.</p></div><div className="inline audit-exports">
        {(["csv", "json"] as const).map((format) => <button key={format} className="button secondary" disabled={!result?.integrity.valid || !!exporting} onClick={() => { void download(format); }}><Download size={14} />{format.toUpperCase()}</button>)}
      </div></div>
      <div className="audit-toolbar">{(["all", "ALLOW", "DENY"] as const).map((value) => <button key={value} className="filter-button" aria-pressed={filter === value} onClick={() => setFilter(value)}>{value === "all" ? "All decisions" : value === "ALLOW" ? "Allowed" : "Denied"}</button>)}</div>
      {rows?.length ? <div className="table-scroll"><table><thead><tr><th scope="col">Sequence</th><th scope="col">Verdict</th><th scope="col">Caller</th><th scope="col">Decision reason</th><th scope="col">Timestamp</th><th scope="col">Entry hash</th></tr></thead>
        <tbody>{rows.map((entry) => <tr key={entry.sequence}><td data-label="Sequence" className="mono">#{entry.sequence}</td><td data-label="Verdict"><Tag tone={entry.decision === "ALLOW" ? "green" : "danger"} dot>{entry.decision}</Tag></td>
          <td data-label="Caller" className="mono" title={entry.token_address ?? ""}>{entry.ccdscan_url ? <ExternalLink href={entry.ccdscan_url}>{compact(entry.token_address, 8, 4)}</ExternalLink> : compact(entry.token_address)}</td>
          <td data-label="Decision reason" className="reason-cell" title={entry.reason_codes.join(", ")}>{entry.reason_codes[0] ?? "All required checks passed"}</td><td data-label="Timestamp"><time dateTime={entry.timestamp}>{new Date(entry.timestamp).toLocaleString()}</time></td>
          <td data-label="Entry hash" className="mono"><span title={entry.entryHash}>{compact(entry.entryHash, 8, 5)}</span><CopyButton value={entry.entryHash} label={`Copy audit hash for entry ${entry.sequence}`} /></td></tr>)}</tbody></table></div> :
        <Notice>{loading ? "Verifying the audit chain…" : "There are no visible decisions for this filter."}</Notice>}
    </section>
  </>;
}
