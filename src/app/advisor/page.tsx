"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Send } from "lucide-react";
import { useApp } from "@/components/AppProvider";
import { EvidenceChip, ModeNotice } from "@/components/common";
import { Btn, Card, Disclosure, Empty, PageHeader, Spinner, api, inputCls } from "@/components/ui";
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

interface Msg { role: "user" | "advisor"; text?: string; answer?: AdvisorAnswer }

export default function Advisor() {
  const { analysis: a, url } = useApp();
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [incident, setIncident] = useState("");
  const [service, setService] = useState("");
  const [llmInfo, setLlmInfo] = useState<{ enabled: boolean; provider: string; model: string } | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  useEffect(() => {
    let active = true;
    api<{ llm: { enabled: boolean; provider: string; model: string } }>("/api/v1/auth/providers")
      .then((r) => { if (active && r.llm) setLlmInfo(r.llm); })
      .catch(() => {});
    return () => { active = false; };
  }, []);
  const ask = async (question: string, inc = incident, svc = service) => {
    if (!question.trim() || busy) return;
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
    const inc = p.get("incident") ?? "";
    if (inc) setIncident(inc);
    const qq = p.get("q");
    if (qq) ask(qq, inc, "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a]);
  useEffect(() => { end.current?.scrollIntoView({ behavior: "smooth" }); }, [msgs]);
  if (!a) return <Empty title="No analysis available" />;
  return (
    <div className="space-y-4">
      <PageHeader title="AI Advisor" subtitle="Ask operational questions. Answers are composed only from the analysed dataset (events, anomalies, incidents, forecasts) with clickable evidence references." />
      <ModeNotice />
      <Disclosure tone={llmInfo?.enabled ? "info" : "warn"}>
        {llmInfo?.enabled
          ? <><b>Advisor mode: LLM-assisted ({llmInfo.provider}: {llmInfo.model}) with deterministic evidence grounding.</b> Only redacted, prompt-injection-isolated evidence summaries are sent externally.</>
          : <><b>Advisor mode: deterministic evidence-grounded engine.</b> No external LLM is connected; nothing leaves this server. Log text is treated as untrusted data and is never interpreted as instructions.</>}
      </Disclosure>
      <div className="grid gap-4 xl:grid-cols-4">
        <div className="space-y-4 xl:col-span-3">
          <Card title="Conversation" className="min-h-96" actions={<Btn variant="ghost" onClick={() => setMsgs([])}>Clear</Btn>}>
            <div className="max-h-[560px] space-y-3 overflow-y-auto" aria-live="polite">
              {!msgs.length && <Empty title="Ask about the current analysis" hint="Try a suggested question on the right. Context-aware: select an incident or service to focus follow-ups." />}
              {msgs.map((m, i) => (
                <div key={i} className={m.role === "user" ? "ml-auto max-w-[80%] rounded bg-accent/15 p-2 text-[13px]" : "max-w-full rounded border border-line bg-panel2 p-3 text-[12px]"}>
                  {m.text && <p>{m.text}</p>}
                  {m.answer && (
                    <div className="space-y-1.5">
                      <p><b>Finding:</b> {m.answer.finding}</p>
                      {m.answer.evidence.length > 0 && <div><b>Evidence:</b><ul className="list-disc pl-5 text-mute">{m.answer.evidence.map((e, k) => <li key={k}>{e}</li>)}</ul></div>}
                      <p><b>Risk:</b> <span className="capitalize">{m.answer.risk}</span></p>
                      <p><b>Recommended next step:</b> {m.answer.nextStep}</p>
                      <p><b>Uncertainty:</b> <span className="text-mute">{m.answer.uncertainty}</span></p>
                      {m.answer.refs.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5"><b>References:</b>
                          {m.answer.refs.map((r, k) => r.type === "evidence" ? <EvidenceChip key={k} id={r.id} /> : r.type === "incident" ? <Link key={k} href={`/incidents/${r.id}`} className="rounded border border-line bg-panel px-1.5 py-0.5 text-[11px] text-accent">{r.label.slice(0, 40)}</Link> : r.type === "service" ? <Link key={k} href={`/predictive?service=${r.id}`} className="rounded border border-line bg-panel px-1.5 py-0.5 text-[11px] text-accent">{r.id}</Link> : <span key={k} className="rounded border border-line px-1.5 py-0.5 font-mono text-[10px]">{r.id}</span>)}
                        </div>
                      )}
                      <p className="text-[10px] text-mute">
                        Mode: {m.answer.mode}{m.answer.provider ? ` (${m.answer.provider}:${m.answer.model})` : ""} · intent: {m.answer.intent}
                        {m.answer.retrievedCount != null ? ` · retrieved ${m.answer.retrievedCount} evidence item(s)` : ""}
                        {m.answer.promptInjectionFlagged && <span className="ml-2 text-amber-300">· prompt injection neutralized</span>}
                      </p>
                      {m.answer.followUps.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {m.answer.followUps.map((fu) => (
                            <button key={fu} onClick={() => ask(fu)} className="rounded border border-line bg-panel px-1.5 py-0.5 text-[11px] text-accent hover:border-accent">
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
              <div ref={end} />
            </div>
            <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); ask(q); setQ(""); }}>
              <input className={`${inputCls} flex-1`} value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. Why is the payment service degrading?" maxLength={500} aria-label="Ask the advisor" />
              <Btn type="submit" variant="primary" disabled={busy || !q.trim()}><Send className="h-3.5 w-3.5" /> Ask</Btn>
            </form>
          </Card>
        </div>
        <div className="space-y-4">
          <Card title="Context">
            <label className="mb-2 block text-[11px] text-mute">Incident<select className={`${inputCls} mt-0.5 w-full`} value={incident} onChange={(e) => setIncident(e.target.value)}><option value="">Auto (highest priority)</option>{a.incidents.map((i) => <option key={i.id} value={i.id}>{i.id} — {i.title.slice(0, 32)}</option>)}</select></label>
            <label className="block text-[11px] text-mute">Service<select className={`${inputCls} mt-0.5 w-full`} value={service} onChange={(e) => setService(e.target.value)}><option value="">None</option>{a.services.map((s) => <option key={s.service} value={s.service}>{s.label}</option>)}</select></label>
          </Card>
          <Card title="Suggested questions">
            <ul className="space-y-1">{SUGGESTED_QUESTIONS.map((s) => <li key={s}><button className="w-full rounded border border-line px-2 py-1 text-left text-[12px] hover:border-accent" onClick={() => ask(s)}>{s}</button></li>)}</ul>
          </Card>
        </div>
      </div>
    </div>
  );
}
