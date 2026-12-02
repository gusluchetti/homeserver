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

interface Prev {
  cpuTotal: number;
  system: number;
  rx: number;
  tx: number;
}

/** Health from the `Status` text: "Up 3 minutes (healthy)", "Up 1 second (health: starting)". */
export function parseHealth(status: string): string | null {
  const m = /\((healthy|unhealthy|health: starting)\)/.exec(status);
  return m ? (m[1] === "health: starting" ? "starting" : m[1]!) : null;
}

/** Up = running and not reported unhealthy ("starting" counts as up). */
export const isUp = (state: string, health: string | null): boolean => state === "running" && health !== "unhealthy";

export class DockerCollector {
  private prev = new Map<string, Prev>();

  constructor(
    private readonly baseUrl: string,
    private readonly project: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private get<T>(path: string): Promise<T> {
    return getJson<T>("Docker", this.baseUrl.replace(/\/+$/, "") + path, { fetch: this.fetchImpl, timeoutMs: 15_000 });
  }

  async sample(): Promise<ContainerSample[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${this.project}`] }));
    const list = await this.get<any[]>(`/containers/json?all=1&filters=${filters}`);
    const out: ContainerSample[] = [];
    const seen = new Set<string>();
    await Promise.all(
      (list ?? []).map(async (c) => {
        const name = String(c.Names?.[0] ?? c.Id).replace(/^\//, "");
        // While compose replaces a container, the old one briefly runs as "<12 hex>_<name>". It's not a service.
        if (/^[0-9a-f]{12}_/.test(name)) return;
        const state = String(c.State ?? "unknown");
        const health = parseHealth(String(c.Status ?? ""));
        const s: ContainerSample = { name, state, health, up: isUp(state, health), cpu: null, mem: null, rx: null, tx: null };
        out.push(s);
        if (state !== "running") return;
        seen.add(c.Id);
        try {
          const st = await this.get<any>(`/containers/${c.Id}/stats?stream=false&one-shot=true`);
          const cpuTotal = Number(st?.cpu_stats?.cpu_usage?.total_usage ?? NaN);
          const system = Number(st?.cpu_stats?.system_cpu_usage ?? NaN);
          const usage = Number(st?.memory_stats?.usage ?? NaN);
          const inactive = Number(st?.memory_stats?.stats?.inactive_file ?? st?.memory_stats?.stats?.total_inactive_file ?? 0);
          if (Number.isFinite(usage)) s.mem = Math.max(0, usage - inactive);
          let rx = 0;
          let tx = 0;
          for (const n of Object.values<any>(st?.networks ?? {})) {
            rx += Number(n?.rx_bytes ?? 0);
            tx += Number(n?.tx_bytes ?? 0);
          }
          const p = this.prev.get(c.Id);
          if (p && Number.isFinite(cpuTotal) && Number.isFinite(system) && system > p.system && cpuTotal >= p.cpuTotal) {
            s.cpu = Math.min(100, ((cpuTotal - p.cpuTotal) / (system - p.system)) * 100);
          }
          if (p) {
            // Counters reset when a container restarts: count from zero then.
            s.rx = rx >= p.rx ? rx - p.rx : rx;
            s.tx = tx >= p.tx ? tx - p.tx : tx;
          }
          if (Number.isFinite(cpuTotal) && Number.isFinite(system)) this.prev.set(c.Id, { cpuTotal, system, rx, tx });
        } catch {
          // stats are best effort; state/health above still count
        }
      }),
    );
    for (const id of [...this.prev.keys()]) if (!seen.has(id)) this.prev.delete(id);
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
}
