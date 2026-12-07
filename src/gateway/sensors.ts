import type { FeedbackStore } from "./feedback";
import type { Store } from "./influx";
import type { ReadingMessage } from "../types";
import { SENSOR_RANGES } from "./ranges";

// Sensors the gateway watches: the 14 sensors Avinash's model needs (ml_service/config.json, kept_sensors).
// The model refuses a reading if any of them is missing. For a real factory, set WATCHED_SENSORS.
export const WATCHED_SENSORS = (process.env.WATCHED_SENSORS ?? "s2,s3,s4,s7,s8,s9,s11,s12,s13,s14,s15,s17,s20,s21")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Identical readings in a row before a sensor counts as frozen. In the NASA demo engines s17 repeats
// the same value up to 11 times while healthy, so this must stay above 11.
const FROZEN_AFTER = Number(process.env.FROZEN_AFTER ?? 15);
// Readings in a row outside the plausible range before we warn. One stray value is ignored.
const OUT_OF_RANGE_AFTER = Number(process.env.OUT_OF_RANGE_AFTER ?? 3);
const HEARTBEAT_MS = Number(process.env.SENSOR_HEARTBEAT_MS ?? 5000);

export const PROBLEM = {
  ok: "OK",
  noInput: "No input",
  frozen: "Frozen",
  reduced: "Reduced accuracy",
  outOfRange: "Out of range",
} as const;

export interface SensorHealth {
  machine_id: string;
  sensor: string;
  state_code: 0 | 1 | 2; // 0 ok, 1 warning (reduced accuracy or out of range), 2 no input (missing, frozen or machine silent)
  problem: string;
  detail: string;
  accuracy_pct: number | null;
  feedback_n: number;
}

interface Track {
  outside: number; // readings in a row outside the plausible range
  last: number | undefined;
  same: number;
  writtenKey: string;
  writtenAt: number;
}

interface MachineTrack {
  lastSeen: number;
  lastCycle: number;
  silent: boolean;
  sensors: Map<string, Track>;
}

export class SensorMonitor {
  private readonly machines = new Map<string, MachineTrack>();
  private readonly latest = new Map<string, SensorHealth>();

  /** Sensors that are not OK right now. Used for the licence check-in. */
  problems(): SensorHealth[] {
    return [...this.latest.values()].filter((h) => h.state_code !== 0);
  }

  constructor(
    private readonly store: Store,
    private readonly feedback: FeedbackStore,
    private readonly silentAfterMs = Number(process.env.SILENT_AFTER_MS ?? 10_000),
  ) {}

  private machine(id: string, now: number): MachineTrack {
    let m = this.machines.get(id);
    if (!m) {
      m = { lastSeen: now, lastCycle: 0, silent: false, sensors: new Map() };
      this.machines.set(id, m);
    }
    return m;
  }

  private track(m: MachineTrack, sensor: string): Track {
    let t = m.sensors.get(sensor);
    if (!t) {
      t = { outside: 0, last: undefined, same: 0, writtenKey: "", writtenAt: 0 };
      m.sensors.set(sensor, t);
    }
    return t;
  }

  onReading(msg: ReadingMessage, now = Date.now()): void {
    const m = this.machine(msg.machine_id, now);
    m.lastSeen = now;
    m.lastCycle = msg.cycle;
    m.silent = false;
    for (const sensor of WATCHED_SENSORS) {
      const t = this.track(m, sensor);
      const v = msg.sensors[sensor];
      let problem: string = PROBLEM.ok;
      let detail = "";
      if (typeof v !== "number") {
        t.last = undefined;
        t.same = 0;
        t.outside = 0;
        problem = PROBLEM.noInput;
        detail = "Missing from the machine's message";
      } else {
        t.same = t.last === v ? t.same + 1 : 1;
        t.last = v;
        if (t.same >= FROZEN_AFTER) {
          problem = PROBLEM.frozen;
          detail = `Same value for ${t.same} readings`;
        }
        // Out-of-range is only a warning. The reading is still scored: real wear pushes values to the edges
        // exactly when a machine is about to fail, and hiding that machine would be worse.
        const range = SENSOR_RANGES[sensor];
        t.outside = range && (v < range.min || v > range.max) ? t.outside + 1 : 0;
        if (problem === PROBLEM.ok && t.outside >= OUT_OF_RANGE_AFTER) {
          problem = PROBLEM.outOfRange;
          detail = `${v} is outside ${range.min} to ${range.max} for ${t.outside} readings`;
        }
      }
      this.emit(msg.machine_id, sensor, t, problem, detail, now);
    }
  }

  /** Call every few seconds. Finds machines that stopped sending. */
  sweep(now = Date.now()): void {
    for (const [id, m] of this.machines) {
      const quiet = now - m.lastSeen;
      if (quiet < this.silentAfterMs) continue;
      if (!m.silent) {
        m.silent = true;
        console.warn(`[gateway] ${id} has been silent for ${Math.round(quiet / 1000)}s`);
        this.store.saveSilent(id, m.lastCycle, new Date(now));
      }
      for (const sensor of WATCHED_SENSORS) {
        this.emit(id, sensor, this.track(m, sensor), PROBLEM.noInput, `No readings from this machine for ${Math.round(quiet / 1000)}s`, now);
      }
    }
  }

  private emit(machine: string, sensor: string, t: Track, problem: string, detail: string, now: number): void {
    const acc = this.feedback.accuracy(machine, sensor);
    let state: 0 | 1 | 2 = problem === PROBLEM.ok ? 0 : problem === PROBLEM.outOfRange ? 1 : 2;
    if (state === 0 && this.feedback.reducedAccuracy(machine, sensor)) {
      state = 1;
      problem = PROBLEM.reduced;
      detail = `Alarms that blamed it were right ${acc.pct}% of the time (${acc.n} answers)`;
    }
    const k = `${state}|${problem}|${acc.pct}`;
    if (k === t.writtenKey && now - t.writtenAt < HEARTBEAT_MS) return; // unchanged and recently written
    t.writtenKey = k;
    t.writtenAt = now;
    const h: SensorHealth = {
      machine_id: machine,
      sensor,
      state_code: state,
      problem: state === 0 ? PROBLEM.ok : problem,
      detail,
      accuracy_pct: acc.pct,
      feedback_n: acc.n,
    };
    this.latest.set(`${machine}|${sensor}`, h);
    this.store.saveSensorHealth(h, new Date(now));
  }
}
