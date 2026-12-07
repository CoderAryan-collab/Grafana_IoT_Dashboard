import { existsSync, readFileSync } from "node:fs";

export type EngineRows = Array<Record<string, number>>; // one object per cycle, keys s1..s21

export interface EngineData {
  engineId: number;
  rows: EngineRows;
}

const SENSOR_COUNT = 21;

/**
 * Reads NASA C-MAPSS train_FD001.txt.
 * Columns: unit, cycle, op1, op2, op3, s1..s21 (space separated, no header).
 */
export function loadFd001(path: string): EngineData[] {
  const text = readFileSync(path, "utf8");
  const byEngine = new Map<number, EngineRows>();
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 + SENSOR_COUNT) continue;
    const nums = parts.map(Number);
    if (nums.some((n) => Number.isNaN(n))) continue;
    const unit = nums[0];
    const row: Record<string, number> = {};
    for (let i = 1; i <= SENSOR_COUNT; i++) row[`s${i}`] = nums[4 + i];
    if (!byEngine.has(unit)) byEngine.set(unit, []);
    byEngine.get(unit)!.push(row);
  }
  return [...byEngine.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([engineId, rows]) => ({ engineId, rows }));
}

/**
 * Reads ml_service/demo_engines.csv (the 15 engines Avinash kept aside; comma separated, with a header).
 * Returns the engines for the given unit numbers, in that order. The RUL column is NOT sent to the
 * gateway: that is the answer the model must work out itself.
 */
export function loadDemoCsv(path: string, units: number[]): EngineData[] {
  const [header, ...lines] = readFileSync(path, "utf8").trim().split(/\r?\n/);
  const cols = header.split(",").map((c) => c.trim());
  const unitCol = cols.indexOf("unit");
  const cycleCol = cols.indexOf("cycle");
  if (unitCol < 0 || cycleCol < 0) throw new Error(`${path}: needs "unit" and "cycle" columns`);
  const sensorCols = cols.map((c, i) => [c, i] as const).filter(([c]) => /^s\d+$/.test(c));
  const byUnit = new Map<number, Array<{ cycle: number; row: Record<string, number> }>>();
  for (const line of lines) {
    const v = line.split(",").map(Number);
    if (v.length < cols.length || v.some((n) => Number.isNaN(n))) continue;
    const row: Record<string, number> = {};
    for (const [name, i] of sensorCols) row[name] = v[i];
    const list = byUnit.get(v[unitCol]) ?? [];
    list.push({ cycle: v[cycleCol], row });
    byUnit.set(v[unitCol], list);
  }
  return units.map((u) => {
    const list = byUnit.get(u);
    if (!list) throw new Error(`${path}: engine ${u} not found. Available: ${[...byUnit.keys()].join(", ")}`);
    list.sort((a, b) => a.cycle - b.cycle);
    return { engineId: u, rows: list.map((x) => x.row) };
  });
}

// ---- Synthetic fallback -------------------------------------------------
// Only so the pipeline runs before the real file is in place.
// Values loosely resemble FD001 but this is NOT NASA data.

const BASELINE: Record<string, { mean: number; noise: number; drift: number }> = {
  s2: { mean: 642.5, noise: 0.5, drift: 2.0 },
  s3: { mean: 1589.0, noise: 6.0, drift: 20 },
  s4: { mean: 1400.0, noise: 7.0, drift: 25 },
  s7: { mean: 554.0, noise: 0.7, drift: -3 },
  s8: { mean: 2388.1, noise: 0.03, drift: 0.25 },
  s9: { mean: 9050, noise: 12, drift: 100 },
  s11: { mean: 47.5, noise: 0.25, drift: 1.2 },
  s12: { mean: 521.5, noise: 0.6, drift: -2.5 },
  s13: { mean: 2388.1, noise: 0.03, drift: 0.25 },
  s14: { mean: 8140, noise: 12, drift: 100 },
  s15: { mean: 8.44, noise: 0.035, drift: 0.12 },
  s17: { mean: 392, noise: 1.2, drift: 6 },
  s20: { mean: 39.0, noise: 0.15, drift: -0.6 },
  s21: { mean: 23.4, noise: 0.09, drift: -0.3 },
};

function gaussian(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateSynthetic(count: number, life = 200): EngineData[] {
  const engines: EngineData[] = [];
  for (let e = 1; e <= count; e++) {
    const rand = mulberry32(1000 + e);
    const length = Math.round(life * (0.8 + 0.4 * rand()));
    const rows: EngineRows = [];
    for (let c = 1; c <= length; c++) {
      const wear = Math.pow(c / length, 3); // slow at first, fast near failure
      const row: Record<string, number> = {};
      for (let i = 1; i <= SENSOR_COUNT; i++) {
        const key = `s${i}`;
        const b = BASELINE[key];
        row[key] = b ? b.mean + b.drift * wear + b.noise * gaussian(rand) : 100 + i;
      }
      rows.push(row);
    }
    engines.push({ engineId: e, rows });
  }
  return engines;
}

export function loadEngines(path: string, count: number): { engines: EngineData[]; synthetic: boolean } {
  if (existsSync(path)) {
    const all = loadFd001(path);
    if (all.length > 0) {
      // Take engines with different life lengths so the machines degrade at different times.
      const sorted = [...all].sort((a, b) => a.rows.length - b.rows.length);
      const picked: EngineData[] = [];
      for (let i = 0; i < count; i++) {
        const idx = Math.floor(((i + 0.5) * sorted.length) / count);
        picked.push(sorted[Math.min(idx, sorted.length - 1)]);
      }
      return { engines: picked, synthetic: false };
    }
  }
  return { engines: generateSynthetic(count), synthetic: true };
}
