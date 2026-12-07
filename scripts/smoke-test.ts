/**
 * End-to-end test that needs no Docker.
 * Starts an in-memory MQTT broker and a fake InfluxDB, then runs the real simulator
 * and gateway against them. Run: npm run smoke
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttp, type Server as HttpServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { createServer as createTcp, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createBroker } from "aedes";
import mqtt from "mqtt";

const MQTT_PORT = 18830;
const INFLUX_PORT = 18086;
const SCORER_PORT = 18087;
const TSX = "node_modules/.bin/tsx";

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startBroker(): TcpServer {
  const broker = createBroker();
  const server = createTcp(broker.handle);
  server.listen(MQTT_PORT);
  return server;
}

function startFakeInflux(lines: string[]): HttpServer {
  const s = createHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      // The InfluxDB client gzips larger batches, like the real server would accept.
      let raw = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") raw = gunzipSync(raw);
      if (req.url?.startsWith("/api/v2/write")) lines.push(...raw.toString().split("\n").filter(Boolean));
      res.statusCode = 204;
      res.end();
    });
  });
  s.listen(INFLUX_PORT);
  return s;
}

function run(file: string, env: Record<string, string>, logs: string[]): ChildProcess {
  const p = spawn(TSX, [file], { env: { ...process.env, LICENCE_OFF: "true", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const grab = (d: Buffer) => logs.push(...d.toString().split("\n").filter(Boolean));
  p.stdout?.on("data", grab);
  p.stderr?.on("data", grab);
  return p;
}

let nextApiPort = 18100;
const gatewayEnv = (extra: Record<string, string> = {}) => ({
  MQTT_URL: `mqtt://localhost:${MQTT_PORT}`,
  INFLUX_URL: `http://localhost:${INFLUX_PORT}`,
  INFLUX_TOKEN: "t",
  INFLUX_ORG: "o",
  INFLUX_BUCKET: "b",
  SCORER_URL: "",
  DEMO_HISTORY: "false",
  STATE_DIR: mkdtempSync(join(tmpdir(), "foresight-state-")),
  API_PORT: String(nextApiPort++),
  ...extra,
});

async function api(port: string | number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://localhost:${port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function main(): Promise<void> {
  const broker = startBroker();
  const lines: string[] = [];
  const influx = startFakeInflux(lines);
  await sleep(300);

  const probe = mqtt.connect(`mqtt://localhost:${MQTT_PORT}`);
  const alerts: Array<{ machine_id: string; level: string }> = [];
  await new Promise<void>((r) => probe.on("connect", () => r()));
  probe.subscribe("foresight/alerts");
  probe.on("message", (_t, b) => alerts.push(JSON.parse(b.toString())));

  // ---- Phase 1: simulator + gateway with the placeholder scorer ----
  console.log("\nPhase 1: simulator -> broker -> gateway (placeholder scorer) -> fake InfluxDB");
  const gwLogs: string[] = [];
  const simLogs: string[] = [];
  const gw = run("src/gateway/index.ts", gatewayEnv(), gwLogs);
  await sleep(1500);
  const sim = run(
    "src/simulator/index.ts",
    {
      MQTT_URL: `mqtt://localhost:${MQTT_PORT}`,
      DATA_FILE: "data/does-not-exist.txt", // forces the synthetic fallback
      DEMO_FILE: "data/does-not-exist.csv",
      MACHINES: "3",
      INTERVAL_MS: "10",
    },
    simLogs,
  );
  probe.publish("foresight/BAD/readings", "this is not json");
  probe.publish("foresight/BAD/readings", JSON.stringify({ machine_id: "BAD", cycle: 1 }));

  const deadline = Date.now() + 20000;
  const redSeen = () => new Set(alerts.filter((a) => a.level === "red").map((a) => a.machine_id)).size;
  while (Date.now() < deadline && redSeen() < 3) await sleep(200);
  await sleep(1500); // let InfluxDB batches flush
  sim.kill();
  gw.kill();

  const health = lines.filter((l) => l.startsWith("machine_health"));
  const calibrating = health.filter((l) => l.includes('status="calibrating"')).length;
  const green = health.filter((l) => l.includes('status="green"')).length;
  const amberAlerts = alerts.filter((a) => a.level === "amber");
  const redAlerts = alerts.filter((a) => a.level === "red");

  check("simulator used the synthetic fallback and said so", simLogs.some((l) => l.includes("SYNTHETIC")));
  check("gateway received readings and wrote health points", health.length > 100, `${health.length} points`);
  check("first 29 readings per machine are 'calibrating'", calibrating >= 87, `${calibrating} points`);
  check("machines start green", green > 0, `${green} points`);
  check("amber alert raised for all 3 machines", new Set(amberAlerts.map((a) => a.machine_id)).size === 3);
  check("red alert raised for all 3 machines", redSeen() === 3);
  check("amber comes before red for M1", alerts.findIndex((a) => a.machine_id === "M1" && a.level === "amber") <
    alerts.findIndex((a) => a.machine_id === "M1" && a.level === "red"));
  check("raw sensor readings stored", lines.some((l) => l.startsWith("sensor_readings") && l.includes("s4=")));
  check("top drifting sensors stored", lines.some((l) => l.startsWith("sensor_drift")));
  check("alerts stored in InfluxDB", lines.some((l) => l.startsWith("alerts")));
  check("bad messages were dropped", gwLogs.filter((l) => l.includes("dropped")).length >= 2);
  check("rul_cycles falls below 20 at some point", health.some((l) => /rul_cycles=(\d|1\d)(\.0+)?[, ]/.test(l)));

  // ---- Phase 1b: simulator replaying Avinash's demo_engines.csv ----
  console.log("\nPhase 1b: simulator replays demo_engines.csv");
  const seen: Array<{ machine_id: string; cycle: number; sensors: Record<string, number>; at: number }> = [];
  probe.subscribe("foresight/+/readings");
  const onMsg = (topic: string, payload: Buffer) => {
    if (!/^foresight\/M\d\/readings$/.test(topic)) return;
    try { seen.push({ ...JSON.parse(payload.toString()), at: Date.now() }); } catch { /* ignore */ }
  };
  probe.on("message", onMsg);
  const demoLogs: string[] = [];
  const simDemo = run("src/simulator/index.ts", {
    MQTT_URL: `mqtt://localhost:${MQTT_PORT}`, DEMO_FILE: "data/demo_engines.csv", DEMO_UNITS: "24,3,83",
    MACHINES: "3", INTERVAL_MS: "300", CALIBRATION_MS: "20",
  }, demoLogs);
  await sleep(4500);
  simDemo.kill();
  probe.off("message", onMsg);
  // The synthetic simulator from phase 1 can still have a few messages in flight: start at the first cycle 1.
  const allM1 = seen.filter((m) => m.machine_id === "M1");
  const demoM1 = allM1.slice(Math.max(0, allM1.findIndex((m) => m.cycle === 1)));
  const KEPT = ["s2", "s3", "s4", "s7", "s8", "s9", "s11", "s12", "s13", "s14", "s15", "s17", "s20", "s21"];
  check("simulator says which demo engines it replays", demoLogs.some((l) => l.includes("24 (147 cycles)") && l.includes("83 (293 cycles)")), demoLogs[0]);
  check("every reading carries all 14 sensors the model needs", demoM1.length > 0 && demoM1.every((m) => KEPT.every((k) => typeof m.sensors[k] === "number")));
  check("the answer (RUL) is never sent to the gateway", seen.every((m) => !("RUL" in m.sensors) && !("RUL" in m)));
  check("cycles start at 1 and go up by one", demoM1.length > 30 && demoM1.every((m, i) => m.cycle === i + 1), demoM1.slice(0, 8).map((m) => m.cycle).join(","));
  const first29 = demoM1.slice(0, 29), rest = demoM1.slice(29, 34);
  check("first 29 readings are sent quickly, then 1 per interval",
    first29.length === 29 && first29[28].at - first29[0].at < 1500 && rest.length >= 3 && rest[rest.length - 1].at - rest[0].at >= 600,
    `${first29.length ? first29[28].at - first29[0].at : "?"} ms for the first 29`);
  await sleep(300);

  // ---- Phase 2: gateway talks to a model service over HTTP ----
  console.log("\nPhase 2: gateway -> HTTP model service (Avinash's service)");
  const received: unknown[] = [];
  const scorer = createHttp((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url?.endsWith("/reset")) {
        res.setHeader("content-type", "application/json");
        res.end('{"ok":true}');
        return;
      }
      received.push(JSON.parse(body));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ machine_id: "X1", cycle: 7, rul_cycles: 12, anomaly: true, status: "red",
        top_drift: [{ sensor: "s4", drift: 3.1 }] }));
    });
  });
  scorer.listen(SCORER_PORT);
  alerts.length = 0;
  lines.length = 0;
  const gw2Logs: string[] = [];
  const gw2 = run("src/gateway/index.ts", gatewayEnv({ SCORER_URL: `http://localhost:${SCORER_PORT}/score` }), gw2Logs);
  await sleep(1500);
  probe.publish("foresight/X1/readings", JSON.stringify({
    machine_id: "X1", cycle: 7, timestamp: new Date().toISOString(), sensors: { s2: 642.1, s4: 1401.2 } }));
  await sleep(2500);
  check("model service received the reading in the agreed format",
    received.length === 1 && (received[0] as { machine_id: string }).machine_id === "X1");
  check("red result from the service raised a red alert", alerts.some((a) => a.machine_id === "X1" && a.level === "red"));
  check("service result stored in InfluxDB", lines.some((l) => l.startsWith("machine_health") && l.includes("rul_cycles=12")));
  gw2.kill();
  scorer.close();

  // ---- Phase 2b: behave like Avinash's scoring.py (reset, "check sensor", null anomaly) ----
  console.log("\nPhase 2b: the real model's quirks");
  const calls: string[] = [];
  const lastCycleSeen = new Map<string, number>();
  const model = createHttp((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      res.setHeader("content-type", "application/json");
      if (req.url === "/reset") {
        calls.push(`reset:${json.machine_id}`);
        if (json.machine_id === null) lastCycleSeen.clear();
        else lastCycleSeen.delete(json.machine_id);
        res.end('{"ok":true}');
        return;
      }
      calls.push(`score:${json.machine_id}:${json.cycle}`);
      const last = lastCycleSeen.get(json.machine_id);
      if (last !== undefined && json.cycle <= last) {
        // exactly what scoring.py does when the cycle number does not go up
        res.end(JSON.stringify({ machine_id: json.machine_id, cycle: json.cycle, rul_cycles: null, anomaly: null,
          status: "check sensor", top_drift: [], reason: "Readings must arrive in increasing cycle order." }));
        return;
      }
      lastCycleSeen.set(json.machine_id, json.cycle);
      res.end(JSON.stringify({ machine_id: json.machine_id, cycle: json.cycle, rul_cycles: 80, anomaly: null,
        status: "green", top_drift: [] }));
    });
  });
  model.listen(SCORER_PORT);
  lines.length = 0;
  const gw2bLogs: string[] = [];
  const gw2b = run("src/gateway/index.ts", gatewayEnv({ SCORER_URL: `http://localhost:${SCORER_PORT}/score` }), gw2bLogs);
  await sleep(1500);
  const send = (cycle: number) => probe.publish("foresight/Y1/readings", JSON.stringify({
    machine_id: "Y1", cycle, timestamp: new Date().toISOString(), sensors: { s2: 642.1 } }));
  send(1); await sleep(500); send(2); await sleep(500); send(3); await sleep(500);
  send(1); await sleep(1500); // the machine restarted
  check("gateway clears the model's history when it starts", calls[0] === "reset:null", calls[0]);
  check("gateway resets that machine when its cycle goes back, before scoring again",
    calls.indexOf("reset:Y1") > calls.indexOf("score:Y1:3") && calls.indexOf("score:Y1:1", calls.indexOf("reset:Y1")) > calls.indexOf("reset:Y1"), calls.join(" "));
  check("restarted machine is scored normally (not stuck on 'unknown')",
    lines.filter((l) => l.startsWith("machine_health") && l.includes("machine_id=Y1") && l.includes('status="green"')).length >= 4);
  check("anomaly null from the model does not break the gateway",
    lines.some((l) => l.startsWith("machine_health") && l.includes("machine_id=Y1") && l.includes("anomaly=F")));
  gw2b.kill();
  await sleep(300);
  // now without the reset: the model refuses the old cycle numbers and says "check sensor"
  calls.length = 0; lastCycleSeen.set("Y2", 50); lines.length = 0;
  const gw2c = run("src/gateway/index.ts", gatewayEnv({ SCORER_URL: `http://localhost:${SCORER_PORT}/score` }), []);
  await sleep(1500);
  lastCycleSeen.set("Y2", 50); // the startup reset cleared it; set it again to mimic a stale history
  probe.publish("foresight/Y2/readings", JSON.stringify({ machine_id: "Y2", cycle: 5, timestamp: new Date().toISOString(), sensors: { s2: 642.1 } }));
  await sleep(1500);
  check('"check sensor" is shown as unknown, never green',
    lines.some((l) => l.startsWith("machine_health") && l.includes("machine_id=Y2") && l.includes('status="unknown"')) &&
      !lines.some((l) => l.startsWith("machine_health") && l.includes("machine_id=Y2") && l.includes('status="green"')));
  gw2c.kill();
  model.close();
  await sleep(300);

  // ---- Phase 3: model service down must NOT look healthy ----
  console.log("\nPhase 3: model service is down");
  alerts.length = 0;
  lines.length = 0;
  const gw3Logs: string[] = [];
  const gw3 = run("src/gateway/index.ts", gatewayEnv({ SCORER_URL: `http://localhost:${SCORER_PORT}/score` }), gw3Logs);
  await sleep(1500);
  probe.publish("foresight/X2/readings", JSON.stringify({
    machine_id: "X2", cycle: 1, timestamp: new Date().toISOString(), sensors: { s2: 642.1 } }));
  await sleep(2500);
  check("failure is logged", gw3Logs.some((l) => l.includes("scorer failed")));
  check("status is 'unknown', never 'green'",
    lines.some((l) => l.startsWith("machine_health") && l.includes('status="unknown"')) &&
      !lines.some((l) => l.startsWith("machine_health") && l.includes('status="green"')));
  gw3.kill();
  await sleep(500);

  // ---- Phase 4: sensor alarms, technician feedback and accuracy ----
  console.log("\nPhase 4: frozen / missing / silent sensors, feedback, accuracy");
  lines.length = 0;
  const stateDir = mkdtempSync(join(tmpdir(), "foresight-state-"));
  const port4 = String(nextApiPort++);
  const gw4Env = gatewayEnv({
    STATE_DIR: stateDir,
    API_PORT: port4,
    FROZEN_AFTER: "5",
    SILENT_AFTER_MS: "1500",
    SWEEP_MS: "300",
    MIN_FEEDBACK: "3",
  });
  const gw4 = run("src/gateway/index.ts", gw4Env, []);
  await sleep(1500);
  const sim4 = run(
    "src/simulator/index.ts",
    {
      MQTT_URL: `mqtt://localhost:${MQTT_PORT}`,
      DATA_FILE: "data/does-not-exist.txt",
      DEMO_FILE: "data/does-not-exist.csv",
      MACHINES: "3",
      INTERVAL_MS: "10",
      FAULTS: "M1:s4:frozen:40,M2:s7:missing:40",
    },
    [],
  );
  await sleep(7000);

  check("frozen sensor detected (M1 s4)", lines.some((l) => l.startsWith("sensor_health") && l.includes("machine_id=M1") && l.includes("sensor=s4") && l.includes('problem="Frozen"')));
  check("missing sensor detected as 'No input' (M2 s7)", lines.some((l) => l.startsWith("sensor_health") && l.includes("machine_id=M2") && l.includes("sensor=s7") && l.includes('problem="No input"')));
  check("healthy sensors are written as OK", lines.some((l) => l.startsWith("sensor_health") && l.includes("machine_id=M3") && l.includes('problem="OK"')));

  const list = await api(port4, "/alerts?limit=200");
  const m1 = (list.json as Array<{ alert_id: string; machine_id: string; sensors: string[] }>).filter((a) => a.machine_id === "M1");
  check("API lists raised alerts", list.status === 200 && m1.length >= 5, `${m1.length} for M1`);

  check("bad verdict is rejected", (await api(port4, "/feedback", { alert_id: m1[0].alert_id, verdict: "maybe" })).status === 400);
  check("unknown alert is rejected", (await api(port4, "/feedback", { alert_id: "nope", verdict: "correct" })).status === 404);
  const first = await api(port4, "/feedback", { alert_id: m1[0].alert_id, verdict: "false_alarm", cause: "test" });
  check("feedback is accepted", first.status === 201);
  check("second feedback on the same alert is refused", (await api(port4, "/feedback", { alert_id: m1[0].alert_id, verdict: "correct" })).status === 409);
  for (const a of m1.slice(1, 5)) await api(port4, "/feedback", { alert_id: a.alert_id, verdict: "false_alarm" });

  const acc = await api(port4, "/accuracy");
  const lowRows = (acc.json as Array<{ machine_id: string; accuracy_pct: number | null }>).filter((r) => r.machine_id === "M1" && r.accuracy_pct === 0);
  check("sensors blamed in wrong alarms get 0% accuracy", lowRows.length > 0, `${lowRows.length} sensors`);

  lines.length = 0;
  await sleep(4000);
  check("'Reduced accuracy' sensor alarm appears", lines.some((l) => l.startsWith("sensor_health") && l.includes('problem="Reduced accuracy"')));
  check("new alarms carry the sensor accuracy known at the time", lines.some((l) => l.startsWith("alerts") && /accuracy_pct=0[, ]/.test(l)));

  sim4.kill();
  lines.length = 0;
  await sleep(4000);
  check("silent machine is shown as 'unknown', not healthy", lines.some((l) => l.startsWith("machine_health") && l.includes('status="unknown"')));
  check("silent machine's sensors are 'No input'", lines.some((l) => l.startsWith("sensor_health") && l.includes("No readings from this machine")));
  gw4.kill();
  await sleep(1000);

  // ---- Phase 4b: feedback survives a restart ----
  console.log("\nPhase 4b: gateway restart keeps feedback");
  lines.length = 0;
  const port4b = String(nextApiPort++);
  const gw4b = run("src/gateway/index.ts", { ...gw4Env, API_PORT: port4b }, []);
  await sleep(2500);
  const acc2 = await api(port4b, "/accuracy");
  check("accuracy is rebuilt from saved feedback", (acc2.json as unknown[]).length === (acc.json as unknown[]).length && (acc2.json as unknown[]).length > 0);
  const list2 = await api(port4b, "/alerts?limit=500");
  check("answered alerts keep their answer", (list2.json as Array<{ feedback: unknown }>).filter((a) => a.feedback).length === 5);
  check("saved alarms are re-sent to InfluxDB", lines.filter((l) => l.startsWith("alerts")).length >= m1.length);
  gw4b.kill();
  await sleep(500);

  // ---- Phase 5: demo history on a clean start ----
  console.log("\nPhase 5: simulated demo history");
  lines.length = 0;
  const port5 = String(nextApiPort++);
  const gw5 = run("src/gateway/index.ts", gatewayEnv({ DEMO_HISTORY: "true", API_PORT: port5 }), []);
  await sleep(2500);
  const demo = await api(port5, "/alerts?limit=500");
  const demoList = demo.json as Array<{ source: string; feedback: unknown; accuracy_pct: number | null }>;
  check("24 simulated alarms are added on a clean start", demoList.length === 24 && demoList.every((a) => a.source === "simulated"), `${demoList.length}`);
  check("every simulated alarm has an answer", demoList.every((a) => a.feedback));
  check("later simulated alarms show an accuracy figure", demoList.some((a) => typeof a.accuracy_pct === "number"));
  check("simulated alarms are labelled in InfluxDB", lines.filter((l) => l.startsWith("alerts") && l.includes('source="simulated"')).length === 24);
  gw5.kill();

  probe.end();
  influx.close();
  broker.close();
  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
