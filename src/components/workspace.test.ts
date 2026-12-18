import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { defaultConfig } from "@/lib/engine/config";
import { buildDemoInput } from "@/lib/engine/demo";
import { analyzeAt, buildContext } from "@/lib/engine/orchestrator";
import { Shell } from "./Shell";
import { layoutGraph } from "./GraphView";
import Overview from "@/app/page";
import Incidents from "@/app/incidents/page";
import Detail from "@/app/incidents/[id]/page";
import Predictive from "@/app/predictive/page";
import RootCause from "@/app/root-cause/page";
import Topology from "@/app/topology/page";
import Logs from "@/app/logs/page";
import Replay from "@/app/replay/page";
import Advisor from "@/app/advisor/page";
import Agents from "@/app/agents/page";
import Evaluation from "@/app/evaluation/page";
import Data from "@/app/data/page";
import Settings from "@/app/settings/page";

const cfg = defaultConfig();
const analysis = {
  ...analyzeAt(buildContext(buildDemoInput("db-pool", cfg)!, cfg), null),
  workflow: {},
  ingestionWarnings: [],
};
const context = {
  analysis,
  evidenceId: null,
  authChecked: true,
  datasets: [analysis.dataset],
  datasetId: analysis.dataset.id,
  role: "admin",
  user: { email: "test@example.invalid" },
  url: (path: string) => "/api/v1/" + path,
};
vi.mock("./AppProvider", () => ({
  AppProvider: ({ children }: { children: ReactNode }) => children,
  useApp: () => context,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({}),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ id: analysis.incidents[0].id }),
}));
const views: [ComponentType, string][] = [
  [Overview, "Risk trajectory"],
  [Incidents, "Find incident"],
  [Detail, "Acknowledge"],
  [Predictive, "Forecast horizon"],
  [RootCause, "evidence graph"],
  [Topology, "Dependency graph"],
  [Logs, "Query syntax"],
  [Replay, "Replay time scrubber"],
  [Advisor, "Ask the advisor"],
  [Agents, "Run "],
  [Evaluation, "Run evaluation"],
  [Data, "Choose log file"],
  [Settings, "Loading…"],
];
for (const [view, marker] of views)
  test("renders " + view.name, () => {
    const html = renderToStaticMarkup(createElement(Shell, null, createElement(view)));
    expect(html).toContain(marker);
    expect(html).toContain("Search workspace");
    expect(html).not.toContain("NaN");
  });
test("sign-in gates operational content and hides unconfigured identity providers", () => {
  const saved = context.user;
  try {
    Object.assign(context, { user: null });
    const html = renderToStaticMarkup(createElement(Shell, null, createElement(Overview)));
    expect(html).toContain("Show password");
    expect(html).not.toMatch(/Risk trajectory|Sign in with SSO|admin@logpulse|Explore demo workspace/);
  } finally {
    context.user = saved;
  }
});
test("all incident graph nodes fit without intersecting", () => {
  for (const { graph } of analysis.incidents) {
    const { nodes, width, height } = layoutGraph(graph.nodes, graph.edges);
    expect(nodes.length).toBe(graph.nodes.length);
    nodes.forEach((a, i) => {
      expect(a.x + a.w).toBeLessThanOrEqual(width);
      expect(a.y + a.h).toBeLessThanOrEqual(height);
      for (const b of nodes.slice(i + 1))
        expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
    });
  }
});
