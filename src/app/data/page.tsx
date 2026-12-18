"use client";
import { useEffect, useState } from "react";
import { Database, Download, RotateCcw, Trash2, Upload } from "lucide-react";
import { useApp } from "@/components/AppProvider";
import { Btn, Card, Disclosure, Empty, PageHeader, Spinner, api, fmtDT, inputCls, pctf } from "@/components/ui";
import type { IngestionReport, LogTemplate } from "@/lib/engine/types";
import { CANONICAL_FIELDS, LIMITS } from "@/lib/engine/ingest";

interface Preview {
  format: string;
  delimiter?: string;
  totalLines: number;
  fields: string[];
  suggestedMapping: Record<string, string>;
  sample: Record<string, unknown>[];
  rejectedSample: { line: number; reason: string; raw: string }[];
  rejectedCount: number;
}
interface Detail {
  dataset: { name: string; synthetic: boolean };
  report: IngestionReport;
  templates: LogTemplate[];
  services: string[];
}

export default function DataSources() {
  const { datasets, datasetId, setDatasetId, reloadDatasets, analysis: a, url, refresh, role } = useApp();
  const canUpload = role === "admin" || role === "sre" || role === "analyst";
  const canDelete = role === "admin" || role === "sre";
  const [detail, setDetail] = useState<(Detail & { id: string }) | null>(null);
  const [file, setFile] = useState<{ name: string; content: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const [detailError, setDetailError] = useState<{ id: string; message: string } | null>(null);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    api<Detail>(`/api/v1/datasets/${encodeURIComponent(datasetId)}`)
      .then((d) => {
        if (active) {
          setDetail({ ...d, id: datasetId });
          setDetailError(null);
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setDetail(null);
          setDetailError({ id: datasetId, message: error instanceof Error ? error.message : "Could not load ingestion report." });
        }
      });
    return () => {
      active = false;
    };
  }, [datasetId, detailAttempt]);
  const activeDetail = detail?.id === datasetId ? detail : null;
  const [filter, setFilter] = useState("All");
  const [query, setQuery] = useState("");
  const matches = datasets.filter((d) =>
    (filter === "All" || filter === (d.kind === "upload" ? "Uploads" : d.synthetic ? "Synthetic" : "LogHub")) &&
    `${d.name} ${d.description}`.toLowerCase().includes(query.trim().toLowerCase())
  );
  const onFile = async (f: File | null) => {
    setPreview(null);
    setMsg(null);
    if (!f) return;
    if (f.size > LIMITS.maxBytes)
      return setMsg({ ok: false, text: `File is ${(f.size / 1048576).toFixed(1)} MB; the limit is ${LIMITS.maxBytes / 1048576} MB.` });
    const content = await f.text();
    setFile({ name: f.name, content });
    setName(f.name);
    try {
      const p = await api<Preview>("/api/v1/datasets?preview=1", {
        method: "POST",
        body: JSON.stringify({ filename: f.name, content }),
      });
      setPreview(p);
      setMapping(p.suggestedMapping);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const doImport = async () => {
    if (!file) return;
    setBusy(true);
    try {
      const r = await api<{ summary: { id: string; eventCount: number }; report: IngestionReport }>("/api/v1/datasets", {
        method: "POST",
        body: JSON.stringify({ name, filename: file.name, content: file.content, mapping }),
      });
      setMsg({
        ok: true,
        text: `Imported ${r.summary.eventCount.toLocaleString()} events (${r.report.rejectedRecords} rejected, ${r.report.duplicateRecords} duplicates). Analysis is running on the new dataset.`,
      });
      await reloadDatasets();
      setDatasetId(r.summary.id);
      setFile(null);
      setPreview(null);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const del = async (id: string) => {
    if (!confirm("Delete this uploaded dataset and its workflow state?")) return;
    try {
      await api(`/api/v1/datasets/${id}`, { method: "DELETE" });
      await reloadDatasets();
      setDatasetId("demo-memory-leak");
      setMsg({ ok: true, text: "Dataset deleted." });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const reset = async () => {
    if (!confirm("Reset demo workflow notes, feedback and settings?")) return;
    await api("/api/v1/demo/reset", { method: "POST" });
    setDatasetId("demo-memory-leak");
    refresh();
    setMsg({
      ok: true,
      text: "Demo reset: workflow notes, feedback and settings restored to defaults; demo data regenerates deterministically.",
    });
  };
  const rep = activeDetail?.report;
  return (
    <div className="space-y-4">
      <PageHeader title="Data Sources" subtitle="Choose a scenario, benchmark or organization upload.">
        <Btn disabled={!canDelete} onClick={reset}>
          <RotateCcw className="h-3.5 w-3.5" /> Reset demo state
        </Btn>
      </PageHeader>
      {msg && (
        <div
          className={`rounded border p-2 text-sm ${msg.ok ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200" : "border-red-500/40 bg-red-500/10 text-red-200"}`}
          role="status"
        >
          {msg.text}
        </div>
      )}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card title="Datasets" subtitle="Select to analyse. Synthetic scenarios are seeded and reproducible.">
          <label className="mb-3 block text-xs text-mute">
            Find a dataset
            <input className={inputCls + " mt-1 w-full"} type="search" value={query}
              onChange={(e) => setQuery(e.target.value)} placeholder="Search names and descriptions" />
          </label>
          <div className="switches">
            {["All", "Synthetic", "LogHub", "Uploads"].map((k) => (
              <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>
                {k}
              </button>
            ))}
          </div>
          {!matches.length && <p role="status" className="py-6 text-mute">No matching datasets.</p>}
          <ul className="mt-3 max-h-[520px] divide-y divide-line overflow-auto">
            {matches.map((d) => (
                <li
                  key={d.id}
                  className={`flex flex-wrap items-start gap-3 px-2 py-3 text-sm ${d.id === datasetId ? "bg-accent/10" : ""}`}
                >
                  <Database className="h-4 w-4 shrink-0 text-mute" aria-hidden />
                  <div className="min-w-40 flex-1">
                    <div className="font-medium">
                      {d.name}{" "}
                      {d.synthetic && (
                        <span className="ml-1 rounded bg-amber-500/20 px-1 text-xs text-amber-300">SYNTHETIC</span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-mute">{d.description}</p>
                    <p className="mt-1 text-xs text-mute">{d.kind === "upload" ? "Organization upload" : d.synthetic ? "Seeded scenario" : "Public LogHub benchmark"}</p>
                  </div>
                  {d.id !== datasetId ? (
                    <Btn onClick={() => setDatasetId(d.id)}>Analyse</Btn>
                  ) : (
                    <span className="text-xs text-accent">active</span>
                  )}
                  {d.kind === "upload" && canDelete && (
                    <Btn variant="danger" onClick={() => del(d.id)} title="Delete dataset">
                      <Trash2 className="h-3.5 w-3.5" />
                    </Btn>
                  )}
                </li>
              ))}
          </ul>
        </Card>
        <Card
          title="Upload a log file"
          subtitle={`Up to ${LIMITS.maxBytes / 1048576} MB and ${LIMITS.maxLines.toLocaleString()} lines. Supports .log, .txt, .csv, .tsv, .json, .jsonl, .ndjson and .out.`}
        >
          <label
            className="block cursor-pointer rounded-xl border border-dashed border-line bg-app p-4 text-center hover:border-accent"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (canUpload) void onFile(e.dataTransfer.files[0] ?? null);
            }}
          >
            <Database className="mx-auto mb-3 text-accent" />
            <b>{canUpload ? "Drop a log file or browse" : "Upload permission required"}</b>
            <br />
            <input
              type="file"
              disabled={!canUpload}
              accept=".log,.txt,.csv,.tsv,.json,.jsonl,.ndjson,.out"
              onChange={(e) => onFile(e.target.files?.[0] ?? null)}
              aria-label="Choose log file"
              className="mt-4 text-sm file:mr-3 file:rounded-md file:bg-panel2 file:p-2"
            />
          </label>
          {preview && (
            <div className="mt-3 space-y-2 text-sm">
              <p>
                Detected format: <b>{preview.format}</b>
                {preview.delimiter ? ` (delimiter ${preview.delimiter})` : ""} · {preview.totalLines.toLocaleString()} lines
                · {preview.fields.length} fields · {preview.rejectedCount} line(s) not parseable in preview.
              </p>
              <label className="block text-xs text-mute">
                Dataset name
                <input
                  className={`${inputCls} mt-0.5 w-full`}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={120}
                />
              </label>
              <div>
                <div className="mb-1 text-xs uppercase tracking-wide text-mute">
                  Field mapping (auto-detected; adjust if needed)
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {CANONICAL_FIELDS.map((cf) => (
                    <label key={cf} className="flex items-center justify-between gap-2 text-xs">
                      {cf}
                      <select
                        className={inputCls}
                        value={mapping[cf] ?? ""}
                        onChange={(e) => setMapping((m) => ({ ...m, [cf]: e.target.value }))}
                      >
                        <option value="">— none —</option>
                        {preview.fields.map((f) => (
                          <option key={f}>{f}</option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              </div>
              <details>
                <summary className="cursor-pointer text-accent">Preview first records</summary>
                <pre className="max-h-48 overflow-auto rounded bg-panel2 p-2 text-xs">
                  {JSON.stringify(preview.sample.slice(0, 5), null, 2)}
                </pre>
              </details>
              <Btn variant="primary" disabled={busy || !mapping.timestamp} onClick={doImport}>
                <Upload className="h-3.5 w-3.5" /> Import & analyse
              </Btn>
              {!mapping.timestamp && <p className="text-amber-300">A timestamp field mapping is required.</p>}
            </div>
          )}
          <p className="mt-3 text-xs text-mute">
            Secrets (tokens, passwords, JWTs, connection strings) and — by default — email addresses are redacted at
            ingestion. Malformed rows are never silently dropped: they appear in the rejected-records list below.
          </p>
        </Card>
      </div>
      <Card
        title="Ingestion report"
        subtitle={activeDetail ? `${activeDetail.dataset.name}` : ""}
        actions={
          <a className="export" href={url("export", { type: "logs" })}>
            <Download className="h-3.5 w-3.5" /> Normalised CSV
          </a>
        }
      >
        {!rep ? (
          detailError?.id === datasetId ? (
            <div role="alert" className="space-y-2">
              <p>{detailError.message}</p>
              <Btn onClick={() => { setDetailError(null); setDetailAttempt((n) => n + 1); }}>Retry report</Btn>
            </div>
          ) : <Spinner label="Loading ingestion report…" />
        ) : (
          <div className="space-y-3 text-sm">
            {rep.synthetic && (
              <Disclosure tone="warn">
                Synthetic dataset generated by a seeded simulator (11 services). Ground-truth labels are held separately and
                used only for evaluation.
              </Disclosure>
            )}
            <section aria-label="Ingestion summary" className="border-b border-line pb-4">
              <h3 className="mb-2 font-semibold">Summary</h3>
              <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
                {[
                  ["Format", rep.format],
                  ["Total records", rep.totalRecords.toLocaleString()],
                  ["Parsed", rep.parsedRecords.toLocaleString()],
                  ["Rejected", rep.rejectedRecords],
                  ["Parse success", pctf(rep.totalRecords ? rep.parsedRecords / rep.totalRecords : null)],
                  ["From", fmtDT(rep.timeRange?.start)],
                  ["To", fmtDT(rep.timeRange?.end)],
                ].map(([label, value]) => <div key={label}><dt className="text-xs text-mute">{label}</dt><dd className="font-semibold">{value}</dd></div>)}
              </dl>
            </section>
            <div className="grid gap-4 md:grid-cols-2">
              <section aria-label="Data quality">
                <h3 className="mb-2 font-semibold">Data quality</h3>
                <p className="mb-2 text-xs text-mute">Missing fields are reported separately from parsing rejections.</p>
                <dl className="grid grid-cols-2 gap-2">
                  {[
                    ["Duplicates", rep.duplicateRecords],
                    ["Missing timestamps", rep.missingTimestamps],
                    ["Missing service", rep.missingServices],
                    ["Missing severity", rep.missingSeverity],
                    ["Redactions applied", rep.redactions],
                  ].map(([label, value]) => <div key={label}><dt className="text-xs text-mute">{label}</dt><dd className="font-semibold">{value}</dd></div>)}
                </dl>
                {rep.warnings.length > 0 && <ul className="mt-2 list-disc pl-5 text-amber-300">{rep.warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
              </section>
              <section aria-label="Discovered services and fields" className="space-y-2">
                <h3 className="font-semibold">Discovered services and fields</h3>
                <p><b>Services ({rep.services.length}):</b> {rep.services.join(", ") || "None"}</p>
                <p><b>Severity:</b> {Object.entries(rep.severityDistribution).map(([k, v]) => `${k}: ${v.toLocaleString()}`).join(" · ") || "No severity values"}</p>
                <p><b>Metric fields:</b> {rep.metricFields.join(", ") || "None"}</p>
              </section>
            </div>
            <details>
              <summary className="cursor-pointer text-accent">Field mapping used</summary>
              <pre className="overflow-auto rounded bg-panel2 p-2 text-xs">{JSON.stringify(rep.mapping, null, 2)}</pre>
            </details>
            <details>
              <summary className="cursor-pointer text-accent">Rejected records ({rep.rejectedRecords})</summary>
              {rep.rejectedSample.length ? (
                <table className="mt-1 w-full text-left text-xs">
                  <thead className="text-mute">
                    <tr>
                      <th>Line</th>
                      <th>Reason</th>
                      <th>Raw (truncated)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rep.rejectedSample.slice(0, 50).map((r, i) => (
                      <tr key={i} className="border-t border-line align-top">
                        <td className="py-0.5">{r.line}</td>
                        <td>{r.reason}</td>
                        <td className="break-all font-mono">{r.raw.slice(0, 160)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="text-mute">None.</p>
              )}
            </details>
            <details>
              <summary className="cursor-pointer text-accent">Top discovered log templates</summary>
              <ul className="mt-1 space-y-0.5 font-mono text-xs">
                {activeDetail?.templates.slice(0, 15).map((t) => (
                  <li key={t.id}>
                    <span className="text-mute">
                      {t.count}× {t.errorCount ? `(${t.errorCount} err)` : ""}
                    </span>{" "}
                    {t.template}
                  </li>
                ))}
              </ul>
            </details>
          </div>
        )}
      </Card>
      {!a && <Empty title="Loading…" />}
    </div>
  );
}
