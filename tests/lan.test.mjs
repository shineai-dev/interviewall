import { createServer } from "node:http";
import { request } from "node:https";
import { once } from "node:events";
import { BlockList } from "node:net";
import { randomBytes, X509Certificate } from "node:crypto";
import { expect, it } from "vitest";
import { selectNetwork, createBridge, createCertificate, probeBackend } from "../scripts/lan.mjs";

const nic = (address, bits) => [{ address, cidr: address + "/" + bits, family: "IPv4", internal: false }];

it("requires a private interface and limits access to its own subnet", () => {
  const adapters = { Ethernet: nic("192.168.7.4", 24), VPN: nic("172.20.0.5", 16) };
  const { host, allowed } = selectNetwork({ Ethernet: adapters.Ethernet });
  expect(host).toBe("192.168.7.4");
  expect(allowed.check("192.168.7.101")).toBe(true);
  expect(allowed.check("192.168.8.1")).toBe(false);
  expect(() => selectNetwork(adapters)).toThrow(/interface/);
  expect(selectNetwork(adapters, "VPN").host).toBe("172.20.0.5");
  expect(() => selectNetwork(adapters, "missing")).toThrow();
  for (const ip of ["0.0.0.0", "203.0.113.5", "127.0.0.1", "172.32.0.2", "169.254.1.2"]) {
    expect(() => selectNetwork({ bad: nic(ip, 24) })).toThrow();
  }
  expect(() => selectNetwork({ wide: nic("192.168.5.6", 8) })).toThrow();
});

it("rejects invalid backend ports instead of accepting arbitrary URLs", async () => {
  for (const port of ["0", "65536", "123@localhost", "1/path", "1.5"]) {
    await expect(probeBackend(port)).rejects.toThrow(/port/i);
  }
});

it.runIf(process.platform === "win32")("authenticates HTTPS and pins requests to the original workspace", async () => {
  const host = "127.0.0.1";
  const tls = createCertificate(host);
  expect(new X509Certificate(tls.cert).checkIP(host)).toBe(host);
  const seen = [];
  const local = createServer((req, res) => {
    seen.push(req.headers);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ app: "interviewall", workspaceId: "synthetic", protocolVersion: 1 }));
  });
  local.listen(0, host);
  await once(local, "listening");
  let bridge;
  try {
    const backend = await probeBackend(String(local.address().port));
    const allowed = new BlockList();
    const password = randomBytes(16).toString("hex");
    bridge = createBridge({ ...backend, tls, host, allowed, password });
    bridge.listen(0, host);
    await once(bridge, "listening");
    const port = bridge.address().port;
    const origin = "https://" + host + ":" + port;
    const authorization = "Basic " + Buffer.from("ia:" + password).toString("base64");
    const get = (headers = {}, method = "GET") => new Promise((resolve, reject) => {
      const req = request({ host, port, ca: tls.cert, path: "/api/health", method, headers, agent: false }, res => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    expect(await get({ authorization })).toBe(403);
    allowed.addAddress(host);
    expect(await get()).toBe(401);
    expect(await get({ authorization: "Basic invalid" })).toBe(401);
    expect(await get({ authorization, host: host + ":1" })).toBe(403);
    expect(await get({ authorization, origin: "https://other.example" })).toBe(403);
    expect(await get({ authorization, "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await get({ authorization }, "POST")).toBe(403);
    expect(await get({ authorization, "x-interviewall-workspace-id": "foreign" })).toBe(409);
    expect(seen).toHaveLength(1);
    expect(await get({ authorization })).toBe(200);
    expect(await get({ authorization, origin, "x-interviewall-request-id": "test", cookie: "test" }, "POST")).toBe(200);
    expect(seen.at(-1)).toMatchObject({
      "x-interviewall-workspace-id": "synthetic", "x-interviewall-request-id": "test",
      origin: "http://" + host + ":" + local.address().port
    });
    expect(seen.at(-1).authorization).toBeUndefined();
    expect(seen.at(-1).cookie).toBeUndefined();
  } finally {
    bridge?.close();
    local.close();
  }
}, 20000);
