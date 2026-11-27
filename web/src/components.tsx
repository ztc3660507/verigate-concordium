import { useState } from "react";
import type { ReactNode } from "react";
import {
  ArrowUpRight, BadgeCheck, Check, ChevronDown, CircleAlert, CircleMinus, Clock3,
  Copy, Fingerprint, Link2, ListChecks, LockKeyhole, PanelTop, ShieldCheck, WalletCards,
} from "lucide-react";
import type { Verdict } from "./api";

export function Tag({ tone = "neutral", children, dot = false }: { tone?: string; children: ReactNode; dot?: boolean }) {
  return <span className={`tag tag-${tone}`}>{dot && <i aria-hidden="true" />}{children}</span>;
}

export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return <a className="external-link" href={href} target="_blank" rel="noopener noreferrer">{children}<ArrowUpRight size={14} /></a>;
}

export function CopyButton({ value, label = "Copy value" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return <button className="icon-button copy" aria-label={copied ? "Copied" : label} title={copied ? "Copied" : label} onClick={() => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1350);
    }).catch(() => setCopied(false));
  }}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>;
}

export function Notice({ children, tone = "neutral" }: { children: ReactNode; tone?: string }) {
  return <div className={`notice notice-${tone}`} role={tone === "danger" ? "alert" : "status"}>
    {tone === "danger" ? <CircleAlert size={16} /> : <CircleMinus size={16} />}
    <div>{children}</div>
  </div>;
}

export function ErrorText({ error }: { error: unknown }) {
  return <Notice tone="danger">{error instanceof Error ? error.message : "This request could not be completed."}</Notice>;
}

const statusMap = {
  PASS: { label: "Passed", tone: "green", icon: Check },
  FAIL: { label: "Blocked", tone: "danger", icon: LockKeyhole },
  PENDING: { label: "Evidence needed", tone: "amber", icon: Clock3 },
  SKIPPED: { label: "Skipped", tone: "neutral", icon: CircleMinus },
};

const stages = {
  registry: { label: "Registry resolution", icon: Link2 },
  status: { label: "Active status", icon: ShieldCheck },
  card: { label: "Agent Card integrity", icon: BadgeCheck },
  key: { label: "CIS-8 key accountability", icon: Fingerprint },
  hygiene: { label: "Post-transfer hygiene", icon: WalletCards },
  settlement: { label: "x402 settlement", icon: PanelTop },
  audit: { label: "Audit commitment", icon: ListChecks },
};

export function CheckList({ verdict }: { verdict: Verdict }) {
  const [open, setOpen] = useState<string | null>(null);
  return <ol className="checks">
    {verdict.checks.map((check, index) => {
      const stage = stages[check.id];
      const state = statusMap[check.status];
      const isOpen = open === check.id;
      return <li key={check.id} className={`check-row state-${state.tone}`}>
        <span className="step-number" aria-label={`Step ${index + 1}`}>{String(index + 1).padStart(2, "0")}</span>
        <button type="button" className="check-summary" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : check.id)}>
          <span className="check-icon"><stage.icon size={17} strokeWidth={1.65} /></span>
          <span className="check-copy"><strong>{stage.label}</strong><span>{check.detail}</span></span>
          <Tag tone={state.tone}><state.icon size={12} />{state.label}</Tag>
          <ChevronDown className={isOpen ? "chevron open" : "chevron"} size={15} />
        </button>
        {isOpen && <div className="check-evidence">
          <code>{check.code}</code>
          {check.evidence && <dl>
            {Object.entries(check.evidence).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{typeof value === "string" && value.startsWith("https://testnet.ccdscan.io/") ? <ExternalLink href={value}>View on CCDScan</ExternalLink> : String(value ?? "—")}</dd></div>)}
          </dl>}
        </div>}
      </li>;
    })}
  </ol>;
}

export function LoadingChecks() {
  return <div aria-label="Loading trust checks" role="status" className="loading-checks">
    {Object.values(stages).map((stage) => <div key={stage.label}><stage.icon size={16} /><span>{stage.label}</span><i /></div>)}
  </div>;
}
