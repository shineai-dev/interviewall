import { confirmRoundAction } from "./round-actions.js";
import { expect, test, type Page } from "@playwright/test";

async function choose(page:Page, name:string) {
  await page.getByRole("button", {name:"外观风格"}).click();
  const dialog = page.getByRole("dialog", {name:"外观风格"});
  await dialog.getByRole("button", {name}).click();
  await expect(dialog).toBeHidden();
}

test("falls back to Linear, changes appearance in place and remembers each style", async ({page}) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("interviewall.appearance")) localStorage.setItem("interviewall.appearance", "unknown");
  });
  await page.goto("/");
  await expect(page).toHaveURL(/#\/home$/);
  await expect(page.locator("html")).toHaveAttribute("data-theme","linear");
  await expect(page.getByRole("tab", {name:"工作台"})).toHaveAttribute("aria-selected","true");
  await page.getByRole("tab",{name:"简历管理"}).click();
  await page.getByRole("button",{name:"新建简历"}).click();
  const editor = page.locator("textarea:visible").first();
  await editor.fill("未保存的简历内容");
  const path = page.url();
  for (const [style,id] of [["手记","folio"],["声场","pulse"],["序列","linear"]]) {
    await choose(page,style);
    await expect(page.locator("html")).toHaveAttribute("data-theme",id);
    await expect(editor).toHaveValue("未保存的简历内容");
    expect(page.url()).toBe(path);
    expect(await page.evaluate(()=>localStorage.getItem("interviewall.appearance"))).toBe(id);
  }
  await page.goto("/");
  for (const [name,id] of [["手记","folio"],["声场","pulse"]]) {
    await choose(page,name);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme",id);
    await expect(page.getByRole("tablist",{name:"工作台"})).toHaveAttribute("aria-orientation","horizontal");
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({width,height:850});
      await expect(page.getByRole("button",{name:"外观风格"})).toBeInViewport();
      await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
    }
    await page.getByRole("tab",{name:"复盘报告"}).click();
    await expect(page).toHaveURL(/#\/reports$/);
    await page.getByRole("button",{name:"返回工作台"}).click();
    await expect(page).toHaveURL(/#\/home$/);
  }
});

test("switches live interview and review layouts without losing the answer", async ({page,request},testInfo)=>{
  const result = await request.put("/api/settings/connections/appearance-test", {data:{
    apiKey:"test-key",defaultModel:"demo",endpoint:"http://127.0.0.1:9/v1",kind:"api",models:["demo"],name:"演示连接"
  }});
  expect(result.ok()).toBe(true);
  try {
    await request.post("/api/resumes",{data:{name:"SRE 工程师",markdown:"# 林舟\n- 容量规划与故障处置",requestId:"theme-resume"}});
    await page.goto("/#/resumes");
    await page.getByRole("button",{name:"开始模拟"}).first().click();
    await page.getByLabel("目标岗位").fill("高级 SRE 工程师");
    await page.getByRole("button",{name:"开始面试"}).click();
    const answer = page.getByLabel("回答",{exact:true});
    await answer.fill("我主要负责容量规划与故障处置。");
    await page.getByRole("button",{name:"提交回答"}).click();
    await expect(page.getByTestId("interview-question")).toContainText("容量治理");
    const draft = "我会先看最近一次变更，再核对错误率和延迟。";
    await answer.fill(draft);
    for (const name of ["手记","声场"]) {
      await choose(page,name);
      await expect(answer).toHaveValue(draft);
      await page.screenshot({path:testInfo.outputPath(name+"-interview.png"),fullPage:true,animations:"disabled"});
      await expect(page.locator(".answer-action-bar__submit button span")).toHaveCSS("color",
        await page.locator(".answer-action-bar__submit button").evaluate(el=>getComputedStyle(el).color));
      if (name === "声场") {
        const wave = await page.locator(".round-stage-wave").boundingBox();
        const question = await page.getByTestId("interview-question").boundingBox();
        expect(wave!.y + wave!.height).toBeLessThanOrEqual(question!.y + 1);
      }
      await expect(page.getByTestId("interview-question")).toBeVisible();
      await expect(page.getByRole("button",{name:"提交回答"})).toBeEnabled();
      await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
    }
    await answer.press("Control+Enter");
    await expect(page.getByTestId("interview-question")).toContainText("验证结果");
    await confirmRoundAction(page,"结束本轮");
    await expect(page.getByRole("tab",{name:"总览"})).toBeVisible();
    await expect(page.locator(".score-columns")).toBeVisible();
    for(const name of ["手记","声场"]){
      await choose(page,name);
      await expect(page.getByRole("heading",{name:"本轮复盘"})).toBeVisible();
      await page.getByRole("tab",{name:"逐题"}).click();
      await page.getByRole("tab",{name:"容量治理"}).click();
      await expect(page.getByRole("article",{name:"容量治理"})).toContainText(draft);
      await page.getByRole("tab",{name:"总览"}).click();
    }
    await page.getByRole("tab",{name:"工作台"}).click();
    for(const name of ["手记","声场"]){
      await choose(page,name);
      await expect(page.getByRole("button",{name:"新建面试"}).first()).toBeVisible();
      await expect(page.locator("main")).toContainText("高级 SRE 工程师");
      await page.screenshot({path:testInfo.outputPath(name+"-home.png"),fullPage:true,animations:"disabled"});
      if (name==="手记") {
        await page.getByRole("button",{name:"开始下一轮"}).click();
        await expect(page.getByRole("tab",{name:"操作"})).toHaveAttribute("aria-selected","true");
        await expect(page.getByRole("button",{name:"开始新一轮"})).toBeVisible();
        await page.getByRole("tab",{name:"工作台"}).click();
      }
    }
  } finally {
    await request.delete("/api/settings/connections/appearance-test");
  }
});
