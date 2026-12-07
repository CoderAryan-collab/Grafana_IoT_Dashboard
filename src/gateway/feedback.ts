import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A sensor's accuracy = how often alarms that blamed it were confirmed by a technician.
// "Blamed" means the sensor was among the top drifting sensors when the alarm was raised.

export const MIN_FEEDBACK = Number(process.env.MIN_FEEDBACK ?? 3);
export const ACCURACY_ALARM_BELOW = Number(process.env.ACCURACY_ALARM_BELOW ?? 70);

export type Verdict = "correct" | "false_alarm";

export interface AlertRecord {
  alert_id: string;
  machine_id: string;
  level: "amber" | "red";
  cycle: number;
  rul_cycles: number | null;
  sensors: string[]; // sensors blamed at the time
  raised_at: string; // ISO 8601
  accuracy_pct: number | null; // snapshot of the sensors' accuracy when the alarm was raised
  accuracy_detail: string;
  source: "live" | "simulated";
}

export interface FeedbackRecord {
  alert_id: string;
  verdict: Verdict;
  cause?: string;
  action?: string;
  entered_at: string;
  source: "live" | "simulated";
}

export interface AccuracyInfo {
  pct: number | null; // null until MIN_FEEDBACK answers exist
  n: number;
}

export type AddFeedbackResult = { ok: true; machine_id: string; sensors: string[] } | { ok: false; status: number; error: string };

function key(machine: string, sensor: string): string {
  return `${machine}|${sensor}`;
}

export class FeedbackStore {
  readonly alerts = new Map<string, AlertRecord>();
  readonly feedback = new Map<string, FeedbackRecord>();
  private readonly tally = new Map<string, { correct: number; total: number }>();
  private readonly alertsFile: string;
  private readonly feedbackFile: string;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.alertsFile = join(dir, "alerts.jsonl");
    this.feedbackFile = join(dir, "feedback.jsonl");
    for (const a of this.readLines<AlertRecord>(this.alertsFile)) this.alerts.set(a.alert_id, a);
    for (const f of this.readLines<FeedbackRecord>(this.feedbackFile)) {
      const a = this.alerts.get(f.alert_id);
      if (a && !this.feedback.has(f.alert_id)) {
        this.feedback.set(f.alert_id, f);
        this.apply(a, f);
      }
    }
  }

  get isEmpty(): boolean {
    return this.alerts.size === 0;
  }

  private readLines<T>(file: string): T[] {
    if (!existsSync(file)) return [];
    const out: T[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as T);
      } catch {
        console.warn(`[feedback] skipped an unreadable line in ${file}`);
      }
    }
    return out;
  }

  private apply(alert: AlertRecord, fb: FeedbackRecord): void {
    for (const sensor of alert.sensors) {
      const k = key(alert.machine_id, sensor);
      const t = this.tally.get(k) ?? { correct: 0, total: 0 };
      t.total += 1;
      if (fb.verdict === "correct") t.correct += 1;
      this.tally.set(k, t);
    }
  }

  addAlert(rec: AlertRecord): void {
    this.alerts.set(rec.alert_id, rec);
    appendFileSync(this.alertsFile, JSON.stringify(rec) + "\n");
  }

  addFeedback(fb: FeedbackRecord): AddFeedbackResult {
    const alert = this.alerts.get(fb.alert_id);
    if (!alert) return { ok: false, status: 404, error: "unknown alert_id" };
    if (this.feedback.has(fb.alert_id)) return { ok: false, status: 409, error: "feedback already recorded for this alert" };
    this.feedback.set(fb.alert_id, fb);
    this.apply(alert, fb);
    appendFileSync(this.feedbackFile, JSON.stringify(fb) + "\n");
    return { ok: true, machine_id: alert.machine_id, sensors: alert.sensors };
  }

  accuracy(machine: string, sensor: string): AccuracyInfo {
    const t = this.tally.get(key(machine, sensor));
    if (!t || t.total < MIN_FEEDBACK) return { pct: null, n: t?.total ?? 0 };
    return { pct: Math.round((t.correct / t.total) * 100), n: t.total };
  }

  /** Reduced accuracy = enough feedback, and too many of the alarms blaming this sensor were wrong. */
  reducedAccuracy(machine: string, sensor: string): AccuracyInfo | null {
    const a = this.accuracy(machine, sensor);
    return a.pct !== null && a.pct < ACCURACY_ALARM_BELOW ? a : null;
  }

  /** Average accuracy of the blamed sensors, plus a readable breakdown. */
  summarise(machine: string, sensors: string[]): { pct: number | null; detail: string } {
    const infos = sensors.map((s) => ({ s, ...this.accuracy(machine, s) }));
    const known = infos.filter((i) => i.pct !== null) as Array<{ s: string; pct: number; n: number }>;
    const pct = known.length === 0 ? null : Math.round(known.reduce((a, b) => a + b.pct, 0) / known.length);
    const detail = infos
      .map((i) => (i.pct === null ? `${i.s}: not enough feedback (${i.n})` : `${i.s}: ${i.pct}% (${i.n} answers)`))
      .join(" | ");
    return { pct, detail };
  }

  listAlerts(limit = 50): Array<AlertRecord & { feedback: FeedbackRecord | null }> {
    return [...this.alerts.values()]
      .sort((a, b) => Date.parse(b.raised_at) - Date.parse(a.raised_at))
      .slice(0, limit)
      .map((a) => ({ ...a, feedback: this.feedback.get(a.alert_id) ?? null }));
  }

  tallyRows(): Array<{ machine_id: string; sensor: string; correct: number; total: number; accuracy_pct: number | null }> {
    return [...this.tally.entries()].map(([k, t]) => {
      const [machine_id, sensor] = k.split("|");
      return {
        machine_id,
        sensor,
        correct: t.correct,
        total: t.total,
        accuracy_pct: t.total >= MIN_FEEDBACK ? Math.round((t.correct / t.total) * 100) : null,
      };
    });
  }
}
