import mqtt from "mqtt";
import { ALERTS_TOPIC, READINGS_TOPIC, isReadingMessage, type ReadingMessage, type Status } from "../types";
import { startApi } from "./api";
import { Licence } from "./licence";
import { seedDemoHistory } from "./demoHistory";
import { FeedbackStore, type AlertRecord } from "./feedback";
import { Store } from "./influx";
import { createScorer } from "./scorer";
import { SensorMonitor } from "./sensors";

const MQTT_URL = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const INFLUX_URL = process.env.INFLUX_URL ?? "http://localhost:8086";
const INFLUX_TOKEN = process.env.INFLUX_TOKEN ?? "foresight-dev-token";
const INFLUX_ORG = process.env.INFLUX_ORG ?? "foresight";
const INFLUX_BUCKET = process.env.INFLUX_BUCKET ?? "foresight";
const STATE_DIR = process.env.STATE_DIR ?? "state";
const API_PORT = Number(process.env.API_PORT ?? 8080);
const SWEEP_MS = Number(process.env.SWEEP_MS ?? 2000);
const DEMO_HISTORY = (process.env.DEMO_HISTORY ?? "true") !== "false";

const SEVERITY: Record<Status, number> = { calibrating: 0, unknown: 0, green: 0, amber: 1, red: 2 };

async function main(): Promise<void> {
  const scorer = createScorer();
  await scorer.reset?.(); // the model service keeps history between gateway restarts; start clean
  const store = new Store(INFLUX_URL, INFLUX_TOKEN, INFLUX_ORG, INFLUX_BUCKET);
  const feedback = new FeedbackStore(STATE_DIR);

  if (DEMO_HISTORY && feedback.isEmpty) {
    const n = seedDemoHistory(feedback);
    console.warn(`[gateway] added ${n} SIMULATED past alarms with technician answers (DEMO_HISTORY=false turns this off)`);
  }
  // Re-send saved alarms to InfluxDB. Same timestamp and tags means it overwrites, so this is safe to repeat.
  for (const a of feedback.alerts.values()) store.saveAlert(a);

  const monitor = new SensorMonitor(store, feedback);
  setInterval(() => monitor.sweep(), SWEEP_MS);
  const licence = new Licence(STATE_DIR);
  startApi(API_PORT, feedback, store, () => undefined, licence);
  const LICENCE_SERVER_URL = process.env.LICENCE_SERVER_URL ?? "";
  console.log(`[gateway] licence: ${licence.enabled ? licence.status().message : "check is off (no public key)"}`);
  if (licence.enabled && LICENCE_SERVER_URL) {
    // Try to renew when the licence is running low, and keep trying every minute until it works.
    const RENEW_CHECK_MS = Number(process.env.LICENCE_CHECK_MS ?? 60_000);
    setInterval(() => {
      if (licence.status().state === "active") return;
      void licence.renew(LICENCE_SERVER_URL, monitor.problems(), { alarms: feedback.alerts.size, answers: feedback.feedback.size });
    }, RENEW_CHECK_MS);
  }

  const client = mqtt.connect(MQTT_URL, { reconnectPeriod: 2000 });
  const lastCycle = new Map<string, number>();
  const worstAlerted = new Map<string, number>(); // highest alert level already raised per machine
  // Readings of one machine are handled one after another, so the order is kept.
  const queues = new Map<string, Promise<void>>();

  client.on("connect", () => {
    console.log(`[gateway] connected to ${MQTT_URL}`);
    client.subscribe(READINGS_TOPIC, { qos: 1 }, (err) => {
      if (err) console.error("[gateway] subscribe failed:", err.message);
      else console.log(`[gateway] listening on ${READINGS_TOPIC}`);
    });
  });
  client.on("error", (err) => console.error("[gateway] mqtt error:", err.message));

  async function handle(msg: ReadingMessage): Promise<void> {
    const prev = lastCycle.get(msg.machine_id);
    if (prev !== undefined && msg.cycle <= prev) {
      // The machine restarted (cycle went back). Start fresh.
      await scorer.reset?.(msg.machine_id); // wait: the model must forget the old history before the next score
      worstAlerted.delete(msg.machine_id);
      console.log(`[gateway] ${msg.machine_id} restarted at cycle ${msg.cycle}`);
    }
    lastCycle.set(msg.machine_id, msg.cycle);

    const res = await scorer.score(msg);
    store.saveReading(msg, res);
    monitor.onReading(msg);

    const level = SEVERITY[res.status];
    const already = worstAlerted.get(msg.machine_id) ?? 0;
    if (level > already) {
      worstAlerted.set(msg.machine_id, level);
      const sensors = res.top_drift.map((d) => d.sensor);
      const summary = feedback.summarise(msg.machine_id, sensors);
      const rec: AlertRecord = {
        alert_id: `${msg.machine_id}-${res.status}-${Date.parse(msg.timestamp)}`,
        machine_id: msg.machine_id,
        level: res.status as "amber" | "red",
        cycle: msg.cycle,
        rul_cycles: res.rul_cycles,
        sensors,
        raised_at: msg.timestamp,
        accuracy_pct: summary.pct,
        accuracy_detail: summary.detail,
        source: "live",
      };
      feedback.addAlert(rec);
      store.saveAlert(rec);
      const text =
        res.status === "red"
          ? `${msg.machine_id}: maintenance needed now (about ${res.rul_cycles} cycles left)`
          : `${msg.machine_id}: schedule maintenance (about ${res.rul_cycles} cycles left)`;
      console.warn(`[ALERT] ${text}`);
      client.publish(
        ALERTS_TOPIC,
        JSON.stringify({
          machine_id: msg.machine_id,
          level: res.status,
          cycle: msg.cycle,
          rul_cycles: res.rul_cycles,
          top_drift: res.top_drift,
          timestamp: msg.timestamp,
          alert_id: rec.alert_id,
          message: text,
        }),
        { qos: 1 },
      );
    } else if (res.status === "green") {
      worstAlerted.set(msg.machine_id, 0);
    }
  }

  client.on("message", (_topic, buf) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString());
    } catch {
      console.warn("[gateway] dropped a message that is not valid JSON");
      return;
    }
    if (!isReadingMessage(parsed)) {
      console.warn("[gateway] dropped a message that does not match the agreed format");
      return;
    }
    const id = parsed.machine_id;
    const next = (queues.get(id) ?? Promise.resolve())
      .then(() => handle(parsed as ReadingMessage))
      .catch((err) => console.error(`[gateway] failed on ${id}:`, (err as Error).message));
    queues.set(id, next);
  });

  const shutdown = async () => {
    console.log("[gateway] shutting down");
    client.end();
    await store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
