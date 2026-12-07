"""Generates the Grafana dashboards. Run: python3 scripts/make_dashboard.py
  grafana/dashboards/alerts.json   Tab 1: machines, sensor alarms, alarm history
  grafana/dashboards/trends.json   Tab 2 (placeholder until the real Tab 2 is decided)
Kept as a script so the JSON is always valid and easy to change."""
import json
from pathlib import Path

DS = {"type": "influxdb", "uid": "foresight-influx"}
BUCKET = "foresight"  # Flux bucket name; matches the INFLUX_BUCKET default
OUT = Path(__file__).resolve().parent.parent / "grafana" / "dashboards"

RANGE = "range(start: v.timeRangeStart, stop: v.timeRangeStop)"

GREY = "#6b7280"

# ---- Flux queries --------------------------------------------------------

MACHINES = f"""from(bucket: "{BUCKET}")
  |> {RANGE}
  |> filter(fn: (r) => r._measurement == "machine_health")
  |> filter(fn: (r) => r._field == "status" or r._field == "rul_table" or r._field == "anomaly" or r._field == "cycle" or r._field == "attention_rank")
  |> last()
  |> pivot(rowKey: ["_time", "machine_id"], columnKey: ["_field"], valueColumn: "_value")
  |> group()
  |> sort(columns: ["attention_rank", "rul_table"])
  |> keep(columns: ["machine_id", "status", "rul_table", "anomaly", "cycle", "_time", "attention_rank"])"""

SENSOR_ALARMS = f"""from(bucket: "{BUCKET}")
  |> {RANGE}
  |> filter(fn: (r) => r._measurement == "sensor_health")
  |> last()
  |> pivot(rowKey: ["_time", "machine_id", "sensor"], columnKey: ["_field"], valueColumn: "_value")
  |> filter(fn: (r) => r.state_code > 0)
  |> map(fn: (r) => ({{r with order: 3 - r.state_code}}))
  |> group()
  |> sort(columns: ["order", "machine_id", "sensor"])
  |> keep(columns: ["machine_id", "sensor", "problem", "detail", "accuracy_pct", "order"])"""

ALARMS = f"""from(bucket: "{BUCKET}")
  |> {RANGE}
  |> filter(fn: (r) => r._measurement == "alerts")
  |> pivot(rowKey: ["_time", "machine_id", "level"], columnKey: ["_field"], valueColumn: "_value")
  |> group()
  |> sort(columns: ["_time"], desc: true)
  |> keep(columns: ["_time", "machine_id", "level", "rul_at_alarm", "sensors", "accuracy_pct", "accuracy_detail", "source"])"""

RUL_LAST = f"""from(bucket: "{BUCKET}")
  |> {RANGE}
  |> filter(fn: (r) => r._measurement == "machine_health" and r._field == "rul_cycles")
  |> group(columns: ["machine_id"])
  |> last()"""

RUL_SERIES = f"""from(bucket: "{BUCKET}")
  |> {RANGE}
  |> filter(fn: (r) => r._measurement == "machine_health" and r._field == "rul_cycles")
  |> group(columns: ["machine_id"])
  |> aggregateWindow(every: v.windowPeriod, fn: last, createEmpty: false)"""

DRIFT = f"""from(bucket: "{BUCKET}")
  |> {RANGE}
  |> filter(fn: (r) => r._measurement == "sensor_drift" and r._field == "drift")
  |> group(columns: ["machine_id", "sensor"])
  |> last()
  |> group()
  |> sort(columns: ["machine_id", "_value"], desc: true)
  |> keep(columns: ["machine_id", "sensor", "_value"])"""


def target(query: str) -> dict:
    return {"datasource": DS, "refId": "A", "query": query}


# ---- Reusable field settings ---------------------------------------------

def value_map(options: dict) -> dict:
    return {"type": "value", "options": {k: dict(v, index=i) for i, (k, v) in enumerate(options.items())}}


STATUS_MAP = value_map({
    "red": {"text": "RED", "color": "red"},
    "amber": {"text": "AMBER", "color": "orange"},
    "green": {"text": "OK", "color": "green"},
    "calibrating": {"text": "CALIBRATING", "color": "blue"},
    "unknown": {"text": "NO SCORE", "color": "purple"},
})

# NASA C-MAPSS FD001 sensor names, so people can read "s4" as something.
SENSOR_NAMES = value_map({
    "s2": {"text": "s2 · LPC outlet temperature"},
    "s3": {"text": "s3 · HPC outlet temperature"},
    "s4": {"text": "s4 · LPT outlet temperature"},
    "s7": {"text": "s7 · HPC outlet pressure"},
    "s11": {"text": "s11 · HPC outlet static pressure"},
    "s12": {"text": "s12 · Fuel flow ratio"},
    "s15": {"text": "s15 · Bypass ratio"},
    "s17": {"text": "s17 · Bleed enthalpy"},
    "s20": {"text": "s20 · HPT coolant bleed"},
    "s21": {"text": "s21 · LPT coolant bleed"},
})

