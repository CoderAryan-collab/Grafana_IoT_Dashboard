import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Simple licence: a signed token (JWT, EdDSA) that is valid for a set time.
// The gateway checks it offline with a public key. To get a new one it must reach our licence server,
// which also receives the list of sensors that are not working (for field checks).
//
//   ACTIVE   token valid, more than LICENCE_WARN_SECONDS left
//   WARNING  token valid, little time left      -> dashboard shows "renew soon"
//   LIMITED  token expired or missing           -> alerts KEEP working; only feedback entry is locked
//
// Monitoring is never switched off, so a late renewal can never hide a failing machine.

export type LicenceState = "active" | "warning" | "limited" | "none";

export interface LicenceStatus {
  state: LicenceState;
  customer: string | null;
  expires_at: string | null;
  seconds_left: number | null;
  last_renewal: string | null;
  message: string;
}

const b64 = (s: string): Buffer => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** Returns the token's payload if the signature is valid, otherwise null. Does NOT check expiry. */
export function readToken(token: string, publicKey: KeyObject): { sub: string; exp: number; iat: number } | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(b64(parts[0]).toString());
    if (header.alg !== "EdDSA") return null;
    const ok = verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, b64(parts[2]));
    if (!ok) return null;
    const p = JSON.parse(b64(parts[1]).toString());
    if (typeof p.sub !== "string" || typeof p.exp !== "number" || typeof p.iat !== "number") return null;
    return p;
  } catch {
    return null;
  }
}

function readIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export class Licence {
  private token = "";
  private lastRenewal: string | null = null;
  private readonly publicKey: KeyObject | null;
  private readonly file: string;

  constructor(
    stateDir: string,
    publicKeyPem: string | undefined = process.env.LICENCE_OFF === "true" ? undefined : process.env.LICENCE_PUBLIC_KEY || readIfExists("licence/public.pem"),
    private readonly warnSeconds = Number(process.env.LICENCE_WARN_SECONDS ?? 2 * 24 * 3600),
  ) {
    mkdirSync(stateDir, { recursive: true });
    this.file = join(stateDir, "licence.jwt");
    this.publicKey = publicKeyPem ? createPublicKey(publicKeyPem) : null;
    if (existsSync(this.file)) this.token = readFileSync(this.file, "utf8");
    else if (process.env.LICENCE_TOKEN) this.token = process.env.LICENCE_TOKEN;
  }

  get enabled(): boolean {
    return this.publicKey !== null;
  }

  status(now = Date.now()): LicenceStatus {
    if (!this.publicKey) {
      return { state: "active", customer: null, expires_at: null, seconds_left: null, last_renewal: null, message: "Licence check is off (no public key set)" };
    }
    const p = this.token ? readToken(this.token, this.publicKey) : null;
    if (!p) {
      return { state: "none", customer: null, expires_at: null, seconds_left: null, last_renewal: this.lastRenewal, message: "No valid licence. Limited mode: alerts keep working." };
    }
    const left = Math.floor(p.exp - now / 1000);
    const base = { customer: p.sub, expires_at: new Date(p.exp * 1000).toISOString(), seconds_left: left, last_renewal: this.lastRenewal };
    if (left <= 0) return { ...base, state: "limited", message: "Licence expired. Connect to the internet to renew. Alerts keep working." };
    if (left <= this.warnSeconds) return { ...base, state: "warning", message: "Licence expires soon. Connect to the internet to renew." };
    return { ...base, state: "active", message: "Licence active" };
  }

  /** True when feedback entry is allowed. */
  get fullAccess(): boolean {
    const s = this.status().state;
    return s === "active" || s === "warning";
  }

  /** Ask the licence server for a new token. Sends only the list of sensors that are not working. */
  async renew(serverUrl: string, sensorProblems: unknown[], counts: { alarms: number; answers: number }): Promise<boolean> {
    try {
      const customer = this.status().customer ?? process.env.LICENCE_CUSTOMER ?? "demo-factory";
      const res = await fetch(`${serverUrl.replace(/\/$/, "")}/renew`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ customer, sent_at: new Date().toISOString(), sensor_problems: sensorProblems, ...counts }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`server answered ${res.status}`);
      const { token } = (await res.json()) as { token?: string };
      if (!token || !this.publicKey || !readToken(token, this.publicKey)) throw new Error("server sent an invalid token");
      this.token = token;
      writeFileSync(this.file, token);
      this.lastRenewal = new Date().toISOString();
      console.log("[licence] renewed");
      return true;
    } catch (err) {
      console.warn(`[licence] could not renew (${(err as Error).message}). Will try again.`);
      return false;
    }
  }
}
