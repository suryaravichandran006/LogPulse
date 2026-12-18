"use client";
import { Drawer } from "@/components/Drawer";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Bot, ChevronDown, ChevronRight, Download } from "lucide-react";
import { useApp } from "@/components/AppProvider";
import { EvidenceChip } from "@/components/common";
import { Btn, Card, Empty, PageHeader, SeverityBadge, Spinner, api, cx, fmtDT, inputCls } from "@/components/ui";
import type { LogEvent } from "@/lib/engine/types";

type Row = LogEvent & { anomalyIds: string[]; incidentIds: string[] };
interface Resp {
  items: Row[];
  total: number;
  page: number;
  pageSize: number;
  facets: { services: string[]; severities: string[]; components: string[] };
}
const sevMap = (s: string) => (s === "fatal" ? "critical" : s === "error" ? "high" : s === "warn" ? "medium" : "info");

const initial = {
  q: "",
  severity: "",
  service: "",
  component: "",
  errorCode: "",
  trace: "",
  template: "",
  anomalyOnly: false,
  incidentOnly: false,
  includeMetrics: false,
  sort: "timestamp",
  order: "desc",
  related: "",
};
export default function Logs() {
  const { analysis: a, url } = useApp();
  const router = useRouter();
  const [f, setF] = useState(initial);
  const [pageNo, setPageNo] = useState(1);
  const [data, setData] = useState<Resp | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("q");
    if (!q) return;
    const t = setTimeout(() => setF((x) => ({ ...x, q })), 0);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(() => {
      if (!a) return;
      setLoading(true);
      const p: Record<string, string> = { page: String(pageNo), pageSize: "40", sort: f.sort, order: f.order };
      (["q", "severity", "service", "component", "errorCode", "trace", "template", "related"] as const).forEach(
        (k) => f[k] && (p[k] = f[k]),
      );
      if (f.anomalyOnly) p.anomalyOnly = "1";
      if (f.incidentOnly) p.incidentOnly = "1";
      if (f.includeMetrics) p.includeMetrics = "1";
      api<Resp>(url("logs", p), { signal: abort.signal })
        .then((d) => {
          setData(d);
          setErr(null);
        })
        .catch((e) => {
          if (!abort.signal.aborted) setErr(e.message);
        })
        .finally(() => {
          if (!abort.signal.aborted) setLoading(false);
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [a, url, f, pageNo]);
  if (!a) return <Empty title="No analysis available" />;
  const set = (k: string, v: string | boolean) => {
    setOpen(null);
    setPageNo(1);
    setF((x) => ({ ...x, [k]: v, ...(k === "related" ? {} : { related: "" }) }));
  };
  return (
    <div className="space-y-4">
      <PageHeader title="Log Explorer" subtitle="Search redacted events through the analysis cutoff.">
        <a className="export" href={url("export", { type: "logs" })}>
          <Download className="h-3.5 w-3.5" /> Export normalised CSV
        </a>
      </PageHeader>

      <Card>
        <div className="grid gap-2 md:grid-cols-4">
          <input
            className={cx(inputCls, "md:col-span-2")}
            placeholder='service:database severity:warning "slow query"'
            value={f.q}
            onChange={(e) => set("q", e.target.value)}
            aria-label="Query"
          />
          <select
            className={inputCls}
            value={f.severity}
            onChange={(e) => set("severity", e.target.value)}
            aria-label="Severity"
          >
            <option value="">Any severity</option>
            {["debug", "info", "warn", "error", "fatal"].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <select
            className={inputCls}
            value={f.service}
            onChange={(e) => set("service", e.target.value)}
            aria-label="Service"
          >
            <option value="">Any service</option>
            {(data?.facets.services ?? a.services.map((s) => s.service)).map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </div>
        <details className="mt-3">
          <summary className="text-accent">
            Advanced filters & sorting {(f.errorCode || f.trace || f.template || f.component) && "· active"}
          </summary>
          <div className="mt-3 grid gap-3 md:grid-cols-3">
            <select
              className={inputCls}
              aria-label="Component"
              value={f.component}
              onChange={(e) => set("component", e.target.value)}
            >
              <option value="">All components</option>
              {data?.facets.components.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <input
              className={inputCls}
              placeholder="Error code (E5001)"
              value={f.errorCode}
              onChange={(e) => set("errorCode", e.target.value)}
              aria-label="Error code"
            />
            <input
              className={inputCls}
              placeholder="Trace ID"
              value={f.trace}
              onChange={(e) => set("trace", e.target.value)}
              aria-label="Trace ID"
            />
            <input
              className={inputCls}
              placeholder="Template ID (tpl-…)"
              value={f.template}
              onChange={(e) => set("template", e.target.value)}
              aria-label="Template ID"
            />
            <select
              className={inputCls}
              value={`${f.sort}:${f.order}`}
              onChange={(e) => {
                const [s, o] = e.target.value.split(":");
                setF((x) => ({ ...x, sort: s, order: o }));
              }}
              aria-label="Sort"
            >
              <option value="timestamp:desc">Newest first</option>
              <option value="timestamp:asc">Oldest first</option>
              <option value="severity:desc">Severity</option>
              <option value="service_name:asc">Service</option>
            </select>
          </div>
        </details>
        <div className="mt-3 flex flex-wrap items-center gap-4 text-sm">
          <Btn
            onClick={() => {
              setF(initial);
              setPageNo(1);
              setOpen(null);
            }}
          >
            Clear filters
          </Btn>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={f.anomalyOnly} onChange={(e) => set("anomalyOnly", e.target.checked)} />{" "}
            Anomaly-only
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={f.incidentOnly} onChange={(e) => set("incidentOnly", e.target.checked)} />{" "}
            Incident-linked
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={f.includeMetrics} onChange={(e) => set("includeMetrics", e.target.checked)} />{" "}
            Include metric snapshots
          </label>
          {f.related && (
            <Btn variant="ghost" onClick={() => set("related", "")}>
              Clear related-events filter
            </Btn>
          )}
        </div>
      </Card>
      <Card
        title={`${data?.total.toLocaleString() ?? "…"} events`}
        actions={
          <div className="flex items-center gap-2 text-sm">
            <Btn disabled={pageNo <= 1} onClick={() => setPageNo((p) => p - 1)}>
              Prev
            </Btn>
            <span className="tabnum">
              Page {pageNo} / {data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1}
            </span>
            <Btn disabled={!data || pageNo * data.pageSize >= data.total} onClick={() => setPageNo((p) => p + 1)}>
              Next
            </Btn>
          </div>
        }
      >
        {err && (
          <p className="text-red-300" role="alert">
            {err}
          </p>
        )}
        {loading && !data && <Spinner />}
        {data && !data.items.length && (
          <Empty title="No matching events" hint="Loosen the filters or advance the analysis time." />
        )}
        {data && data.items.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-3 text-xs text-mute">
            This page
            {Object.entries(
              data.items.reduce<Record<string, number>>((counts, event) => {
                counts[event.severity] = (counts[event.severity] ?? 0) + 1;
                return counts;
              }, {}),
            ).map(([level, count]) => (
              <button
                className="flex items-center gap-2 rounded p-1 hover:bg-panel2"
                key={level}
                onClick={() => set("severity", level)}
              >
                {level} · {count}
                <span className="h-2 rounded bg-accent" style={{ width: (80 * count) / data.items.length }} />
              </button>
            ))}
          </div>
        )}
        <ul className="divide-y divide-line">
          {data?.items.map((e) => (
            <li key={e.event_id} className="py-3 text-sm">
              <button
                className="event-row flex w-full items-start gap-2 text-left"
                onClick={() => setOpen(open === e.event_id ? null : e.event_id)}
                aria-expanded={open === e.event_id}
              >
                {open === e.event_id ? (
                  <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span className="tabnum w-36 shrink-0 text-mute">{fmtDT(e.timestamp).slice(5)}</span>
                <span className="w-24 shrink-0">
                  <SeverityBadge sev={sevMap(e.severity)} />
                </span>
                <span className="w-36 shrink-0 font-medium">{e.service_name}</span>
                <span className="min-w-0 flex-1 break-words font-mono text-xs">
                  {e.message.length > 240 ? `${e.message.slice(0, 240)}…` : e.message}
                </span>
                {e.anomalyIds.length > 0 && (
                  <span className="shrink-0 rounded bg-orange-500/20 px-1 text-xs text-orange-300">anomaly</span>
                )}
                {e.incidentIds.length > 0 && (
                  <span className="shrink-0 rounded bg-red-500/20 px-1 text-xs text-red-300">incident</span>
                )}
              </button>
              {open === e.event_id && (
                <Drawer title="Log details" onDismiss={() => setOpen(null)}>
                  <div className="space-y-4">
                    <p>
                      {fmtDT(e.timestamp)} · {e.service_name} · {e.severity}
                    </p>
                    <p className="whitespace-pre-wrap break-words font-mono text-xs">{e.message}</p>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs md:grid-cols-4">
                      {(
                        [
                          ["event_id", e.event_id],
                          ["type", e.event_type],
                          ["template", e.template_id],
                          ["trace", e.trace_id],
                          ["span", e.span_id],
                          ["host", e.host],
                          ["version", e.deployment_version],
                          ["status", e.status_code],
                          ["duration ms", e.duration_ms],
                          ["error code", e.error_code],
                          ["source", e.source_reference],
                        ] as [string, unknown][]
                      ).map(
                        ([k, v]) =>
                          v != null && (
                            <div key={k}>
                              <dt className="text-mute">{k}</dt>
                              <dd className="break-all">{String(v)}</dd>
                            </div>
                          ),
                      )}
                    </dl>
                    <details>
                      <summary className="cursor-pointer text-xs text-accent">Structured attributes</summary>
                      <pre className="overflow-x-auto text-xs">{JSON.stringify(e.attributes, null, 2)}</pre>
                    </details>
                    <div className="flex flex-wrap gap-1.5">
                      <Btn onClick={() => set("related", e.event_id)}>Related events</Btn>
                      {e.trace_id && (
                        <Btn
                          onClick={() => {
                            set("trace", e.trace_id!);
                          }}
                        >
                          View trace
                        </Btn>
                      )}
                      {e.incidentIds.map((i) => (
                        <Link
                          key={i}
                          href={`/incidents/${i}`}
                          className="rounded border border-line px-2 py-1 text-sm text-accent"
                        >
                          Incident {i}
                        </Link>
                      ))}
                      {e.anomalyIds.slice(0, 2).map((x) => (
                        <EvidenceChip
                          key={x}
                          id={`ev-${x}-${x.includes("novel") ? "logs" : "metric"}`}
                          label="inspect anomaly"
                        />
                      ))}
                      <Btn
                        onClick={() =>
                          router.push(
                            `/advisor?q=${encodeURIComponent(`What does event ${e.event_id} (${e.service_name}) tell us about the incident?`)}`,
                          )
                        }
                      >
                        <Bot className="h-3.5 w-3.5" /> Ask advisor
                      </Btn>
                    </div>
                  </div>
                </Drawer>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
