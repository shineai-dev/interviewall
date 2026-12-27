import { expect, test } from "@playwright/test";
import { confirmRoundAction } from "./round-actions.js";

test("capture the guide in an isolated demo workspace", async ({page, request}, info) => {
  test.skip(process.env.INTERVIEWALL_GUIDE !== "1", "Opt-in documentation capture");
  test.setTimeout(120_000);
  page.setDefaultTimeout(10_000);
  await page.setViewportSize({width: 1440, height: 940});
  const button = (name:string) => page.getByRole("button",{name, exact:true});
  const tab = (name:string) => page.getByRole("tab",{name, exact:true});
  const shot = async (name:string) => {
    await page.mouse.move(0,0);
    await page.evaluate(async () => {await document.fonts.ready; window.scrollTo(0,0)});
    await expect(page.locator("body")).not.toContainText(/C:[\\/]|guide-dummy-key|@gmail\.com/i);
    await page.screenshot({path:info.outputPath(name+".png"), fullPage:true, animations:"disabled"});
  };
  const saved = await request.put("/api/settings/connections/e2e-api", {data:{
    apiKey:"guide-dummy-key",defaultModel:"demo",endpoint:"http://127.0.0.1:9/v1",kind:"api",models:["demo"],name:"演示连接"
  }});
  expect(saved.ok()).toBe(true);
  const asr = await request.post("/api/speech/connections",{data:{
    category:"asr", enabled:true, kind:"local", name:"本地 Whisper",
    local:{backend:"whisper_http",endpoint:"http://127.0.0.1:9/inference",language:"zh",timeoutMs:30000}
  }});
  expect(asr.ok()).toBe(true);
  await page.goto("/#/settings");
  await expect(page.getByRole("heading",{name:"转写与朗读"})).toBeVisible();
  await shot("settings");
  const resume = await request.post("/api/resumes",{data:{
    name:"稳定性工程师",markdown:"# 林舟\n\n## 求职目标\n高级 SRE 工程师\n\n## 项目经验\n### 交易系统容量治理\n- 负责交易系统可靠性与容量治理\n- 建立错误率、延迟和资源利用率看板\n- 组织大促前的回滚演练，维护值班手册",requestId:"guide-resume"
  }});
  expect(resume.status()).toBe(201);
  await page.goto("/#/resumes");
  await page.getByRole("button",{name:/稳定性工程师/}).first().click();
  await expect(page.getByLabel("简历 Markdown 正文")).toBeVisible();
  await shot("resume");
  await button("AI 优化").click();
  await button("开始生成优化草稿").click();
  await expect(page.getByLabel("优化后的简历 Markdown")).toHaveValue(/优化表述/);
  await expect(button("保存为新版本").last()).toBeEnabled();
  await shot("optimization");
  const draft = page.getByLabel("优化后的简历 Markdown");
  await draft.fill((await draft.inputValue()).replace("优化表述：负责交易系统的可靠性与容量治理。","推动季度容量评审。"));
  await draft.blur();
  await expect(page.getByText("草稿已自动保存。")).toBeVisible();
  await page.locator(".optimization-editor").getByRole("button",{name:"保存为新版本"}).press("Enter");
  await expect(page.locator(".optimization-editor")).toContainText("已保存为 v2。");
  await page.locator(".optimization-editor").getByRole("button",{name:"关闭"}).first().click();
  await expect(page.getByLabel("简历 Markdown 正文")).toHaveValue(/季度容量评审/);
  await shot("versions");
  await button("开始模拟").first().click();
  await page.getByLabel("目标岗位").fill("高级 SRE 工程师");
  await page.getByLabel("公司",{exact:true}).fill("星野科技");
  await page.getByLabel("职位描述").fill("负责交易平台的容量规划、可观测性建设和应急响应，推动跨团队故障复盘。");
  await shot("create");
  await button("开始面试").click();
  const answer = page.getByLabel("回答",{exact:true});
  await answer.fill("我叫林舟，主要负责交易系统的容量规划与故障处置。最近我和业务团队一起完成了大促前的回滚演练。");
  await shot("intro");
  await button("提交回答").click();
  const question = page.getByTestId("interview-question");
  await expect(question).toContainText("容量治理");
  await button("语音回答").click();
  await expect(button("开始录音")).toBeVisible();
  await shot("voice");
  await button("文字回答").click();
  await answer.fill("我会先看最近一次变更，再核对错误率和延迟。");
  await shot("interview");
  for (const [style,id] of [["手记","folio"],["声场","pulse"],["序列","linear"]] as const) {
    await button("外观风格").click();
    await page.getByRole("dialog",{name:"外观风格"}).getByRole("button",{name:style}).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme",id);
    if (id !== "linear") await shot(id);
  }
  await answer.press("Control+Enter");
  await expect(question).toContainText("验证结果");
  await answer.fill("我用恢复指标连续观察十分钟，并用回滚验证边界。");
  await shot("followup");
  await button("提交回答").click();
  await expect(question).toContainText("故障处置");
  await confirmRoundAction(page,"结束本轮");
  await expect(page.getByRole("region",{name:"本轮均分"})).toBeVisible();
  await shot("overview");
  await tab("逐题").click();
  await tab("容量治理").click();
  await expect(page.getByRole("article",{name:"容量治理"})).toContainText("最近一次变更");
  await button("生成逐条分析").click();
  await expect(page.getByText("主动排查变更").first()).toBeVisible();
  await shot("answer");
  await tab("回答打磨").click();
  await button("开始打磨").click();
  await expect(page.getByText("恢复指标观察多久？").first()).toBeVisible();
  await page.getByLabel("补充说明或修改要求").fill("对比错误率，连续观察十分钟");
  await button("发送补充/要求").click();
  await expect(page.getByLabel("打磨版本内容")).toHaveValue(/再观察十分钟确认恢复/);
  await shot("polish");
  await tab("单题重练").click();
  await page.getByRole("textbox",{name:"重练回答"}).fill("先检查变更，再验证容量。");
  await page.getByRole("button",{name:/提交评分/}).click();
  await expect(button("再练一次")).toBeVisible();
  await shot("practice");
  for (const [name,id] of [["补习计划","plan"],["操作","actions"]] as const) {
    await tab(name).click();
    await shot(id);
  }

  await button("开始新一轮").click();
  await expect(page.getByRole("checkbox",{name:"出题时参考以往回答和薄弱项"})).toBeVisible();
  await shot("next");
  await button("开始新一轮").click();
  await answer.fill("我负责交易系统的稳定性和容量规划。");
  await button("提交回答").click();
  await expect(question).toContainText("容量治理");
  await answer.fill("我会先看最近一次变更，再核对错误率和延迟。");
  await button("提交回答").click();
  await expect(question).toContainText("验证结果");
  await confirmRoundAction(page,"结束本轮");
  await expect(page.getByRole("region",{name:"本轮均分"})).toBeVisible();
  await page.goto("/#/interviews");
  await button("多轮对比").first().click();
  await expect(page.getByRole("columnheader",{name:"第 2 轮"})).toBeVisible();
  await shot("comparison");
  await tab("工作台").click();
  await expect(page.locator("main")).toContainText("高级 SRE 工程师");
  await shot("home");
  await page.route("**/api/diagnostics",route=>route.fulfill({json:{entries:[{
    id:1,startedAt:Date.now(),durationMs:630,category:"model",purpose:"question",
    provider:"api",connectionName:"演示连接",connectionId:"demo",model:"demo",
    sessionId:"demo-session",requestId:"demo-question",attempt:1,status:"success",
    httpStatus:200,errorCode:"",message:"",inputTokens:null,outputTokens:null
  }]}}));
  await page.goto("/#/diagnostics");
  await expect(page.getByText("演示连接",{exact:false}).first()).toBeVisible();
  await expect(page.getByRole("heading",{name:"调用诊断"}).first()).toBeVisible();
  await shot("diagnostics");
});
