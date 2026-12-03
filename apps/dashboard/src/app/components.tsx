import type { ReactNode } from "react";
import { outcomeLabels } from "../model/outcomes";
import type { Outcome } from "../model/outcomes";

export function DatabaseUnavailable() {
  return (
    <section className="empty" role="status">
      <h1>Dashboard database unavailable</h1>
      <p>Check the local Postgres service and the dashboard connection setting, then reload.</p>
    </section>
  );
}

export function WritePrivilegeNotice({ canWrite }: { canWrite: boolean }) {
  return canWrite ? (
    <p className="notice" role="alert">Connected with write privileges. Use the read-only role.</p>
  ) : null;
}

export function OutcomeBadge({ outcome }: { outcome: Outcome }) {
  return <span className={`badge ${outcome}`}>{outcomeLabels[outcome]}</span>;
}

export function Table({ label, children }: { label: string; children: ReactNode }) {
  return <div className="table-scroll" tabIndex={0} role="region" aria-label={label}><table>{children}</table></div>;
}

export function valueText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function startedText(value: string | null): string {
  return value?.replace("T", " ").replace(/\.\d+Z$/, "") ?? "—";
}

export function splitText(value: string) {
  return value === "heldout" ? "Held-out" : value === "dev" ? "Dev" : value;
}

export function TextPreview({ text, limit = 320, diff = false }: {
  text: string | null; limit?: number; diff?: boolean;
}) {
  if (!text) return <span className="muted">—</span>;
  const maximum = 50_000;
  function render(content: string) {
    return <pre className={diff ? "patch" : undefined}>{diff ? content.split("\n").map((line, index) => (
      <span key={index} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : undefined}>
        {line + "\n"}
      </span>
    )) : content}</pre>;
  }
  if (text.length <= limit) return render(text);
  return <>
    {render(text.slice(0, limit))}
    <details>
      <summary>Show more</summary>
      {render(text.slice(limit, maximum))}
      {text.length > maximum && <p className="muted">Display capped at 50,000 characters.</p>}
    </details>
  </>;
}
