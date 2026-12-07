// The message formats agreed with Avinash. Do not change these without telling him.

/** Published by the simulator on foresight/<machine_id>/readings */
export interface ReadingMessage {
  machine_id: string;
  cycle: number;
  timestamp: string; // ISO 8601
  sensors: Record<string, number>; // e.g. { s2: 641.82, s3: 1589.7, ... }
}

export type Status = "green" | "amber" | "red" | "calibrating" | "unknown";

export interface DriftItem {
  sensor: string;
  drift: number;
}

/** What a scorer returns for one reading. */
export interface ScoreResult {
  machine_id: string;
  cycle: number;
  rul_cycles: number | null; // null while calibrating
  anomaly: boolean;
  status: Status;
  top_drift: DriftItem[];
}

/** Any scorer (placeholder or Avinash's model) has this shape. */
export interface Scorer {
  score(msg: ReadingMessage): Promise<ScoreResult>;
  /** Clear a machine's history (one machine, or all when no id is given). */
  reset?(machineId?: string): void | Promise<void>;
}

export const READINGS_TOPIC = "foresight/+/readings";
export const ALERTS_TOPIC = "foresight/alerts";

export function readingsTopic(machineId: string): string {
  return `foresight/${machineId}/readings`;
}

/** Guards what arrives over MQTT. Anything that fails is dropped, not scored. */
export function isReadingMessage(x: unknown): x is ReadingMessage {
  if (typeof x !== "object" || x === null) return false;
  const m = x as Record<string, unknown>;
  if (typeof m.machine_id !== "string" || m.machine_id.length === 0) return false;
  if (typeof m.cycle !== "number" || !Number.isFinite(m.cycle)) return false;
  if (typeof m.timestamp !== "string") return false;
  if (typeof m.sensors !== "object" || m.sensors === null) return false;
  return Object.values(m.sensors as Record<string, unknown>).every(
    (v) => typeof v === "number" && Number.isFinite(v),
  );
}
