# ForeSight: live system

Simulator → MQTT → gateway (scoring, sensor checks, alerts) → InfluxDB → Grafana.
Written in TypeScript. Owner: Aryan. Model: Avinash. Business: Arushi.

```
simulator ──MQTT──> Mosquitto ──> gateway ──> InfluxDB ──> Grafana
 (replays engines)  (broker)      (scores,       (storage)    (2 dashboards)
                                   checks sensors,
                                   alerts, API) ──> state/ (saved alarms + feedback)
```

## Run it (everything in Docker)

1. Put NASA's `train_FD001.txt` in the `data/` folder. Without it the simulator uses
   **synthetic** engines: fine for testing the plumbing, but not NASA data.
2. Start everything:
   ```
   docker compose up --build
   ```
3. Open http://localhost:3000. It opens straight on **Tab 1: Alerts**. No login is needed to view.
   To edit dashboards or create the Grafana alert rule, log in as `admin` / `admin`.

Other addresses: InfluxDB http://localhost:8086 (admin / foresight-pass), MQTT `localhost:1883`,
gateway API http://localhost:8080.

For a quicker demo, copy `.env.example` to `.env` and set `START_AT_FRACTION=0.5` and `INTERVAL_MS=300`.

## The two tabs (two linked Grafana dashboards)

Grafana 11 has no built-in tabs, so each tab is a dashboard and the links at the top switch between them.

**Tab 1: Alerts** (home page)
- *Top left, Machines needing attention:* red first, then amber, then machines we cannot score,
  then green. Within a colour, the least life left is on top.
- *Top right, Sensor alarms:* sensors giving **no input** or **frozen** come first, then sensors with
  **reduced accuracy** (too many past alarms that blamed them were marked wrong).
- *Bottom, Alarms raised:* when it was raised, machine, level, life left, the sensors blamed, and the
  **sensor accuracy** from past technician feedback (as known when the alarm was raised).

**Tab 2: Trends**: a placeholder (life left over time, drifting sensors) until Tab 2 is decided.

### How sensor accuracy is worked out
When an alarm is raised, the gateway records which sensors drifted most. A technician then answers
**correct** or **false alarm**. For each machine and sensor:

accuracy = correct answers ÷ all answers on alarms that blamed it.

- Shown only after `MIN_FEEDBACK` answers (default 3); before that it says "no feedback yet".
- A sensor counts as **reduced accuracy** when its accuracy is below `ACCURACY_ALARM_BELOW` (default 70%).
- This measures how reliable a sensor's signal has been for raising correct alarms. It does not prove
  the sensor is physically faulty.

### Demo data is labelled
On the first run the gateway adds **24 SIMULATED past alarms with technician answers**, so the tables are
not empty. They carry `source = simulated`, and the bottom table shows that in its **Data** column.
Set `DEMO_HISTORY=false` to start clean. Saved alarms and feedback live in `state/`; delete the two
files there to reset.

### Show the sensor alarms in a demo
Set `FAULTS` (in `.env`) and restart the simulator:
```
FAULTS=M2:s4:frozen:40,M3:s7:missing:60
```
From cycle 40, M2's s4 stops changing (FROZEN). From cycle 60, M3's s7 is left out (NO INPUT).
If a machine stops sending for 10 seconds, all its sensors show NO INPUT and the machine shows NO SCORE.

## Recording technician feedback (until the feedback page exists)

```
curl http://localhost:8080/alerts?limit=5
curl -X POST http://localhost:8080/feedback -H "content-type: application/json" \
  -d '{"alert_id":"<id from the list>","verdict":"correct","cause":"worn part","action":"replaced"}'
```
`verdict` is `correct` or `false_alarm`. Each alert accepts one answer. A feedback page can call these
same endpoints (they allow cross-origin requests).

## Licence (simple version)

The gateway runs on a signed token (JWT) that lasts 14 days. It checks the token **offline**; to get a new
one it must reach our licence server, and it sends the list of sensors that are not working (for field checks).
No raw readings are sent.