PROBLEM_MAP = value_map({
    "No input": {"text": "NO INPUT", "color": "red"},
    "Frozen": {"text": "FROZEN", "color": "red"},
    "Reduced accuracy": {"text": "REDUCED ACCURACY", "color": "orange"},
    "Out of range": {"text": "OUT OF RANGE", "color": "orange"},
})

RUL_THRESHOLDS = {
    "mode": "absolute",
    "steps": [
        {"color": "red", "value": None},
        {"color": "orange", "value": 20},
        {"color": "green", "value": 50},
    ],
}

ACCURACY_THRESHOLDS = {
    "mode": "absolute",
    "steps": [
        {"color": "red", "value": None},
        {"color": "orange", "value": 70},
        {"color": "green", "value": 85},
    ],
}


def cell(kind: str) -> dict:
    cfg = {"type": kind}
    if kind == "color-background":
        cfg["mode"] = "basic"
    return {"id": "custom.cellOptions", "value": cfg}


def override(name: str, *props: dict) -> dict:
    return {"matcher": {"id": "byName", "options": name}, "properties": list(props)}


def p(prop_id: str, value) -> dict:
    return {"id": prop_id, "value": value}


def organize(order: list, hide: list) -> dict:
    return {
        "id": "organize",
        "options": {
            "excludeByName": {n: True for n in hide},
            "indexByName": {n: i for i, n in enumerate(order)},
            "renameByName": {},
        },
    }


def table(pid, title, description, grid, query, overrides, transformations, sort_by=None):
    return {
        "id": pid,
        "type": "table",
        "title": title,
        "description": description,
        "datasource": DS,
        "gridPos": grid,
        "targets": [target(query)],
        "transformations": transformations,
        "fieldConfig": {
            "defaults": {
                "custom": {"align": "left", "cellOptions": {"type": "auto"}, "inspect": False},
                "noValue": "—",
            },
            "overrides": overrides,
        },
        "options": {
            "showHeader": True,
            "cellHeight": "md",
            "footer": {"show": False},
            "sortBy": sort_by or [],
        },
    }


LINKS = [
    {"type": "link", "title": "1 · Alerts", "url": "/d/foresight-alerts", "icon": "bell", "targetBlank": False, "keepTime": False},
    {"type": "link", "title": "2 · Trends", "url": "/d/foresight-main", "icon": "graph-bar", "targetBlank": False, "keepTime": False},
]


def dashboard(uid, title, panels, time_from):
    return {
        "uid": uid,
        "title": title,
        "tags": ["foresight"],
        "timezone": "browser",
        "schemaVersion": 39,
        "version": 1,
        "refresh": "5s",
        "time": {"from": time_from, "to": "now"},
        "links": LINKS,
        "panels": panels,
    }


# ---- Tab 1: alerts ---------------------------------------------------------

machines_panel = table(
    1,
    "Machines needing attention",
    "Red machines first, then amber, then machines we cannot score, then green. Within a colour, the least life left is on top.",
    {"h": 11, "w": 13, "x": 0, "y": 0},
    MACHINES,
    [
        override("machine_id", p("displayName", "Machine"), p("custom.width", 100)),
        override("status", p("displayName", "Status"), p("mappings", [STATUS_MAP]), cell("color-background"), p("custom.width", 150)),
        override(
            "rul_table",
            p("displayName", "Life left (cycles)"),
            p("mappings", [value_map({"999": {"text": "—", "color": GREY}})]),
            p("thresholds", RUL_THRESHOLDS),
            p("color", {"mode": "thresholds"}),
            p("decimals", 0),
            cell("color-text"),
            p("custom.width", 150),
        ),
        override(
            "anomaly",
            p("displayName", "Unusual?"),
            p("mappings", [value_map({"true": {"text": "Yes", "color": "orange"}, "false": {"text": "No", "color": GREY}})]),
            cell("color-text"),
            p("custom.width", 100),
        ),
        override("cycle", p("displayName", "Cycle"), p("custom.width", 90)),
        override("_time", p("displayName", "Last reading"), p("unit", "dateTimeFromNow")),
    ],
    [organize(["machine_id", "status", "rul_table", "anomaly", "cycle", "_time"], ["attention_rank"])],
)

