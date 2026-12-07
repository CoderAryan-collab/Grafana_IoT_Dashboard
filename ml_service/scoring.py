
from pathlib import Path
import json

import joblib
import numpy as np
import pandas as pd


BASE_DIR = Path(__file__).resolve().parent

with open(BASE_DIR / "config.json", "r", encoding="utf-8") as file:
    CONFIG = json.load(file)

RUL_MODEL = joblib.load(BASE_DIR / "rul_model.joblib")
ANOMALY_MODEL = joblib.load(BASE_DIR / "anomaly_model.joblib")

SENSORS = CONFIG["kept_sensors"]
FEATURE_COLUMNS = CONFIG["feature_columns"]
WINDOW = int(CONFIG["feature_window_cycles"])
RECENT_WINDOW = int(CONFIG["drift_recent_window_cycles"])
RUL_CAP = int(CONFIG["rul_cap"])
STATUS_LIMITS = CONFIG["status_limits"]

# Each machine has its own ordered history.
MACHINE_HISTORY = {}


def _rolling_slope(values):
    values = np.asarray(values, dtype=float)
    x_values = np.arange(len(values), dtype=float)
    x_centered = x_values - x_values.mean()
    y_centered = values - values.mean()
    denominator = np.sum(x_centered ** 2)

    if denominator == 0:
        return 0.0

    return float(np.sum(x_centered * y_centered) / denominator)


def _make_feature_row(history):
    ordered = history.sort_values("cycle").tail(WINDOW)

    if len(ordered) < WINDOW:
        return None

    features = {}

    for sensor in SENSORS:
        values = ordered[sensor].to_numpy(dtype=float)

        features[f"{sensor}_current"] = float(values[-1])
        features[f"{sensor}_mean{WINDOW}"] = float(np.mean(values))
        features[f"{sensor}_slope{WINDOW}"] = _rolling_slope(values)

    return pd.DataFrame([features], columns=FEATURE_COLUMNS)


def _top_drift(history, top_n=3):
    ordered = history.sort_values("cycle")

    if len(ordered) < WINDOW:
        return []

    baseline = ordered.head(WINDOW)
    recent = ordered.tail(RECENT_WINDOW)
    drift_values = []

    for sensor in SENSORS:
        baseline_values = baseline[sensor].to_numpy(dtype=float)
        baseline_mean = float(np.mean(baseline_values))
        baseline_std = float(np.std(baseline_values, ddof=0))
        recent_mean = float(recent[sensor].mean())

        # Skip sensors whose baseline standard deviation is zero.
        if baseline_std <= 1e-12:
            continue

        drift = (recent_mean - baseline_mean) / baseline_std
        drift_values.append({
            "sensor": sensor,
            "drift": float(drift)
        })

    drift_values.sort(key=lambda item: abs(item["drift"]), reverse=True)

    return [
        {
            "sensor": item["sensor"],
            "drift": round(item["drift"], 3)
        }
        for item in drift_values[:top_n]
    ]


def _assign_status(rul_cycles, anomaly):
    if rul_cycles < int(STATUS_LIMITS["red_below_cycles"]):
        status = "red"
    elif int(STATUS_LIMITS["amber_min_cycles"]) <= rul_cycles <= int(STATUS_LIMITS["amber_max_cycles"]):
        status = "amber"
    else:
        status = "green"

    if anomaly and status == "green":
        status = "amber"

    return status


def reset(machine_id=None):
    # Clear one machine's history, or all histories if no ID is given.
    if machine_id is None:
        MACHINE_HISTORY.clear()
    else:
        MACHINE_HISTORY.pop(str(machine_id), None)


