import mqtt from "mqtt";
import { readingsTopic, type ReadingMessage } from "../types";
import { existsSync } from "node:fs";
import { loadDemoCsv, loadEngines } from "./source";

const MQTT_URL = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const DATA_FILE = process.env.DATA_FILE ?? "data/train_FD001.txt";
const MACHINES = Number(process.env.MACHINES ?? 3);
// Avinash's 15 held-aside engines. Engines 24, 3 and 83 live 147, 179 and 293 cycles, so M1, M2 and M3 fail at different times.
const DEMO_FILE = process.env.DEMO_FILE ?? "data/demo_engines.csv";
const DEMO_UNITS = (process.env.DEMO_UNITS ?? "24,3,83").split(",").map((s) => Number(s.trim())).filter(Number.isFinite);
// The model needs 29 readings before it can score. Send them quickly, then slow down to INTERVAL_MS.
const CALIBRATION_CYCLES = 29;
const CALIBRATION_MS = Number(process.env.CALIBRATION_MS ?? 50);
const INTERVAL_MS = Number(process.env.INTERVAL_MS ?? 1000);
// 0 = start healthy; 0.5 = start halfway through life (shorter demo).
const START_AT_FRACTION = Math.min(Math.max(Number(process.env.START_AT_FRACTION ?? 0), 0), 0.95);

// Optional sensor faults, to demo the sensor alarms.
// FAULTS="M2:s4:frozen:40,M3:s7:missing:60" means: from cycle 40, M2's s4 stops changing;
// from cycle 60, M3's s7 is left out of the message.
interface Fault {
  machine: string;
  sensor: string;
  kind: "frozen" | "missing";
  fromCycle: number;
}

function parseFaults(text: string): Fault[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const [machine, sensor, kind, from] = part.split(":");
      if (!machine || !sensor || (kind !== "frozen" && kind !== "missing") || !Number.isFinite(Number(from))) {
        console.warn(`[simulator] ignored invalid fault "${part}"`);
        return [];
      }
      return [{ machine, sensor, kind, fromCycle: Number(from) } as Fault];
    });
}

async function main(): Promise<void> {
  const faults = parseFaults(process.env.FAULTS ?? "");
  const frozenValues = new Map<string, number>();
  let engines: Array<{ engineId: number; rows: Array<Record<string, number>> }>;
  let synthetic = false;
  if (existsSync(DEMO_FILE)) {
    engines = loadDemoCsv(DEMO_FILE, DEMO_UNITS.slice(0, MACHINES));
    console.log(`[simulator] replaying demo engines ${engines.map((e) => `${e.engineId} (${e.rows.length} cycles)`).join(", ")} from ${DEMO_FILE}`);
  } else {
    ({ engines, synthetic } = loadEngines(DATA_FILE, MACHINES));
  }
  if (START_AT_FRACTION > 0) {
    console.warn("[simulator] START_AT_FRACTION > 0: the model measures drift against the first 30 readings it sees, so start at 0 when using the real model.");
  }
  if (synthetic) {
    console.warn(`[simulator] ${DATA_FILE} not found: using SYNTHETIC engines (plumbing test only).`);
  } else if (!existsSync(DEMO_FILE)) {
    console.log(`[simulator] replaying NASA FD001 engines ${engines.map((e) => e.engineId).join(", ")}`);
  }

  const client = mqtt.connect(MQTT_URL, { reconnectPeriod: 2000 });
  client.on("connect", () => console.log(`[simulator] connected to ${MQTT_URL}`));
  client.on("error", (err) => console.error("[simulator] mqtt error:", err.message));

  // Each machine keeps its own position. Readings are sent in order, one cycle at a time.
  const positions = engines.map((e) => Math.floor(e.rows.length * START_AT_FRACTION));

  const nextAt = engines.map(() => 0);
  setInterval(() => {
    if (!client.connected) return;
    const now = Date.now();
    engines.forEach((engine, i) => {
      if (now < nextAt[i]) return;
      const machineId = `M${i + 1}`;
      const cycle = positions[i] + 1; // cycles start at 1
      const sensors = { ...engine.rows[positions[i]] };
      for (const f of faults) {
        if (f.machine !== machineId) continue;
        const k = `${f.machine}:${f.sensor}`;
        if (cycle < f.fromCycle) {
          frozenValues.delete(k); // the engine restarted: the fault starts again later
          continue;
        }
        if (f.kind === "missing") delete sensors[f.sensor];
        else {
          if (!frozenValues.has(k)) frozenValues.set(k, sensors[f.sensor]);
          sensors[f.sensor] = frozenValues.get(k)!;
        }
      }
      const msg: ReadingMessage = {
        machine_id: machineId,
        cycle,
        timestamp: new Date().toISOString(),
        sensors,
      };
      client.publish(readingsTopic(machineId), JSON.stringify(msg), { qos: 1 });
      positions[i] += 1;
      nextAt[i] = now + (positions[i] < CALIBRATION_CYCLES ? Math.min(CALIBRATION_MS, INTERVAL_MS) : INTERVAL_MS);
      if (positions[i] >= engine.rows.length) {
        console.log(`[simulator] ${machineId} reached failure at cycle ${cycle}; restarting it`);
        positions[i] = 0; // the gateway sees the cycle go back to 1 and resets that machine
      }
    });
  }, Math.min(25, INTERVAL_MS));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