| State | When | What happens |
| --- | --- | --- |
| active | more than 2 days left | normal |
| warning | 2 days or less | dashboard should show "renew soon" |
| limited | expired or no token | **alerts keep working.** Only feedback entry is locked (HTTP 402) |

Monitoring is never switched off, so a late renewal cannot hide a failing machine.
`GET http://localhost:8080/licence` gives the state for the React dashboard banner.

Try it (outside Docker, 2-minute lease):
```
LEASE_SECONDS=120 npm run licence:server           # terminal 1: creates licence/public.pem + private.pem
LEASE_SECONDS=120 npm run licence:token            # prints a token
LICENCE_TOKEN=<token> LICENCE_WARN_SECONDS=60 LICENCE_SERVER_URL=http://localhost:9000 npm run dev:gateway
```
After 60 seconds the state becomes `warning`; the gateway then renews by itself and the state goes back to
`active`. Stop the licence server first to see `limited`. If `licence/public.pem` does not exist (the
default in Docker), the licence check is off. `Licence tests: `npx tsx scripts/licence-test.ts`.
Keep `licence/private.pem` secret: it lives only on the licence server.

Not covered (on purpose, to keep it simple): protection against setting the computer's clock back.

## Work on it in WebStorm

```
npm install
docker compose up mosquitto influxdb grafana     # infrastructure only
npm run dev:gateway                              # terminal 1
npm run dev:simulator                            # terminal 2
```
Run `npm run typecheck` before you commit. `npm run smoke` runs an end-to-end test with no Docker
(in-memory broker and a fake InfluxDB). After changing `scripts/make_dashboard.py`, run
`python3 scripts/make_dashboard.py` to regenerate the dashboards.

## What the gateway does

1. Receives each reading on `foresight/<machine_id>/readings`; drops anything that does not match the
   agreed format (`src/types.ts`).
2. Gets a result from the scorer.
3. Writes raw sensors, the result and the top drifting sensors to InfluxDB.
4. Checks every watched sensor: missing, or the same value `FROZEN_AFTER` (10) times in a row.
5. Raises an alert (MQTT topic `foresight/alerts`, log line, InfluxDB and `state/`) when a machine first
   turns amber, and again when it turns red.
6. If the cycle number goes back, it treats the machine as restarted.
7. If the scorer fails or a machine goes silent, the status is `unknown`. It is never shown as healthy.

## Scorers

| Scorer | When | Notes |
| --- | --- | --- |
| Placeholder | `SCORER_URL` empty (default) | **Not a trained model.** Turns sensor drift from the machine's own first 30 readings into a fake RUL, so the pipeline can be built and demoed before the model is ready. |
| HTTP | `SCORER_URL` set | Calls Avinash's model service in `ml_service/`. |

## Model service (Avinash's real model)

Files are in `ml_service/`: `scoring.py`, `config.json`, `anomaly_model.joblib`, `demo_engines.csv`, `server.py` (our small web wrapper).
**Put `rul_model.joblib` (from Avinash) in `ml_service/` too.** It is too big to include here.

```
cd ml_service
pip install -r requirements.txt fastapi uvicorn      # needs Python 3.11+; scikit-learn must be exactly 1.6.1
python -m uvicorn server:app --port 8000             # leave this running
```
Check it: `curl http://localhost:8000/health`. Then start the system with the gateway pointed at it:

- Gateway on your PC (`npm run dev:gateway`): `SCORER_URL=http://localhost:8000/score`
- Gateway in Docker: `SCORER_URL=http://host.docker.internal:8000/score` in `.env`

How the gateway handles the model:
- The model keeps each machine's history in memory and refuses a cycle that is not higher than the last. The gateway therefore
  calls `POST /reset` when it starts (all machines) and whenever a machine's cycle goes back (that machine).
