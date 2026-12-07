import { statusFromRul } from "../thresholds";
import { WATCHED_SENSORS } from "./sensors";
import type { DriftItem, ReadingMessage, ScoreResult, Scorer, Status } from "../types";

// ---------------------------------------------------------------------------
// 1) PlaceholderScorer: a crude stand-in so Aryan can build and test everything
//    before Avinash's model is ready. It is NOT a trained model.
//    It compares recent sensor values with the machine's own healthy baseline
//    (its first 30 readings) and turns the amount of drift into a fake RUL.
// ---------------------------------------------------------------------------

const BASELINE_READINGS = 30;
const RECENT_READINGS = 5;
const MAX_RUL = 125; // same cap as the model work
const HEALTHY_INDEX = Number(process.env.PLACEHOLDER_HEALTHY_INDEX ?? 0.6);
const FAILED_INDEX = Number(process.env.PLACEHOLDER_FAILED_INDEX ?? 3.5);
const ANOMALY_INDEX = 1.5;


interface MachineState {
  lastCycle: number;
  baseline: Array<Record<string, number>>;
  baselineMean: Record<string, number>;
  baselineStd: Record<string, number>;
  recent: Array<Record<string, number>>;
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function std(xs: number[], m: number): number {
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

export class PlaceholderScorer implements Scorer {
  private states = new Map<string, MachineState>();

  reset(machineId?: string): void {
    if (machineId === undefined) this.states.clear();
    else this.states.delete(machineId);
  }

  async score(msg: ReadingMessage): Promise<ScoreResult> {
    let st = this.states.get(msg.machine_id);
    if (!st) {
      st = { lastCycle: 0, baseline: [], baselineMean: {}, baselineStd: {}, recent: [] };
      this.states.set(msg.machine_id, st);
    }
    st.lastCycle = msg.cycle;

    const sensors = WATCHED_SENSORS.filter((s) => typeof msg.sensors[s] === "number");
    const row: Record<string, number> = {};
    for (const s of sensors) row[s] = msg.sensors[s];

    if (st.baseline.length < BASELINE_READINGS) {
      st.baseline.push(row);
      if (st.baseline.length === BASELINE_READINGS) {
        for (const s of sensors) {
          const values = st.baseline.map((r) => r[s]);
          const m = mean(values);
          st.baselineMean[s] = m;
          // Guard against a sensor that never changes: avoid dividing by zero.
          st.baselineStd[s] = Math.max(std(values, m), Math.abs(m) * 1e-3, 1e-9);
        }
      }
    }
    st.recent.push(row);
    if (st.recent.length > RECENT_READINGS) st.recent.shift();

    if (st.baseline.length < BASELINE_READINGS) {
      return {
        machine_id: msg.machine_id,
        cycle: msg.cycle,
        rul_cycles: null,
        anomaly: false,
        status: "calibrating",
        top_drift: [],
      };
    }

    const drifts: DriftItem[] = sensors.filter((s) => s in st!.baselineMean).map((s) => {
      const recentMean = mean(st!.recent.map((r) => r[s]));
      const z = (recentMean - st!.baselineMean[s]) / st!.baselineStd[s];
      return { sensor: s, drift: Math.round(z * 100) / 100 };
    });
    const healthIndex = mean(drifts.map((d) => Math.abs(d.drift)));
    const wear = Math.min(Math.max((healthIndex - HEALTHY_INDEX) / (FAILED_INDEX - HEALTHY_INDEX), 0), 1);
    const rul = Math.round(MAX_RUL * (1 - wear));
    const topDrift = [...drifts].sort((a, b) => Math.abs(b.drift) - Math.abs(a.drift)).slice(0, 3);

    return {
      machine_id: msg.machine_id,
      cycle: msg.cycle,
      rul_cycles: rul,
      anomaly: healthIndex > ANOMALY_INDEX,
      status: statusFromRul(rul),
      top_drift: topDrift,
    };
  }
}

// ---------------------------------------------------------------------------
// 2) HttpScorer: calls Avinash's model service.
//    POST <SCORER_URL> with the reading message as JSON.
//    The service must answer with the agreed result JSON (see src/types.ts).
//    If the service fails we report "unknown". We never pretend the machine is healthy.
// ---------------------------------------------------------------------------

const KNOWN_STATUSES = ["green", "amber", "red", "calibrating"] as const;

export class HttpScorer implements Scorer {
  constructor(private readonly url: string, private readonly timeoutMs = 3000) {}

  /** The model keeps each machine's history in memory and rejects a cycle that is not higher than the last. */
  async reset(machineId?: string): Promise<void> {
    try {
      const res = await fetch(this.url.replace(/\/score\/?$/, "/reset"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ machine_id: machineId ?? null }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      console.error(`[gateway] could not reset ${machineId ?? "all machines"} in the model service:`, (err as Error).message);
    }
  }

  async score(msg: ReadingMessage): Promise<ScoreResult> {
    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(msg),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`scorer answered HTTP ${res.status}`);
      const body = (await res.json()) as Partial<ScoreResult> & { reason?: string };
      const rul = typeof body.rul_cycles === "number" ? body.rul_cycles : null;
      // The model says "check sensor" (with a space) when it cannot score a reading. We show that as
      // "unknown" (NO SCORE on the dashboard). Anything we do not recognise is also "unknown", never healthy.
      const raw = String(body.status ?? "");
      const status: Status = (KNOWN_STATUSES as readonly string[]).includes(raw) ? (raw as Status) : "unknown";
      if (raw === "check sensor") console.warn(`[gateway] ${msg.machine_id} cycle ${msg.cycle} not scored: ${body.reason ?? "no reason given"}`);
      return {
        machine_id: msg.machine_id,
        cycle: msg.cycle,
        rul_cycles: rul,
        anomaly: body.anomaly === true, // the model sends null while calibrating
        status,
        top_drift: Array.isArray(body.top_drift) ? body.top_drift : [],
      };
    } catch (err) {
      console.error(`[gateway] scorer failed for ${msg.machine_id}:`, (err as Error).message);
      return {
        machine_id: msg.machine_id,
        cycle: msg.cycle,
        rul_cycles: null,
        anomaly: false,
        status: "unknown",
        top_drift: [],
      };
    }
  }
}

export function createScorer(): Scorer {
  const url = process.env.SCORER_URL;
  if (url && url.trim().length > 0) {
    console.log(`[gateway] using model service at ${url}`);
    return new HttpScorer(url.trim());
  }
  console.warn("[gateway] SCORER_URL not set: using the PLACEHOLDER scorer, not a trained model.");
  return new PlaceholderScorer();
}
