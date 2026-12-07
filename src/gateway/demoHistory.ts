import type { AlertRecord, FeedbackStore } from "./feedback";

// SIMULATED past alarms and technician answers, so the dashboard has something to show on the first run.
// Every record is labelled source = "simulated". Turn this off with DEMO_HISTORY=false.

const SENSOR_POOL = ["s2", "s3", "s4", "s7", "s11", "s12"];

// Chance that an alarm blaming this sensor was confirmed, per machine (made up for the demo).
const RELIABILITY: Record<string, Record<string, number>> = {
  M1: { s2: 0.8, s3: 0.7, s4: 0.9, s7: 0.3, s11: 0.85, s12: 0.6 },
  M2: { s2: 0.85, s3: 0.8, s4: 0.5, s7: 0.85, s11: 0.9, s12: 0.4 },
  M3: { s2: 0.8, s3: 0.8, s4: 0.8, s7: 0.8, s11: 0.8, s12: 0.35 },
};

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedDemoHistory(store: FeedbackStore, now = Date.now()): number {
  const rand = rng(42);
  const events: Array<{ machine: string; at: number }> = [];
  for (const machine of Object.keys(RELIABILITY)) {
    for (let k = 0; k < 8; k++) events.push({ machine, at: now - (k + 1) * 35 * 60_000 - Math.round(rand() * 5 * 60_000) });
  }
  events.sort((a, b) => a.at - b.at); // oldest first, so each alarm sees only the feedback before it

  let count = 0;
  for (const ev of events) {
    const pool = [...SENSOR_POOL];
    const sensors: string[] = [];
    while (sensors.length < 3) sensors.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
    const level = count % 2 === 0 ? "amber" : "red";
    const summary = store.summarise(ev.machine, sensors);
    const raisedAt = new Date(ev.at).toISOString();
    const rec: AlertRecord = {
      alert_id: `${ev.machine}-${level}-${ev.at}`,
      machine_id: ev.machine,
      level,
      cycle: 120 + Math.floor(rand() * 60),
      rul_cycles: level === "amber" ? 30 + Math.floor(rand() * 15) : 5 + Math.floor(rand() * 12),
      sensors,
      raised_at: raisedAt,
      accuracy_pct: summary.pct,
      accuracy_detail: summary.detail,
      source: "simulated",
    };
    store.addAlert(rec);
    const chance = sensors.reduce((a, s) => a + RELIABILITY[ev.machine][s], 0) / sensors.length;
    store.addFeedback({
      alert_id: rec.alert_id,
      verdict: rand() < chance ? "correct" : "false_alarm",
      entered_at: new Date(ev.at + 10 * 60_000).toISOString(),
      source: "simulated",
    });
    count++;
  }
  return count;
}