def score(message):
    # Score one incoming machine reading.
    machine_id = str(message.get("machine_id", "unknown"))

    try:
        cycle = int(message["cycle"])
    except (KeyError, TypeError, ValueError):
        return {
            "machine_id": machine_id,
            "cycle": message.get("cycle"),
            "rul_cycles": None,
            "anomaly": None,
            "status": "check sensor",
            "top_drift": [],
            "reason": "A valid cycle number is required."
        }

    sensor_payload = message.get("sensors") or {}
    missing_sensors = [sensor for sensor in SENSORS if sensor not in sensor_payload]

    if missing_sensors:
        return {
            "machine_id": machine_id,
            "cycle": cycle,
            "rul_cycles": None,
            "anomaly": None,
            "status": "check sensor",
            "top_drift": [],
            "reason": "Missing sensors: " + ", ".join(missing_sensors)
        }

    sensor_values = {}

    for sensor in SENSORS:
        try:
            value = float(sensor_payload[sensor])
        except (TypeError, ValueError):
            return {
                "machine_id": machine_id,
                "cycle": cycle,
                "rul_cycles": None,
                "anomaly": None,
                "status": "check sensor",
                "top_drift": [],
                "reason": f"Sensor {sensor} is not numeric."
            }

        if not np.isfinite(value):
            return {
                "machine_id": machine_id,
                "cycle": cycle,
                "rul_cycles": None,
                "anomaly": None,
                "status": "check sensor",
                "top_drift": [],
                "reason": f"Sensor {sensor} is not a finite number."
            }

        sensor_values[sensor] = value

    history_rows = MACHINE_HISTORY.setdefault(machine_id, [])

    if history_rows and cycle <= history_rows[-1]["cycle"]:
        return {
            "machine_id": machine_id,
            "cycle": cycle,
            "rul_cycles": None,
            "anomaly": None,
            "status": "check sensor",
            "top_drift": [],
            "reason": "Readings must arrive in increasing cycle order."
        }

    history_rows.append({"cycle": cycle, **sensor_values})

    # The first 29 readings are used for calibration only.
    if len(history_rows) < WINDOW:
        return {
            "machine_id": machine_id,
            "cycle": cycle,
            "rul_cycles": None,
            "anomaly": None,
            "status": "calibrating",
            "top_drift": []
        }

    history_df = pd.DataFrame(history_rows)

    feature_row = _make_feature_row(history_df)
    predicted_rul = float(RUL_MODEL.predict(feature_row)[0])
    predicted_rul = float(np.clip(predicted_rul, 0, RUL_CAP))
    rul_cycles = int(round(predicted_rul))

    current_sensor_row = pd.DataFrame(
        [[sensor_values[sensor] for sensor in SENSORS]],
        columns=SENSORS
    )

    anomaly = bool(ANOMALY_MODEL.predict(current_sensor_row)[0] == -1)
    status = _assign_status(rul_cycles, anomaly)
    top_drift = _top_drift(history_df)

    return {
        "machine_id": machine_id,
        "cycle": cycle,
        "rul_cycles": rul_cycles,
        "anomaly": anomaly,
        "status": status,
        "top_drift": top_drift
    }


def rank(results):
    # Rank red, amber and green machines using configured business values.
    status_order = {
        "red": 0,
        "amber": 1,
        "green": 2,
        "check sensor": 3,
        "calibrating": 4
    }

    ranked = []

    for result in results:
        item = dict(result)
        machine_id = str(item.get("machine_id"))
        machine_values = CONFIG.get("machine_priority", {}).get(machine_id, {})

        criticality = machine_values.get("criticality")
        downtime_cost = machine_values.get("downtime_cost_per_hour")

        if criticality is None or downtime_cost is None:
            item["priority_score"] = None
            item["priority_note"] = "Waiting for machine values from Arushi."
            sort_score = 0.0
        else:
            item["priority_score"] = float(criticality) * float(downtime_cost)
            item["priority_note"] = "Criticality multiplied by downtime cost."
            sort_score = item["priority_score"]

        item["_sort_score"] = sort_score
        ranked.append(item)

    ranked.sort(
        key=lambda item: (
            status_order.get(item.get("status"), 99),
            -item["_sort_score"],
            str(item.get("machine_id"))
        )
    )

    for item in ranked:
        item.pop("_sort_score", None)

    return ranked
