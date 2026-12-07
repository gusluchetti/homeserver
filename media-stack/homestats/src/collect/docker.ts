/**
 * Container state, health and resource use, read through a socket proxy that only allows GET /containers/*.
 * CPU is a share of the whole machine (all cores = 100 %), computed from deltas between our own samples.
 */
import { getJson, type FetchLike } from "./http.js";

export interface ContainerSample {
  name: string;
  state: string;
  health: string | null;
  up: boolean;
  cpu: number | null;
  mem: number | null;
  rx: number | null;
  tx: number | null;
}

/** Cumulative counters of the previous sample, by container id. */
interface Counters {
  cpuTotal: number;
  system: number;
  rx: number;
  tx: number;
}

// Docker Engine API responses: only the fields read here.
type RawContainer = { Id?: string; Names?: string[]; State?: string; Status?: string };
type RawMemory = { usage?: number; stats?: { inactive_file?: number; total_inactive_file?: number } };
type RawStats = {
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
  memory_stats?: RawMemory;
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number } | null>;
};

/** Health from the `Status` text: "Up 3 minutes (healthy)", "Up 1 second (health: starting)". */
export function parseHealth(status: string): string | null {
  const health = /\((healthy|unhealthy|health: starting)\)/.exec(status)?.[1];
  if (health === undefined) return null;
  return health === "health: starting" ? "starting" : health;
}

/** Up = running and not reported unhealthy ("starting" counts as up). */
export const isUp = (state: string, health: string | null): boolean => state === "running" && health !== "unhealthy";

function memoryUsed(m: RawMemory | undefined): number | null {
  const usage = m?.usage ?? NaN;
  const inactive = m?.stats?.inactive_file ?? m?.stats?.total_inactive_file ?? 0;
  return Number.isFinite(usage) ? Math.max(0, usage - inactive) : null;
}

function counters(st: RawStats | null): Counters {
  let rx = 0;
  let tx = 0;
  for (const n of Object.values(st?.networks ?? {})) {
    rx += n?.rx_bytes ?? 0;
    tx += n?.tx_bytes ?? 0;
  }
  const cpu = st?.cpu_stats;
  return { cpuTotal: cpu?.cpu_usage?.total_usage ?? NaN, system: cpu?.system_cpu_usage ?? NaN, rx, tx };
}

export class DockerCollector {
  private readonly prev = new Map<string, Counters>();

  constructor(
    private readonly baseUrl: string,
    private readonly project: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private get<T>(path: string): Promise<T | null> {
    return getJson<T>("Docker", this.baseUrl.replace(/\/+$/, "") + path, { fetch: this.fetchImpl, timeoutMs: 15_000 });
  }

  async sample(): Promise<ContainerSample[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${this.project}`] }));
    const list = (await this.get<RawContainer[]>(`/containers/json?all=1&filters=${filters}`)) ?? [];
    const running = new Set<string>();
    const out = await Promise.all(
      list.map(async (c): Promise<ContainerSample | null> => {
        const id = String(c.Id);
        const name = (c.Names?.[0] ?? id).replace(/^\//, "");
        // While compose replaces a container, the old one briefly runs as "<12 hex>_<name>". It's not a service.
        if (/^[0-9a-f]{12}_/.test(name)) return null;
        const state = c.State ?? "unknown";
        const health = parseHealth(c.Status ?? "");
        const s = { name, state, health, up: isUp(state, health), cpu: null, mem: null, rx: null, tx: null };
        if (state !== "running") return s;
        running.add(id);
        try {
          return { ...s, ...(await this.usage(id)) };
        } catch {
          return s; // stats are best effort; state/health above still count
        }
      }),
    );
    for (const id of this.prev.keys()) if (!running.has(id)) this.prev.delete(id);
    return out.filter((s) => s !== null).sort((a, b) => a.name.localeCompare(b.name));
  }

  private async usage(id: string): Promise<Pick<ContainerSample, "cpu" | "mem" | "rx" | "tx">> {
    const st = await this.get<RawStats>(`/containers/${id}/stats?stream=false&one-shot=true`);
    const cur = counters(st);
    const valid = Number.isFinite(cur.cpuTotal) && Number.isFinite(cur.system);
    const p = this.prev.get(id);
    if (valid) this.prev.set(id, cur);
    const mem = memoryUsed(st?.memory_stats);
    if (!p) return { cpu: null, mem, rx: null, tx: null };
    const cpuOk = valid && cur.system > p.system && cur.cpuTotal >= p.cpuTotal;
    return {
      cpu: cpuOk ? Math.min(100, ((cur.cpuTotal - p.cpuTotal) / (cur.system - p.system)) * 100) : null,
      mem,
      // Counters reset when a container restarts: count from zero then.
      rx: cur.rx >= p.rx ? cur.rx - p.rx : cur.rx,
      tx: cur.tx >= p.tx ? cur.tx - p.tx : cur.tx,
    };
  }
}
