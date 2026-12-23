import { expect, test } from "@playwright/test";

test("opens the dashboard, falls back to Linear and keeps the current route when choosing a style", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("interviewall.appearance", "pulse"));
  await page.goto("/");
  await expect(page).toHaveURL(/#\/home$/);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "linear");
  await expect(page.getByRole("tab", {name: "工作台"})).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", {name: "简历管理"}).click();
  await expect(page.getByRole("button", {name: "新建简历"})).toBeVisible();
  await page.getByRole("button", {name: "外观风格"}).click();
  const dialog = page.getByRole("dialog", {name: "外观风格"});
  await expect(dialog.getByRole("button", {name: /手记/})).toBeDisabled();
  await expect(dialog.getByRole("button", {name: /声场/})).toBeDisabled();
  await dialog.getByRole("button", {name: /序列/}).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/#\/resumes$/);
  expect(await page.evaluate(() => localStorage.getItem("interviewall.appearance"))).toBe("linear");
  await page.getByRole("tab", {name: "复盘报告"}).click();
  await expect(page).toHaveURL(/#\/reports$/);
  await page.getByRole("button", {name: "返回工作台"}).click();
  await expect(page).toHaveURL(/#\/home$/);
});
