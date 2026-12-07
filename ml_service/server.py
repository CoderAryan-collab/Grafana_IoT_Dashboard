"""Small web wrapper around Avinash's scoring.py, so the gateway can call it over HTTP.

Run (from this folder):   python -m uvicorn server:app --port 8000
  POST /score   body = one reading   -> the score dict
  POST /reset   body = {"machine_id": "M1"} for one machine, or {"machine_id": null} for all
  GET  /health
Plain `def` (not `async def`) on purpose: scoring is CPU work, so FastAPI runs it in a worker thread.
"""
from threading import Lock

from fastapi import FastAPI

import scoring

app = FastAPI(title="ForeSight model service")

# scoring.py keeps every machine's history in one shared dict, so only one request touches it at a time.
_lock = Lock()


@app.get("/health")
def health():
    return {"ok": True, "sensors": scoring.SENSORS}


@app.post("/score")
def score(message: dict):
    with _lock:
        return scoring.score(message)


@app.post("/reset")
def reset(body: dict | None = None):
    with _lock:
        scoring.reset((body or {}).get("machine_id"))
    return {"ok": True}
