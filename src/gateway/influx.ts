import { InfluxDB, Point, type WriteApi } from "@influxdata/influxdb-client";
import type { ReadingMessage, ScoreResult, Status } from "../types";
import type { AlertRecord, FeedbackRecord } from "./feedback";
import type { SensorHealth } from "./sensors";

// Numeric version of the status, so Grafana can colour panels without string matching.
export const STATUS_CODE: Record<Status, number> = {
  calibrating: -1,
  unknown: -2,
  green: 0,
  amber: 1,
  red: 2,
};

// Sort order for the "machines needing attention" table: red first, then amber,
// then machines we cannot score, then green, then machines still calibrating.
export const ATTENTION_RANK: Record<Status, number> = {
  red: 0,
  amber: 1,
  unknown: 2,
  green: 3,
  calibrating: 4,
};

// Used instead of an empty value so every point has the same fields (keeps Grafana tables in one row).
export const NO_RUL = 999;
export const NO_VALUE = -1;

export class Store {
  private readonly writeApi: WriteApi;

  constructor(url: string, token: string, org: string, bucket: string) {
    const influx = new InfluxDB({ url, token });
    this.writeApi = influx.getWriteApi(org, bucket, "ms", {
      flushInterval: 1000,
      batchSize: 200,
      maxRetries: 3,
    });
  }

  /** Raw sensor values, the result, and the top drifting sensors for one reading. */
  saveReading(msg: ReadingMessage, res: ScoreResult): void {
    const time = new Date(msg.timestamp);

    const readings = new Point("sensor_readings").tag("machine_id", msg.machine_id).timestamp(time);
    for (const [k, v] of Object.entries(msg.sensors)) readings.floatField(k, v);
    this.writeApi.writePoint(readings);

    const health = new Point("machine_health")
      .tag("machine_id", msg.machine_id)
      .intField("cycle", msg.cycle)
      .booleanField("anomaly", res.anomaly)
      .stringField("status", res.status)
      .intField("status_code", STATUS_CODE[res.status])
      .intField("attention_rank", ATTENTION_RANK[res.status])
      .floatField("rul_table", res.rul_cycles ?? NO_RUL) // always present, for tables
      .timestamp(time);
    if (res.rul_cycles !== null) health.floatField("rul_cycles", res.rul_cycles); // only real values, for charts
    this.writeApi.writePoint(health);

    for (const d of res.top_drift) {
      this.writeApi.writePoint(
        new Point("sensor_drift")
          .tag("machine_id", msg.machine_id)
          .tag("sensor", d.sensor)
          .floatField("drift", d.drift)
          .timestamp(time),
      );
    }
  }

  /** A machine stopped sending. It must not keep showing its last (possibly healthy) status. */
  saveSilent(machineId: string, cycle: number, at: Date): void {
    this.writeApi.writePoint(
      new Point("machine_health")
        .tag("machine_id", machineId)
        .intField("cycle", cycle)
        .booleanField("anomaly", false)
        .stringField("status", "unknown")
        .intField("status_code", STATUS_CODE.unknown)
        .intField("attention_rank", ATTENTION_RANK.unknown)
        .floatField("rul_table", NO_RUL)
        .timestamp(at),
    );
  }

  saveAlert(rec: AlertRecord): void {
    this.writeApi.writePoint(
      new Point("alerts")
        .tag("machine_id", rec.machine_id)
        .tag("level", rec.level)
        .intField("cycle", rec.cycle)
        .floatField("rul_at_alarm", rec.rul_cycles ?? NO_VALUE)
        .stringField("sensors", rec.sensors.join(", "))
        .floatField("accuracy_pct", rec.accuracy_pct ?? NO_VALUE)
        .stringField("accuracy_detail", rec.accuracy_detail)
        .stringField("alert_id", rec.alert_id)
        .stringField("source", rec.source)
        .timestamp(new Date(rec.raised_at)),
    );
  }

  saveSensorHealth(h: SensorHealth, at: Date): void {
    this.writeApi.writePoint(
      new Point("sensor_health")
        .tag("machine_id", h.machine_id)
        .tag("sensor", h.sensor)
        .intField("state_code", h.state_code)
        .stringField("problem", h.problem)
        .stringField("detail", h.detail)
        .floatField("accuracy_pct", h.accuracy_pct ?? NO_VALUE)
        .intField("feedback_n", h.feedback_n)
        .timestamp(at),
    );
  }

  saveFeedback(fb: FeedbackRecord, machineId: string): void {
    const p = new Point("feedback")
      .tag("machine_id", machineId)
      .tag("verdict", fb.verdict)
      .stringField("alert_id", fb.alert_id)
      .stringField("source", fb.source)
      .timestamp(new Date(fb.entered_at));
    if (fb.cause) p.stringField("cause", fb.cause);
    if (fb.action) p.stringField("action", fb.action);
    this.writeApi.writePoint(p);
  }

  async close(): Promise<void> {
    try {
      await this.writeApi.close();
    } catch (err) {
      console.error("[gateway] influx close failed:", (err as Error).message);
    }
  }
}
