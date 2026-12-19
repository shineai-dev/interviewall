import { createServer } from "node:http";
import { expect, test } from "@playwright/test";

test("discovers a local client without saving it, then traces an API billing failure", async ({ page, request }) => {
  const upstream = createServer((_, response) => {
    response.writeHead(402, {"Content-Type":"application/json"});
    response.end(JSON.stringify({error:{message:"never-show-this"}}));
  });
  await new Promise<void>(done => upstream.listen(0,"127.0.0.1",done));
  try {
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("missing fixture port");
    const settings = await (await request.get("/api/settings")).json();
    await page.route("**/api/settings/provider-probe",async route => {
      if (route.request().postDataJSON().kind !== "dsh") return route.continue();
      await route.fulfill({json:{valid:true,models:[{id:"test-agent-option"}],message:"ok"}});
    });
    await page.goto("/#/settings");
    await page.getByRole("button",{name:/使用 DeepSeek Harness/}).click();
    await expect(page.getByLabel("连接类型")).toHaveValue("dsh");
    await expect(page.getByLabel("模型").locator('option[value="test-agent-option"]')).toHaveCount(1);
    expect(await (await request.get("/api/settings")).json()).toEqual(settings);
    const probe = await request.post("/api/settings/provider-probe", {
      data:{kind:"api",endpoint:"http://127.0.0.1:"+address.port+"/v1",apiKey:"never-log-key"}
    });
    expect((await probe.json()).message).toContain("余额");
    const logs = await (await request.get("/api/diagnostics")).json();
    expect(logs.entries[0]).toMatchObject({httpStatus:402,status:"failed",purpose:"models"});
    expect(JSON.stringify(logs)).not.toMatch(/never-show-this|never-log-key/);
    await page.goto("/#/diagnostics");
    await page.getByRole("button", {name:/查看调用详情.*读取模型列表/}).first().click();
    await expect(page.getByRole("complementary",{name:"调用详情"}).getByText(/余额/).first()).toBeVisible();
    const clear = await request.delete("/api/diagnostics");
    expect(await clear.json()).toEqual({entries:[]});
    expect(await (await request.get("/api/diagnostics")).json()).toEqual({entries:[]});
  } finally {
    upstream.closeAllConnections();
    upstream.close();
  }
});
