"use client";
import { Drawer } from "@/components/Drawer";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { Bot, ChevronRight, Copy, Download, Search } from "lucide-react";
import { useApp } from "@/components/AppProvider";
import { EvidenceChip } from "@/components/common";
import { Btn, Card, Empty, PageHeader, Spinner, api, cx, fmtDT, inputCls } from "@/components/ui";
import { METRIC_NAMES, type LogEvent } from "@/lib/engine/types";

type Row = LogEvent & { anomalyIds: string[]; incidentIds: string[] };
interface Resp {
  items: Row[];
  total: number;
  page: number;
  pageSize: number;
  facets: { services: string[]; severities: string[]; components: string[] };
}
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
  return <Suspense fallback={<Spinner label="Loading Log Explorer…" />}><LogWorkspace /></Suspense>;
}

function LogWorkspace() {
  const { analysis: a, url } = useApp();
  const router = useRouter();
  const params = useSearchParams();
  const queryFromRoute = (params.get("q") ?? "").slice(0, 300);
  const [f, setF] = useState(() => ({ ...initial, q: queryFromRoute }));
  const [pageNo, setPageNo] = useState(1);
  const [data, setData] = useState<Resp | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  const [revision, retry] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      setF({ ...initial, q: queryFromRoute });
      setPageNo(1);
      setOpen(null);
    }, 0);
    return () => clearTimeout(timer);
  }, [queryFromRoute]);
  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(() => {
      if (!a) return;
      setLoading(true);
      setErr(null);
      const p: Record<string, string> = { page: String(pageNo), pageSize: "40", sort: f.sort, order: f.order };
      (["q", "severity", "service", "component", "errorCode", "trace", "template", "related"] as const).forEach(
        (k) => f[k] && (p[k] = f[k]),
      );
      if (f.anomalyOnly) p.anomalyOnly = "1";
      if (f.incidentOnly) p.incidentOnly = "1";
      if (f.includeMetrics) p.includeMetrics = "1";
      api<Resp>(url("logs", p), { signal: abort.signal })
        .then((d) => {
          if (abort.signal.aborted) return;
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
  }, [a, url, f, pageNo, revision]);
  if (!a) return <Empty title="No analysis available" />;
  const set = (k: string, v: string | boolean) => {
    setOpen(null);
    setCopyStatus("");
    setPageNo(1);
    setF((x) => ({ ...x, [k]: v, ...(k === "related" ? {} : { related: "" }) }));
  };
  const active = [
    f.q && "Text query", f.severity && `Severity: ${f.severity}`, f.service && `Service: ${f.service}`,
    f.component && "Component", f.errorCode && "Error code", f.trace && "Trace ID",
    f.template && "Template", f.anomalyOnly && "Anomaly-only", f.incidentOnly && "Incident-linked",
    f.includeMetrics && "Metric snapshots",
  ].filter(Boolean);
  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus(`${label} copied.`);
    } catch {
      setCopyStatus(`Could not copy ${label.toLowerCase()}. Select and copy it manually.`);
    }
  }
  return (
    <div className="space-y-4">
      <PageHeader title="Log Explorer" subtitle="Search redacted events through the analysis cutoff.">
        <a className="export" href={url("export", { type: "logs" })}>
          <Download className="h-3.5 w-3.5" /> Export normalised CSV
        </a>
      </PageHeader>

      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 font-semibold"><Search size={16} aria-hidden="true" /> Event query</h2>
          <details className="max-w-full text-sm text-mute">
            <summary className="text-accent">Query syntax</summary>
            <p className="mt-2 max-w-md">Use plain words, quoted phrases, or fields: service, severity, message, trace, component, code, template, host and type.</p>
            <p className="mt-1">Example: <code>service:database severity:warn &quot;slow query&quot;</code></p>
          </details>
        </div>
        <div className="grid gap-2 md:grid-cols-4">
          <input
            className={cx(inputCls, "md:col-span-2")}
            placeholder="Search events by message or service"
            maxLength={300}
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
                setPageNo(1);
                setOpen(null);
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
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3 text-xs text-mute" aria-label="Applied filters">
          {f.related ? <span>Related events view · other query filters are not applied</span> : active.length ? active.map((label) => (
            <span key={String(label)} className="rounded border border-line bg-panel2 px-2 py-1">{label}</span>
          )) : <span>No filters applied</span>}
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
            {err} <Btn onClick={() => retry((n) => n + 1)}>Retry</Btn>
          </p>
        )}
        {loading && !data && <Spinner />}
        {data && !data.items.length && (
          <Empty title="No matching events" hint="Loosen the filters or advance the analysis time." />
        )}
        <p role="status" className="mb-2 text-xs text-mute">
          {loading ? "Updating results…" : data ? `${data.items.length} events on this page · UTC` : ""}
        </p>
        {!!data?.items.length && (
          <div aria-hidden="true" className="hidden grid-cols-[9rem_5rem_minmax(7rem,1fr)_minmax(12rem,3fr)_1rem] gap-3 border-b border-line px-2 pb-2 text-xs font-medium text-mute lg:grid">
            <span>Timestamp (UTC)</span><span>Severity</span><span>Service</span><span>Message</span>
          </div>
        )}
        <ul aria-label="Log results" aria-busy={loading} className="divide-y divide-line">
          {data?.items.map((e) => (
            <li key={e.event_id} className="py-1">
              <button
                type="button"
                className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 rounded px-2 py-2.5 text-left text-xs hover:bg-panel2 lg:grid-cols-[9rem_5rem_minmax(7rem,1fr)_minmax(12rem,3fr)_1rem]"
                onClick={(event) => { event.currentTarget.focus(); setCopyStatus(""); setOpen(e.event_id); }}
                aria-haspopup="dialog"
                aria-label={`Inspect event ${e.event_id}: ${e.severity}, ${e.service_name}, ${fmtDT(e.timestamp)}`}
              >
                <time className="tabnum text-mute">{fmtDT(e.timestamp).slice(5)}</time>
                <span className={cx("w-fit rounded border border-line bg-panel2 px-1.5 capitalize", e.severity === "error" || e.severity === "fatal" ? "text-red-300" : e.severity === "warn" ? "text-amber-300" : "text-mute")}>{e.severity}</span>
                <span className="min-w-0 break-words font-medium">{e.service_name}</span>
                <span className="col-span-2 row-start-3 min-w-0 break-words font-mono lg:col-span-1 lg:row-start-auto">
                  {e.message.length > 240 ? `${e.message.slice(0, 240)}…` : e.message}
                  {(e.anomalyIds.length > 0 || e.incidentIds.length > 0) && <span className="ml-2 font-sans text-mute">{[e.anomalyIds.length > 0 && "Anomaly", e.incidentIds.length > 0 && "Incident-linked"].filter(Boolean).join(" · ")}</span>}
                </span>
                <ChevronRight size={15} aria-hidden="true" className="col-start-2 row-start-2 justify-self-end text-mute lg:col-start-auto lg:row-start-auto" />
              </button>
              {open === e.event_id && (
                <Drawer title="Log details" onDismiss={() => setOpen(null)}>
                  <div className="space-y-4">
                    <p>
                      {fmtDT(e.timestamp)} · {e.service_name} · {e.severity}
                    </p>
                    <section className="rounded border border-line bg-panel2 p-3">
                      <h3 className="mb-2 text-sm font-semibold">Redacted event message</h3>
                      <p className="whitespace-pre-wrap break-words font-mono text-xs">{e.message}</p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Btn onClick={() => void copy("Message", e.message)}><Copy size={14} /> Copy message</Btn>
                        <Btn onClick={() => void copy("Event ID", e.event_id)}><Copy size={14} /> Copy event ID</Btn>
                        {e.trace_id && <Btn onClick={() => void copy("Trace ID", e.trace_id!)}>Copy trace ID</Btn>}
                      </div>
                      <p role="status" className="mt-1 text-xs text-mute">{copyStatus}</p>
                    </section>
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
                          ["environment", e.environment],
                          ["component", e.component],
                          ["request", e.request_id],
                          ["region", e.region],
                          ["instance", e.instance_id],
                          ["template message", e.message_template],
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
                    {METRIC_NAMES.some((metric) => e[metric] != null) && <section className="border-t border-line pt-3">
                      <h3 className="mb-2 text-sm font-semibold">Extracted metrics</h3>
                      <dl className="grid grid-cols-2 gap-2 text-xs">
                        {METRIC_NAMES.filter((metric) => e[metric] != null).map((metric) => (
                          <div key={metric}><dt className="text-mute">{metric.replaceAll("_", " ")}</dt><dd>{e[metric]}</dd></div>
                        ))}
                      </dl>
                    </section>}
                    <details>
                      <summary className="cursor-pointer text-xs text-accent">Redacted structured attributes</summary>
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
