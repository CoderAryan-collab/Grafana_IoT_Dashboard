// Demo licence server. In real life this is the one cloud part of ForeSight.
//   npm run licence:server     (first run creates licence/private.pem and licence/public.pem)
//   npm run licence:token      (prints a first token to give the gateway)
// LEASE_SECONDS: how long each token lasts (default 14 days; use 120 for a demo).
import { createServer } from "node:http";
import { generateKeyPairSync, createPrivateKey, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const PORT = Number(process.env.LICENCE_PORT ?? 9000);
const LEASE = Number(process.env.LEASE_SECONDS ?? 14 * 24 * 3600);

mkdirSync("licence", { recursive: true });
if (!existsSync("licence/private.pem")) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync("licence/private.pem", privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync("licence/public.pem", publicKey.export({ type: "spki", format: "pem" }));
  console.log("Created licence/private.pem (keep secret) and licence/public.pem (goes with the gateway)");
}
const priv = createPrivateKey(readFileSync("licence/private.pem"));
const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

function makeToken(customer: string, leaseSeconds = LEASE): string {
  const now = Math.floor(Date.now() / 1000);
  const head = enc({ alg: "EdDSA", typ: "JWT" });
  const body = enc({ sub: customer, iat: now, exp: now + leaseSeconds });
  return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), priv).toString("base64url")}`;
}

if (process.argv[2] === "token") {
  console.log(makeToken(process.argv[3] ?? "demo-factory"));
} else {
  createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/renew") {
      res.writeHead(404).end();
      return;
    }
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        const r = JSON.parse(data);
        const problems = Array.isArray(r.sensor_problems) ? r.sensor_problems : [];
        console.log(`[licence-server] renewal for ${r.customer}: ${problems.length} sensor(s) need a field check, ${r.alarms} alarms, ${r.answers} answers`);
        for (const p of problems) console.log(`   FIELD CHECK: ${p.machine_id} ${p.sensor} - ${p.problem}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ token: makeToken(String(r.customer ?? "demo-factory")) }));
      } catch {
        res.writeHead(400).end();
      }
    });
  }).listen(PORT, () => console.log(`[licence-server] on port ${PORT}, lease ${LEASE}s`));
}