- The model answers `"check sensor"` when it cannot score a reading (missing sensor, bad value, wrong order). The gateway
  shows that as **unknown / NO SCORE**, never healthy, and logs the model's reason.
- `anomaly: null` (while calibrating) is stored as `false`.
- The first 29 readings per machine are `calibrating`. The simulator sends them quickly (`CALIBRATION_MS`, 50 ms), then one per `INTERVAL_MS`.
- The model needs all 14 sensors (`kept_sensors` in `config.json`). If one is missing the whole machine shows NO SCORE.
- Frozen check: same value `FROZEN_AFTER` (15) times in a row. Do not lower it: healthy NASA engines repeat `s17` up to 11 times.
- Out-of-range check (`src/gateway/ranges.ts`, from `config.json`): a **warning only** after 3 readings in a row. The reading is still scored,
  because wear pushes values to the edges just before a failure.

The simulator replays Avinash's held-aside engines from `data/demo_engines.csv` (units `DEMO_UNITS`, default 24, 3, 83) and never sends the
`RUL` column. Start at `START_AT_FRACTION=0`: the model measures drift against the first 30 readings it sees.
Without `data/demo_engines.csv` the simulator falls back to the NASA training file, then to synthetic data.

## Grafana alert rule (the brief asks for Grafana alerts)

The dashboards are provisioned automatically. The alert rule is created by hand once, because Grafana
could not be tested here:

1. Log in as `admin`. Go to **Alerting** → **Alert rules** → **New alert rule**.
2. Query (data source InfluxDB, Flux):
   ```
   from(bucket: "foresight")
     |> range(start: -1m)
     |> filter(fn: (r) => r._measurement == "machine_health" and r._field == "rul_cycles")
     |> group(columns: ["machine_id"])
     |> last()
   ```
3. Add an expression **Threshold**: *is below* `20`.
4. Evaluate every `10s`, pending period `0s`.
5. Add a contact point (email or webhook) and save.
6. Run the demo and take a screenshot of the alert firing.

## Tested and not tested

| | Status |
| --- | --- |
| TypeScript compiles | Tested |
| Simulator → MQTT → gateway → InfluxDB writes; alerts; dropped bad messages; HTTP scorer; scorer failure | Tested with `npm run smoke` |
| Frozen, missing and silent sensors; feedback API; accuracy and "reduced accuracy"; feedback kept after restart; demo history | Tested with `npm run smoke` |
| `docker-compose.yml`, Dockerfile, Mosquitto, real InfluxDB | **Not tested** (no Docker was available) |
| Grafana dashboards and their Flux queries | **Not tested.** Expect to adjust column order, widths or colours on first look. If a table is empty, open the panel's **Query inspector** and send the error. |
| Model service wrapper with Avinash's anomaly model, and the gateway against a stand-in that behaves like `scoring.py` | Tested here (`npm run smoke`) |
| Wrapper with the real `rul_model.joblib` | **Not tested** (the file was not available). First run: score a demo engine and compare with `RUL` in `demo_engines.csv` |
| Placeholder scorer on real NASA data | **Not tested.** Thresholds were only checked on synthetic data. Tune `PLACEHOLDER_HEALTHY_INDEX` and `PLACEHOLDER_FAILED_INDEX` if the colours look wrong. |

## Not built yet

1. The technician feedback **page** (the API behind it exists)
2. Tab 2
2b. Click a machine to see its graph (a "machine detail" dashboard)
3. Offline demo (the gateway already scores locally, so alerts continue without internet)
4. Telegram alerts

## Folders

```
src/simulator   replays engines onto MQTT (and injects sensor faults)
src/gateway     subscribes, scores, checks sensors, stores, alerts, feedback API
src/types.ts    the agreed message formats
grafana/        provisioned data source and dashboards (generated by scripts/make_dashboard.py)
mosquitto/      broker config
state/          saved alarms and feedback
scripts/        smoke test and dashboard generator
```
