# 🔮 ForeSight: Predictive Maintenance System

[![Gateway](https://img.shields.io/badge/Gateway-TypeScript%20Node.js-blue.svg?style=for-the-badge&logo=typescript)](src/gateway)
[![ML Scoring](https://img.shields.io/badge/ML%20Service-Python%20%7C%20RandomForest%20%2B%20IsolationForest-success.svg?style=for-the-badge&logo=python)](ml_service)
[![Time Series DB](https://img.shields.io/badge/Storage-InfluxDB%20v2-purple.svg?style=for-the-badge&logo=influxdb)](https://www.influxdata.com/)
[![Visualization](https://img.shields.io/badge/Dashboards-Grafana%20%26%20React-orange.svg?style=for-the-badge&logo=grafana)](grafana)
[![Edge First](https://img.shields.io/badge/Deployment-Edge%20Gateway%20(100%25%20Offline)-brightgreen.svg?style=for-the-badge)](licence)

ForeSight watches the health of industrial machines, warns maintenance teams before machines fail, and pinpoints bad sensors before they cause false alarms.

---

## 🧭 System Architecture

```
 ┌─────────────────┐       MQTT (Port 1883)       ┌──────────────────────────┐
 │  Simulated /    │ ───────────────────────────► │  Eclipse Mosquitto       │
 │  Real Machines  │ readings & sensor telemetry  │  Message Broker          │
 └─────────────────┘                              └─────────────┬────────────┘
                                                                │ Subscribe
                                                                ▼
 ┌───────────────────────────────────────────────────────────────────────────┐
 │                       FORESIGHT EDGE GATEWAY                              │
 │                                                                           │
 │  1. Ingestion: Validates 14 NASA C-MAPSS FD001 sensor streams             │
 │  2. Sensor Health: Detects Frozen, Missing, and Silent hardware faults     │
 │  3. Offline Licence: Verifies 14-day signed cryptographic JWTs            │
 │  4. Technician Feedback: Tracks operator accuracy per sensor (Closed Loop)│
 └────────────────────┬─────────────────────────────────┬────────────────────┘
                      │                                 │
           POST /score│REST (Localhost:8000)   Write API│Flux / Line Protocol
                      ▼                                 ▼
       ┌─────────────────────────────┐   ┌─────────────────────────────┐
       │   Python ML Scoring Engine  │   │      InfluxDB Storage       │
       │  • RandomForest (RUL)       │   │  • Raw sensor telemetry     │
       │  • IsolationForest (Anomaly)│   │  • Computed RUL & status    │
       │  • Rolling 30-cycle drift   │   │  • Blamed sensor rankings   │
       └─────────────────────────────┘   └──────────────┬──────────────┘
                                                        │
                                                        ▼
                                         ┌─────────────────────────────┐
                                         │      Grafana Dashboards     │
                                         │  • Tab 1: Live Alerts Strip │
                                         │  • Tab 2: RUL Trends & Drift│
                                         └─────────────────────────────┘
```

---

## 📊 Live Grafana Dashboards

The system provisions two live production tabs in Grafana (`http://localhost:3000`):

### 🟢 Tab 1: Alerts (Action Center)
* **Machines Needing Attention:** Real-time priority list sorted by urgency (`RED` ➔ `AMBER` ➔ `NO SCORE` ➔ `GREEN`). Machines with the lowest Remaining Useful Life (RUL) sit at the very top.
* **Sensor Alarms:** Identifies hardware sensor faults (`FROZEN` repeated values, `NO INPUT` drops, and `REDUCED ACCURACY` from negative technician verdicts).
* **Alarms Raised:** Full audit trail displaying alert timestamp, engine ID, RUL at trigger time, and the top 3 blamed drifting sensors.

### 📈 Tab 2: Trends (Machine Health)
* **Remaining Useful Life (RUL) Over Time:** Live degradation curves for all machines against warning (`Amber < 50`) and critical (`Red < 20`) thresholds.
* **Top Sensor Drift:** Displays sensors that have deviated the most standard deviations ($\sigma$) from their baseline healthy state.

---

## ⚡ Quick Start (Run in 2 Minutes)

### Prerequisites
* **Docker Desktop** installed and running.
* **Python 3.11 or 3.12** (Python 3.15 is too new for prebuilt ML binaries).
* **Node.js 18+** & `npm`.

---

### Step 1: Start Python Machine Learning Service

Open Terminal 1:
```powershell
cd ml_service

# Setup virtual environment with Python 3.12
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1

# Install requirements
pip install -r requirements.txt fastapi uvicorn

# Start the scoring service
uvicorn server:app --port 8000
```
Verify the server is running by opening `http://localhost:8000/docs` in your browser.

---

### Step 2: Start Infrastructure (Docker)

Open Terminal 2:
```powershell
# Starts Mosquitto MQTT, InfluxDB, and Grafana
docker compose up -d mosquitto influxdb grafana
```

---

### Step 3: Start Edge Gateway

Open Terminal 3:
```powershell
npm install
npm run dev:gateway
```
*(The gateway listens on `http://localhost:8080` and connects to the ML service at `http://localhost:8000/score`)*.

---

### Step 4: Start Telemetry Replay Simulator

Open Terminal 4:
```powershell
npm run dev:simulator
```

Open **`http://localhost:3000`** in your browser. Telemetry will stream live into Grafana!

---

## 🚨 Demo Scenarios & Fault Injections

You can inject hardware and sensor faults live during a presentation without touching the source code:

### 1. Simulate a Frozen Sensor
Add the following line to your `.env` file and restart the simulator:
```env
FAULTS=M2:s4:frozen:40
```
* **Result:** At cycle 40, sensor `s4` (LPT outlet temperature) on engine `M2` repeats its value. Tab 1 will immediately flag `s4` as **`FROZEN`**.

### 2. Simulate Sensor Disconnection
```env
FAULTS=M3:s7:missing:60
```
* **Result:** At cycle 60, sensor `s7` ceases publishing. Because the ML model requires all 14 NASA sensors, the gateway marks engine `M3` as **`NO SCORE / UNKNOWN`** (safe fail-stop: it is never displayed as green).

### 3. Record Technician Feedback (Closed Loop)
When an alarm triggers, operators submit feedback on whether the alarm was accurate:
```powershell
# 1. Fetch recent alerts
curl http://localhost:8080/alerts?limit=5

# 2. Submit technician verdict
curl -X POST http://localhost:8080/feedback `
  -H "Content-Type: application/json" `
  -d '{"alert_id":"<ID_FROM_LIST>","verdict":"correct","cause":"bearing wear","action":"replaced part"}'
```
Once a sensor accumulates $\ge 3$ technician evaluations, its accuracy percentage is updated in Grafana. Any sensor falling below 70% accuracy is flagged as **`REDUCED ACCURACY`**.

---

## 🔑 Offline Cryptographic Licensing

ForeSight uses 14-day signed cryptographic JSON Web Tokens (RS256) designed for zero-internet factory floors:

| License State | Duration | Operational Behavior |
| :--- | :--- | :--- |
| 🟢 **Active** | $> 2$ days remaining | Full functionality. RUL inference, alerts, and feedback loop active. |
| 🟡 **Warning** | $\le 2$ days remaining | System warns operator to connect to internet for scheduled renewal. |
| 🔴 **Limited** | Expired / Absent | **Machine alerts and safety monitoring continue uninterrupted.** Only technician feedback submission is locked. |

*Safety Principle: Monitoring is never halted due to billing issues, preventing unmonitored equipment failure.*

---

## 🧪 Testing & Verification

Run the automated test suites:

```powershell
# Static type checking
npm run typecheck

# Full offline integration test (Mock broker & in-memory DB)
npm run smoke

# License token renewal verification
npx tsx scripts/licence-test.ts
```

---

## 📁 Repository Layout

```
├── data/                  # NASA C-MAPSS FD001 engine datasets
├── grafana/               # Auto-provisioned dashboards (alerts.json, trends.json)
├── ml_service/            # Python inference engine
│   ├── scoring.py         # Multi-cycle windowing & drift calculation
│   ├── server.py          # FastAPI REST endpoints (/score, /reset)
│   ├── rul_model.joblib   # Pretrained RandomForest RUL model (MAE: 9.03)
│   └── anomaly_model.joblib# IsolationForest model for early drift detection
├── mosquitto/             # MQTT broker configuration
├── scripts/               # Smoke tests and dashboard automation
├── src/
│   ├── gateway/           # Gateway ingestion, sensor validation & DB writing
│   ├── simulator/         # Real-time multi-engine telemetry replayer
│   ├── thresholds.ts      # Amber (<50) and Red (<20) RUL thresholds
│   └── types.ts           # Shared TypeScript interfaces
├── docker-compose.yml     # Local orchestration for broker, DB, and Grafana
└── README.md
```