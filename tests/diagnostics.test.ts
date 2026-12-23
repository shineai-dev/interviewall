import { MemoryCredentialVault, openProviderSettings, ProviderGateway } from "../apps/service/src/providers.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import { migrateDatabase } from "../apps/service/src/schema.js";
import { CallLog, describeFailure } from "../apps/service/src/diagnostics.js";
import { ModelDeadlineError, REPORT_TIMEOUT_MS } from "../apps/service/src/model-deadlines.js";
import { transcribeCloud } from "../apps/service/src/cloud-speech.js";
import { completeApi } from "../apps/service/src/passage-api.js";

afterEach(() => vi.unstubAllGlobals());

test.each([
  [401, "AUTHENTICATION", "鉴权"],
  [403, "AUTHENTICATION", "权限"],
  [404, "NOT_FOUND", "模型"],
  [429, "RATE_LIMIT", "配额"],
  [503, "SERVER", "稍后重试"],
  [504, "TIMEOUT", "超时"]
] as const)("explains HTTP %i without copying upstream messages", (status, code, hint) => {
  const cause = Object.assign(new Error("private response"), { status });
  const issue = describeFailure(new Error("MODEL_UPSTREAM", { cause }));
  expect(issue).toMatchObject({ errorCode: code, httpStatus: status });
  expect(issue.message).toContain(hint);
  expect(issue.message).not.toContain("private");
});

test("a rejected model output corrects only the matching diagnostic, retaining usage", () => {
  const db = new DatabaseSync(":memory:");
  migrateDatabase(db, 1);
  const log = new CallLog(db);
  for (const requestId of ["generation:1", "generation:2"]) {
    const call = log.start({ category: "model", purpose: "question", requestId });
    call.usage(42, 13);
    call.finish();
  }
  log.rejectOutput("generation:2", new Error("MODEL_TOPIC_MISMATCH"));
  expect(log.list()).toMatchObject([
    {status: "failed", errorCode: "TOPIC_MISMATCH", inputTokens: 42, outputTokens: 13},
    {status: "success", requestId: "generation:1"}
  ]);
  db.close();
});

test("distinguishes the local report deadline from an upstream timeout", () => {
  const local = describeFailure(new ModelDeadlineError(REPORT_TIMEOUT_MS));
  expect(local).toMatchObject({ errorCode: "TIMEOUT", httpStatus: null });
  expect(local.message).toContain("本地 300 秒");
  const upstream = describeFailure(Object.assign(new Error(), { status: 504 }));
  expect(upstream.message).not.toContain("本地");
});

test("cancellation, partial usage and missing usage remain distinct", () => {
  const db = new DatabaseSync(":memory:");
  migrateDatabase(db, 1);
  const log = new CallLog(db);
  const call = log.start({ category: "model", purpose: "intro", requestId: "test" });
  call.usage(0, -1);
  call.finish(new Error("MODEL_CANCELLED"));
  expect(log.list()[0]).toMatchObject({
    status: "cancelled",
    inputTokens: 0,
    outputTokens: null,
    errorCode: "CANCELLED"
  });
  db.close();
});

test("diagnostics bound retention, redact errors and clear", () => {
  const db = new DatabaseSync(":memory:");
  migrateDatabase(db, 1);
  const log = new CallLog(db);
  for(let i=0;i<501;i++) {
    const call = log.start({category:"model", purpose:"plan", requestId:String(i)});
    call.finish(new Error("secret résumé Bearer sk-123456789"));
  }
  const rows = log.list();
  expect(rows).toHaveLength(500);
  expect(rows[0]).toMatchObject({status:"failed",requestId:"500",inputTokens:null});
  expect(JSON.stringify(rows)).not.toContain("secret");
  log.clear();
  expect(log.list()).toEqual([]);
  db.close();
});
test("Google 402 is actionable, safe, recoverable by fallback", async () => {
  vi.stubGlobal("fetch", async () => Response.json({error:{message:"Your prepayment credits are depleted. secret"}},{status:402}));
  await expect(transcribeCloud("google",{apiKey:"synthetic"},Buffer.from("sample"),"audio/wav",new AbortController().signal))
    .rejects.toMatchObject({message:expect.stringMatching(/余额.*402/), terminal:false,statusCode:402});
  const issue = describeFailure(new Error("secret", {cause:Object.assign(new Error("private"),{status:402})}));
  expect(issue.message).toContain("余额");
  expect(issue.message).not.toContain("secret");
});
test.each(["json","sse"])("captures only reported usage from %s", async mode=>{
  const payload = {choices:[{message:{content:"ok"},delta:{content:"ok"}}], usage:{prompt_tokens:11,completion_tokens:7}};
  vi.stubGlobal("fetch",async()=> mode==="json"?Response.json(payload):new Response("data: "+JSON.stringify(payload)+"\n\ndata: [DONE]\n\n"));
  const usage = vi.fn();
  await completeApi({endpoint:"https://test.invalid",model:"demo",messages:[{role:"user",content:"private"}],signal:new AbortController().signal,onUsage:usage});
  expect(usage).toHaveBeenCalledWith(11,7);
});

test("logs connection checks, billing failures and retry usage without request bodies", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ia-diagnostics-"));
  const db = new DatabaseSync(":memory:");
  migrateDatabase(db,1);
  const log = new CallLog(db);
  const settings = await openProviderSettings({dataDir, vault:new MemoryCredentialVault()});
  await settings.saveConnection("demo", {kind:"api",endpoint:"https://test.invalid/v1",
    apiKey:"never-log-this",name:"Demo",defaultModel:"fixture",models:["fixture"]});
  const gateway = new ProviderGateway({dataDir,settings,log});
  const request = {route:{connectionId:"demo",model:"fixture"},purpose:"intro" as const,
    conversationId:"session",requestId:"job:2",messages:[{role:"user" as const,content:"never-log-this"}]};
  try {
    vi.stubGlobal("fetch",async()=>Response.json({error:{message:"never-log-this"}},{status:402}));
    expect((await gateway.checkConnection("demo","fixture")).message).toContain("余额");
    expect(log.list()[0]).toMatchObject({purpose:"models",httpStatus:402,status:"failed"});
    await expect(gateway.complete(request,new AbortController().signal)).rejects.toThrow();
    expect(log.list()[0]).toMatchObject({attempt:2,httpStatus:402,provider:"api",model:"fixture",errorCode:"BILLING"});
    vi.stubGlobal("fetch",async()=>Response.json({choices:[{message:{content:"never-log-this"}}],
      usage:{prompt_tokens:3,completion_tokens:8}}));
    await gateway.complete({...request,requestId:"job:3"},new AbortController().signal);
    expect(log.list()[0]).toMatchObject({status:"success",inputTokens:3,outputTokens:8,attempt:3});
    expect(JSON.stringify(log.list())).not.toContain("never-log-this");
  } finally {
    await gateway.close();
    db.close();
    await rm(dataDir,{recursive:true,force:true});
  }
});