sensors_panel = table(
    2,
    "Sensor alarms",
    "Sensors giving no input or stuck on one value come first, then sensors whose past alarms were often wrong.",
    {"h": 11, "w": 11, "x": 13, "y": 0},
    SENSOR_ALARMS,
    [
        override("machine_id", p("displayName", "Machine"), p("custom.width", 90)),
        override("sensor", p("displayName", "Sensor"), p("mappings", [SENSOR_NAMES]), p("custom.width", 230)),
        override("problem", p("displayName", "Problem"), p("mappings", [PROBLEM_MAP]), cell("color-background"), p("custom.width", 170)),
        override("detail", p("displayName", "Detail")),
        override(
            "accuracy_pct",
            p("displayName", "Accuracy"),
            p("unit", "percent"),
            p("decimals", 0),
            p("mappings", [value_map({"-1": {"text": "no feedback yet", "color": GREY}})]),
            p("thresholds", ACCURACY_THRESHOLDS),
            p("color", {"mode": "thresholds"}),
            cell("color-text"),
            p("custom.width", 130),
        ),
    ],
    [organize(["machine_id", "sensor", "problem", "accuracy_pct", "detail"], ["order"])],
)

alarms_panel = table(
    3,
    "Alarms raised",
    "Newest first. Sensor accuracy is how often past alarms that blamed the same sensors were confirmed by a technician, as known when the alarm was raised. 'simulated' rows are demo data.",
    {"h": 12, "w": 24, "x": 0, "y": 11},
    ALARMS,
    [
        override("_time", p("displayName", "Raised"), p("unit", "dateTimeAsLocal"), p("custom.width", 190)),
        override("machine_id", p("displayName", "Machine"), p("custom.width", 100)),
        override("level", p("displayName", "Level"), p("mappings", [STATUS_MAP]), cell("color-background"), p("custom.width", 110)),
        override(
            "rul_at_alarm",
            p("displayName", "Life left (cycles)"),
            p("mappings", [value_map({"-1": {"text": "—", "color": GREY}})]),
            p("decimals", 0),
            p("custom.width", 150),
        ),
        override("sensors", p("displayName", "Sensors blamed"), p("custom.width", 190)),
        override(
            "accuracy_pct",
            p("displayName", "Sensor accuracy"),
            p("unit", "percent"),
            p("decimals", 0),
            p("mappings", [value_map({"-1": {"text": "not enough feedback", "color": GREY}})]),
            p("thresholds", ACCURACY_THRESHOLDS),
            p("color", {"mode": "thresholds"}),
            cell("color-background"),
            p("custom.width", 190),
        ),
        override("accuracy_detail", p("displayName", "Accuracy by sensor")),
        override("source", p("displayName", "Data"), p("custom.width", 100)),
    ],
    [organize(["_time", "machine_id", "level", "rul_at_alarm", "sensors", "accuracy_pct", "accuracy_detail", "source"], [])],
)

alerts_dashboard = dashboard("foresight-alerts", "ForeSight: alerts", [machines_panel, sensors_panel, alarms_panel], "now-24h")

# ---- Tab 2: trends (placeholder) ------------------------------------------

trends_panels = [
    {
        "id": 1,
        "type": "stat",
        "title": "Remaining useful life (cycles)",
        "datasource": DS,
        "gridPos": {"h": 6, "w": 24, "x": 0, "y": 0},
        "targets": [target(RUL_LAST)],
        "fieldConfig": {
            "defaults": {
                "displayName": "${__field.labels.machine_id}",
                "unit": "none",
                "decimals": 0,
                "thresholds": RUL_THRESHOLDS,
                "color": {"mode": "thresholds"},
            },
            "overrides": [],
        },
        "options": {
            "colorMode": "background",
            "graphMode": "none",
            "textMode": "value_and_name",
            "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
        },
    },
    {
        "id": 2,
        "type": "timeseries",
        "title": "Remaining useful life over time",
        "datasource": DS,
        "gridPos": {"h": 10, "w": 24, "x": 0, "y": 6},
        "targets": [target(RUL_SERIES)],
        "fieldConfig": {
            "defaults": {
                "displayName": "${__field.labels.machine_id}",
                "min": 0,
                "unit": "none",
                "custom": {"lineWidth": 2, "fillOpacity": 5, "spanNulls": True, "thresholdsStyle": {"mode": "dashed"}},
                "color": {"mode": "palette-classic"},
                "thresholds": RUL_THRESHOLDS,
            },
            "overrides": [],
        },
        "options": {"legend": {"displayMode": "list", "placement": "bottom"}},
    },
    {
        "id": 3,
        "type": "table",
        "title": "Sensors that moved most from healthy (latest, in standard deviations)",
        "datasource": DS,
        "gridPos": {"h": 9, "w": 24, "x": 0, "y": 16},
        "targets": [target(DRIFT)],
        "fieldConfig": {"defaults": {"decimals": 2}, "overrides": []},
        "options": {"showHeader": True},
    },
]
trends_dashboard = dashboard("foresight-main", "ForeSight: trends (Tab 2, placeholder)", trends_panels, "now-15m")

OUT.mkdir(parents=True, exist_ok=True)
for name, d in (("alerts.json", alerts_dashboard), ("trends.json", trends_dashboard)):
    (OUT / name).write_text(json.dumps(d, indent=2) + "\n")
    print("wrote", OUT / name)
