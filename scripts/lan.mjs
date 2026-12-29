// Optional Windows HTTPS bridge. The InterviewAll service stays on loopback.
import { execFileSync } from "node:child_process";
import { randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import { writeFileSync, renameSync, unlinkSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { once } from "node:events";

const workspaceHeader = "x-interviewall-workspace-id";

export function selectNetwork(adapters, name) {
  const options = [];
  for (const [nic, addresses] of Object.entries(adapters)) {
    if (name && nic !== name) continue;
    for (const { address: host, cidr, family, internal } of addresses ?? []) {
      if (family !== "IPv4" || internal || !cidr || !isIPv4(host)) continue;
      const [a, b] = host.split(".").map(Number);
      const min = a === 10 ? 8 : a === 172 && b >= 16 && b <= 31 ? 12 :
        a === 192 && b === 168 ? 16 : Infinity;
      const prefix = Number(cidr.split("/")[1]);
      if (!Number.isInteger(prefix) || prefix < min || prefix > 32) continue;
      const allowed = new BlockList();
      allowed.addSubnet(host, prefix);
      options.push({ nic, host, allowed });
    }
  }
  if (options.length !== 1) {
    const names = options.map(o => o.nic).join(", ") || "none";
    throw new Error("Select one private IPv4 interface with npm run lan -- <name>. Candidates: " + names);
  }
  return options[0];
}

export async function probeBackend(port) {
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error("Invalid INTERVIEWALL_PORT");
  }
  const backend = new URL("http://127.0.0.1:" + port);
  const response = await fetch(new URL("/api/health", backend), {
    redirect: "error", signal: AbortSignal.timeout(5000)
  });
  const health = await response.json();
  if (!response.ok || health.app !== "interviewall" || health.protocolVersion !== 1 ||
      typeof health.workspaceId !== "string" || !health.workspaceId) {
    throw new Error("Expected a running InterviewAll service");
  }
  return { backend, workspaceId: health.workspaceId };
}

// Issue a short-lived leaf certificate in memory without installing a CA.
export function createCertificate(host) {
  const pem = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `
  $ErrorActionPreference = 'Stop'
  $key = [Security.Cryptography.RSA]::Create(2048)
  $req = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
    'CN=InterviewAll', $key, [Security.Cryptography.HashAlgorithmName]::SHA256,
    [Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $san = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
  $san.AddIpAddress([Net.IPAddress]::Parse($env:IA_LAN_IP))
  $req.CertificateExtensions.Add($san.Build())
  $now = [DateTimeOffset]::UtcNow
  $cert = $req.CreateSelfSigned($now.AddMinutes(-5), $now.AddDays(7))
  @{cert=$cert.ExportCertificatePem(); key=$key.ExportPkcs8PrivateKeyPem()} | ConvertTo-Json -Compress
`], { windowsHide: true, env: {...process.env, IA_LAN_IP: host}, encoding: "utf8" });
return JSON.parse(pem);
}

export function createBridge({ tls, allowed, host, password, backend, workspaceId }) {
  const expected = Buffer.from("Basic " + Buffer.from("ia:" + password).toString("base64"));
  return createServer(tls, (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    const deny = status => res.writeHead(status).end();
    const authority = host + ":" + req.socket.localPort;
    const origin = "https://" + authority;
    const site = req.headers["sec-fetch-site"];
    if (!allowed.check(req.socket.remoteAddress) || req.headers.host !== authority ||
        !/^\/(?![\/\\])/.test(req.url) ||
        (req.headers.origin !== undefined && req.headers.origin !== origin) ||
        (site && !["none", "same-origin"].includes(site)) ||
        (!["GET", "HEAD"].includes(req.method) && req.headers.origin !== origin)) return deny(403);
    const supplied = Buffer.from(req.headers.authorization || "");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.setHeader("WWW-Authenticate", 'Basic realm="InterviewAll"');
      return deny(401);
    }
    if (req.headers[workspaceHeader] !== undefined && req.headers[workspaceHeader] !== workspaceId) {
      return deny(409);
    }
    const headers = { [workspaceHeader]: workspaceId };
    for (const [key, value] of Object.entries(req.headers)) {
      if (key.startsWith("x-interviewall-") || ["accept", "content-type", "content-length"].includes(key)) {
        headers[key] = value;
      }
    }
    if (req.headers.origin) headers.origin = backend.origin;
    const upstream = request(backend, { method: req.method, path: req.url, headers }, reply => {
      for (const key of ["content-type", "content-length", workspaceHeader]) {
        if (reply.headers[key]) res.setHeader(key, reply.headers[key]);
      }
      res.writeHead(reply.statusCode);
      reply.on("error", () => res.destroy()).pipe(res);
    });
    upstream.on("error", () => res.headersSent ? res.destroy() : deny(502));
    res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  });
}

async function main() {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) throw new Error("Windows is required");
  const network = selectNetwork(networkInterfaces(), process.argv[2]);
  const target = await probeBackend(process.env.INTERVIEWALL_PORT || "4185").catch(() => {
    throw new Error("Start npm run serve first and check INTERVIEWALL_PORT");
  });
  const tls = createCertificate(network.host);
  const password = randomBytes(16).toString("base64url");
  const fingerprint = new X509Certificate(tls.cert).fingerprint256;
  const server = createBridge({ ...network, ...target, tls, password });
  const port = 4186;
  server.listen(port, network.host);
  await once(server, "listening");
  const url = "https://" + network.host + ":" + port + "/#/home";
  const note = join(process.env.LOCALAPPDATA, "InterviewAll-LAN.txt");
  const temporary = note + "." + randomBytes(8).toString("hex");
  try {
    writeFileSync(temporary, [url, "User: ia", "Password: " + password,
      "SHA-256: " + fingerprint, ""].join("\r\n"), { mode: 0o600, flag: "wx" });
    renameSync(temporary, note);
  } catch (error) {
    server.close();
    try { unlinkSync(temporary); } catch { /* No temporary file was created. */ }
    throw error;
  }
  console.log(url, "Credentials and fingerprint:", note);
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
