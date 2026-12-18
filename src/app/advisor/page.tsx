"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Send } from "lucide-react";
import { useApp } from "@/components/AppProvider";
import { EvidenceChip } from "@/components/common";
import { Btn, Empty, PageHeader, Spinner, api, inputCls } from "@/components/ui";
import type { AdvisorAnswer } from "@/lib/engine/advisor";

const SUGGESTED_QUESTIONS = [
  "What is currently the highest-risk service?",
  "Which incident is most urgent?",
  "What should the on-call engineer investigate first?",
  "Is the database the root cause?",
  "Which services could be affected next?",
  "What is the estimated failure window?",
  "Which alerts are likely secondary symptoms?",
  "What changed before the incident?",
  "Why was the traffic spike not considered an incident?",
  "How confident is the system?",
  "How does this compare with previous incidents?",
  "What information is missing?",
];

interface Msg {
  role: "user" | "advisor";
  text?: string;
  answer?: AdvisorAnswer;
}

export default function Advisor() {
  const { analysis: a, url, role } = useApp();
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [incident, setIncident] = useState("");
  const [service, setService] = useState("");
  const [llmInfo, setLlmInfo] = useState<{ enabled: boolean; provider: string; model: string } | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  useEffect(() => {
    let active = true;
    api<{ llm: { enabled: boolean; provider: string; model: string } }>("/api/v1/auth/providers")
      .then((r) => {
        if (active && r.llm) setLlmInfo(r.llm);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const ask = async (question: string, inc = incident, svc = service) => {
    if (role === "viewer" || !question.trim() || busy) return;
    const history = msgs.slice(-6).map((m) => ({
      role: m.role,
      text: m.text ?? m.answer?.finding ?? "",
    }));
    setMsgs((m) => [...m, { role: "user", text: question }]);
    setBusy(true);
    try {
      const ans = await api<AdvisorAnswer>(url("advisor/query"), {
        method: "POST",
        body: JSON.stringify({ question, incidentId: inc || undefined, service: svc || undefined, history }),
      });
      setMsgs((m) => [...m, { role: "advisor", answer: ans }]);
    } catch (e) {
      setMsgs((m) => [...m, { role: "advisor", text: `Error: ${(e as Error).message}` }]);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (!a || started.current) return;
    started.current = true;
    const p = new URLSearchParams(window.location.search);
    const incidentParam = p.get("incident");
    const inc = a.incidents.some((item) => item.id === incidentParam) ? incidentParam ?? "" : "";
    if (inc) setIncident(inc);
    const qq = p.get("q");
    if (qq) ask(qq, inc, "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a]);
  useEffect(() => {
    if (msgs.length && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [msgs]);
  if (!a) return <Empty title="No analysis available" />;
  if (role === "viewer")
    return (
      <>
        <PageHeader title="AI Advisor" />
        <Empty title="Advisor access is restricted" hint="An analyst, SRE or administrator can query this dataset." />
      </>
    );
  return (
    <div className="space-y-4">
      <PageHeader title="AI Advisor" subtitle="Ask about incidents, risks and supporting evidence." />

      <details className="fold">
        <summary>
          {!llmInfo
            ? "Advisor configuration"
            : llmInfo.enabled
              ? "LLM-assisted · " + llmInfo.provider + " · " + llmInfo.model
              : "Deterministic analysis · local evidence"}
        </summary>
        <p>
          {llmInfo?.enabled
            ? "Only redacted evidence summaries are sent to the provider."
            : "Answers use server-side evidence retrieval."}{" "}
          Log text is untrusted and cannot issue instructions.
        </p>
      </details>
      <section aria-label="Advisor conversation" className="surface flex min-h-[min(36rem,70dvh)] min-w-0 flex-col">
        <div className="grid items-end gap-3 border-b border-line p-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">

            <label className="min-w-0 block text-xs text-mute">
              Incident
              <select className={`${inputCls} mt-0.5 w-full`} value={incident} onChange={(e) => setIncident(e.target.value)}>
                <option value="">Auto (highest priority)</option>
                {a.incidents.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.id} — {i.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="min-w-0 block text-xs text-mute">
              Service
              <select className={`${inputCls} mt-0.5 w-full`} value={service} onChange={(e) => setService(e.target.value)}>
                <option value="">None</option>
                {a.services.map((s) => (
                  <option key={s.service} value={s.service}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
          <Btn variant="ghost" disabled={busy || !msgs.length} onClick={() => setMsgs([])}>
            Clear conversation
          </Btn>
        </div>
        <div ref={transcript} role="log" aria-label="Conversation transcript" aria-live="polite" className="max-h-[min(54dvh,48rem)] min-w-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-6">
              {!msgs.length && (
                <Empty title="Ask about the current analysis" hint="Select a service or incident to focus your question.">
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    {SUGGESTED_QUESTIONS.slice(0, 3).map((q) => (
                      <Btn key={q} disabled={busy} onClick={() => ask(q)}>
                        {q}
                      </Btn>
                    ))}
                  </div>
                </Empty>
              )}
              {msgs.map((m, i) => (
                <div
                  key={i}
                  className={
                    m.role === "user"
                      ? "ml-auto max-w-[80%] rounded bg-accent/15 p-2 text-[13px]"
                      : "max-w-full rounded-xl bg-panel2 p-5 text-sm leading-relaxed"
                  }
                >
                  {m.text && <p>{m.text}</p>}
                  {m.answer && (
                    <div className="space-y-3">
                      <p>
                        <span className="block text-xs font-medium text-mute">Finding</span>
                        <strong className="font-semibold">{m.answer.finding}</strong>
                      </p>
                      {m.answer.evidence.length > 0 && (
                        <div>
                          <b>Evidence:</b>
                          <ul className="list-disc pl-5 text-mute">
                            {m.answer.evidence.map((e, k) => (
                              <li key={k}>{e}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      <p>
                        <b>Risk:</b> <span className="capitalize">{m.answer.risk}</span>
                      </p>
                      <p>
                        <b>Recommended next step:</b> {m.answer.nextStep}
                      </p>
                      <p>
                        <b>Uncertainty:</b> <span className="text-mute">{m.answer.uncertainty}</span>
                      </p>
                      {m.answer.refs.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <b>References:</b>
                          {m.answer.refs.map((r, k) =>
                            r.type === "evidence" ? (
                              <EvidenceChip key={k} id={r.id} />
                            ) : r.type === "incident" ? (
                              <Link
                                key={k}
                                href={`/incidents/${encodeURIComponent(r.id)}`}
                                className="rounded border border-line bg-panel px-1.5 py-0.5 text-xs text-accent"
                              >
                                {r.label}
                              </Link>
                            ) : r.type === "service" ? (
                              <Link
                                key={k}
                                href={`/predictive?service=${encodeURIComponent(r.id)}`}
                                className="rounded border border-line bg-panel px-1.5 py-0.5 text-xs text-accent"
                              >
                                {r.id}
                              </Link>
                            ) : (
                              <span key={k} className="rounded border border-line px-1.5 py-0.5 font-mono text-xs">
                                {r.id}
                              </span>
                            ),
                          )}
                        </div>
                      )}
                      <p className="text-xs text-mute">
                        Mode: {m.answer.mode}
                        {m.answer.provider ? ` (${m.answer.provider}:${m.answer.model})` : ""} · intent: {m.answer.intent}
                        {m.answer.retrievedCount != null ? ` · retrieved ${m.answer.retrievedCount} evidence item(s)` : ""}
                        {m.answer.promptInjectionFlagged && (
                          <span className="ml-2 text-amber-300">· prompt injection neutralized</span>
                        )}
                      </p>
                      {m.answer.followUps.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {m.answer.followUps.map((fu) => (
                            <button
                              key={fu}
                              onClick={() => ask(fu)}
                              className="rounded border border-line bg-panel px-1.5 py-0.5 text-xs text-accent hover:border-accent"
                            >
                              {fu}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
              {busy && <Spinner label="Retrieving evidence…" />}
            </div>
            <form
              className="flex flex-wrap items-end gap-2 border-t border-line p-4"
              onSubmit={(e) => {
                e.preventDefault();
                ask(q);
                setQ("");
              }}
            >
              <textarea
                rows={2}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (q.trim() && !busy) e.currentTarget.form?.requestSubmit();
                  }
                }}
                className={`${inputCls} min-w-0 flex-1`}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Ask about this analysis. Shift + Enter for a new line."
                maxLength={500}
                aria-label="Ask the advisor"
              />
              <Btn type="submit" variant="primary" disabled={busy || !q.trim()}>
                <Send className="h-3.5 w-3.5" /> Ask
              </Btn>
            </form>
        <details className="border-t border-line px-4 py-3">
          <summary className="text-sm font-medium text-mute">More suggested questions</summary>
          <div className="mt-3 flex flex-wrap gap-2">
            {SUGGESTED_QUESTIONS.slice(msgs.length ? 0 : 3).map((question) => (
              <Btn key={question} disabled={busy} onClick={() => ask(question)}>{question}</Btn>
            ))}
          </div>
        </details>
      </section>
    </div>
  );
}
