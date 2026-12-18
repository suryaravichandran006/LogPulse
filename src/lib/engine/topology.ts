import type { AnalysisConfig, ServiceConfig } from "./types";

/** Demonstration topology. `from` depends on `to`. Users can edit this in Settings. */
export const DEMO_SERVICES: Record<string, ServiceConfig & { label: string; aliases: string[] }> = {
  "api-gateway": { label: "API Gateway", tier: 1, sloLatencyMs: 250, sloErrorRate: 0.01, sloAvailability: 99.9, aliases: ["gateway", "api gateway", "api-gateway"] },
  "auth-service": { label: "Authentication Service", tier: 1, sloLatencyMs: 150, sloErrorRate: 0.01, sloAvailability: 99.95, aliases: ["auth", "authentication", "login"] },
  "user-service": { label: "User Service", tier: 2, sloLatencyMs: 250, sloErrorRate: 0.01, sloAvailability: 99.9, aliases: ["user", "users", "profile"] },
  "payment-service": { label: "Payment Service", tier: 1, sloLatencyMs: 400, sloErrorRate: 0.005, sloAvailability: 99.95, aliases: ["payment", "payments", "billing"] },
  "order-service": { label: "Order Service", tier: 1, sloLatencyMs: 350, sloErrorRate: 0.01, sloAvailability: 99.9, aliases: ["order", "orders", "checkout"] },
  "inventory-service": { label: "Inventory Service", tier: 2, sloLatencyMs: 250, sloErrorRate: 0.01, sloAvailability: 99.9, aliases: ["inventory", "stock", "warehouse"] },
  "notification-service": { label: "Notification Service", tier: 3, sloLatencyMs: 500, sloErrorRate: 0.02, sloAvailability: 99.5, aliases: ["notification", "notifications", "notify", "email"] },
  "postgres-db": { label: "PostgreSQL Database", tier: 0, sloLatencyMs: 50, sloErrorRate: 0.005, sloAvailability: 99.99, aliases: ["database", "postgres", "db", "postgresql", "connection pool"] },
  "redis-cache": { label: "Redis Cache", tier: 0, sloLatencyMs: 10, sloErrorRate: 0.005, sloAvailability: 99.95, aliases: ["redis", "cache"] },
  "message-queue": { label: "Message Queue", tier: 0, sloLatencyMs: 50, sloErrorRate: 0.005, sloAvailability: 99.95, aliases: ["queue", "mq", "broker", "message queue", "backlog"] },
  "background-worker": { label: "Background Worker", tier: 3, sloLatencyMs: 2500, sloErrorRate: 0.02, sloAvailability: 99.0, aliases: ["worker", "background", "jobs"] },
};

export const DEMO_DEPENDENCIES: { from: string; to: string }[] = [
  { from: "api-gateway", to: "auth-service" },
  { from: "api-gateway", to: "user-service" },
  { from: "api-gateway", to: "order-service" },
  { from: "api-gateway", to: "payment-service" },
  { from: "auth-service", to: "redis-cache" },
  { from: "auth-service", to: "postgres-db" },
  { from: "user-service", to: "auth-service" },
  { from: "user-service", to: "postgres-db" },
  { from: "user-service", to: "redis-cache" },
  { from: "order-service", to: "inventory-service" },
  { from: "order-service", to: "payment-service" },
  { from: "order-service", to: "auth-service" },
  { from: "order-service", to: "postgres-db" },
  { from: "order-service", to: "message-queue" },
  { from: "payment-service", to: "postgres-db" },
  { from: "payment-service", to: "redis-cache" },
  { from: "inventory-service", to: "postgres-db" },
  { from: "inventory-service", to: "redis-cache" },
  { from: "notification-service", to: "message-queue" },
  { from: "background-worker", to: "message-queue" },
  { from: "background-worker", to: "postgres-db" },
];

export const WORKFLOWS: { name: string; services: string[] }[] = [
  { name: "Customer login", services: ["api-gateway", "auth-service", "redis-cache", "postgres-db"] },
  { name: "Profile management", services: ["api-gateway", "user-service", "auth-service", "postgres-db"] },
  { name: "Checkout & payment", services: ["api-gateway", "order-service", "inventory-service", "payment-service", "postgres-db", "message-queue"] },
  { name: "Order notifications", services: ["message-queue", "notification-service", "background-worker"] },
];

export const DEFAULT_SERVICE_CONFIG: ServiceConfig = { tier: 2, sloLatencyMs: 500, sloErrorRate: 0.02, sloAvailability: 99.5 };

export const TIER_LABEL: Record<number, string> = {
  0: "Tier 0 · shared infrastructure",
  1: "Tier 1 · revenue-critical",
  2: "Tier 2 · supporting",
  3: "Tier 3 · background",
};

export const TIER_WEIGHT: Record<number, number> = { 0: 1, 1: 0.85, 2: 0.55, 3: 0.3 };

export function serviceLabel(config: AnalysisConfig, id: string): string {
  return config.services[id]?.label ?? DEMO_SERVICES[id]?.label ?? id;
}

export function serviceConfig(config: AnalysisConfig, id: string): ServiceConfig {
  return config.services[id] ?? DEFAULT_SERVICE_CONFIG;
}

/** Dependency adjacency helpers over an explicit edge list (from depends on to). */
export function buildAdjacency(edges: { from: string; to: string }[]) {
  const dependsOn = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!dependsOn.has(e.from)) dependsOn.set(e.from, new Set());
    if (!dependents.has(e.to)) dependents.set(e.to, new Set());
    dependsOn.get(e.from)!.add(e.to);
    dependents.get(e.to)!.add(e.from);
  }
  return { dependsOn, dependents };
}

export function transitive(start: string, adj: Map<string, Set<string>>): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const n of adj.get(cur) ?? []) {
      if (!seen.has(n) && n !== start) {
        seen.add(n);
        stack.push(n);
      }
    }
  }
  return seen;
}

/** Undirected hop distance between two services; Infinity when disconnected. */
export function hopDistance(a: string, b: string, edges: { from: string; to: string }[]): number {
  if (a === b) return 0;
  const nb = new Map<string, string[]>();
  for (const e of edges) {
    if (!nb.has(e.from)) nb.set(e.from, []);
    if (!nb.has(e.to)) nb.set(e.to, []);
    nb.get(e.from)!.push(e.to);
    nb.get(e.to)!.push(e.from);
  }
  const dist = new Map<string, number>([[a, 0]]);
  const q = [a];
  while (q.length) {
    const c = q.shift()!;
    for (const n of nb.get(c) ?? []) {
      if (!dist.has(n)) {
        dist.set(n, dist.get(c)! + 1);
        if (n === b) return dist.get(n)!;
        q.push(n);
      }
    }
  }
  return Infinity;
}
