import { describe, expect, it } from "vitest";
import { layoutGraph } from "./GraphView";
import type { GraphEdge, GraphNode } from "@/lib/engine/types";

describe("investigation graph layout", () => {
  const service = (id: string): GraphNode => ({ id, type: "service", label: id });
  const dep = (source: string, target: string): GraphEdge => ({
    id: source + ">" + target, source, target, type: "depends_on",
  });
  it("places acyclic dependency arrows left to right", () => {
    const graph = layoutGraph(["app", "redis", "host"].map(service), [dep("app", "redis"), dep("redis", "host")]);
    const x = Object.fromEntries(graph.nodes.map(n => [n.id, n.x]));
    expect(x.app).toBeLessThan(x.redis);
    expect(x.redis).toBeLessThan(x.host);
  });
  it("retains cyclic nodes with finite positions and no overlaps", () => {
    const graph = layoutGraph(["a", "b", "c", "d"].map(service), [dep("a", "b"), dep("b", "a"), dep("b", "c")]);
    expect(graph.nodes).toHaveLength(4);
    for (const n of graph.nodes) {
      expect(n.x + n.w).toBeLessThan(graph.width);
      expect(n.y + n.h).toBeLessThan(graph.height);
      for (const other of graph.nodes.filter(x => x !== n)) {
        expect(n.x + n.w <= other.x || other.x + other.w <= n.x ||
          n.y + n.h <= other.y || other.y + other.h <= n.y).toBe(true);
      }
    }
  });
  it("grows the node with long labels rather than ellipsizing", () => {
    const graph = layoutGraph([service("short"), service("Long service name with meaningful information that cannot be permanently clipped")], []);
    expect(graph.nodes.find(n => n.id !== "short")!.h).toBeGreaterThan(graph.nodes.find(n => n.id === "short")!.h);
  });
});
