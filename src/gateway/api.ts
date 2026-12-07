import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { FeedbackStore, FeedbackRecord, Verdict } from "./feedback";
import type { Store } from "./influx";
import type { Licence } from "./licence";

// Small HTTP API for the technician feedback page and for checking the gateway.
//   GET  /health            -> { ok: true }
//   GET  /alerts?limit=50   -> recent alerts, with the technician's answer if there is one
//   GET  /accuracy          -> per machine and sensor: correct, total, accuracy
//   GET  /licence           -> licence state (active | warning | limited | none)
//   POST /feedback          -> { alert_id, verdict: "correct" | "false_alarm", cause?, action? }

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 10_000) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

export function startApi(port: number, feedback: FeedbackStore, store: Store, onFeedback: (machineId: string) => void, licence?: Licence): Server {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "OPTIONS") return send(res, 204, {});
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });
      if (req.method === "GET" && url.pathname === "/alerts") {
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 50) || 50, 500);
        return send(res, 200, feedback.listAlerts(limit));
      }
      if (req.method === "GET" && url.pathname === "/licence") return send(res, 200, licence?.status() ?? { state: "active", message: "Licence check is off" });
      if (req.method === "GET" && url.pathname === "/accuracy") return send(res, 200, feedback.tallyRows());
      if (req.method === "POST" && url.pathname === "/feedback") {
        if (licence && !licence.fullAccess) return send(res, 402, { error: "Licence expired. Renew to enter feedback. Alerts are still working." });
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          return send(res, 400, { error: "body must be valid JSON" });
        }
        const verdict = body.verdict;
        if (typeof body.alert_id !== "string") return send(res, 400, { error: "alert_id is required" });
        if (verdict !== "correct" && verdict !== "false_alarm") {
          return send(res, 400, { error: 'verdict must be "correct" or "false_alarm"' });
        }
        const rec: FeedbackRecord = {
          alert_id: body.alert_id,
          verdict: verdict as Verdict,
          cause: typeof body.cause === "string" ? body.cause.slice(0, 300) : undefined,
          action: typeof body.action === "string" ? body.action.slice(0, 300) : undefined,
          entered_at: new Date().toISOString(),
          source: "live",
        };
        const result = feedback.addFeedback(rec);
        if (!result.ok) return send(res, result.status, { error: result.error });
        store.saveFeedback(rec, result.machine_id);
        onFeedback(result.machine_id);
        return send(res, 201, { ok: true });
      }
      send(res, 404, { error: "not found" });
    } catch (err) {
      console.error("[api] error:", (err as Error).message);
      send(res, 500, { error: "server error" });
    }
  });
  server.listen(port, () => console.log(`[gateway] API on port ${port} (GET /alerts, POST /feedback)`));
  return server;
}
