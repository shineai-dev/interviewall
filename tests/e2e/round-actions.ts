import { expect, type Page } from "@playwright/test";

export type RoundNavigationAction = "跳过本题" | "结束本轮";

export async function confirmRoundAction(
  page: Page,
  action: RoundNavigationAction
): Promise<void> {
  await page.getByRole("button", { name: action, exact: true }).click();
  await page
    .getByRole("group", { name: `${action}确认` })
    .getByRole("button", { name: `确认${action}` })
    .click();
}

export async function confirmRoundActionTwice(
  page: Page,
  action: RoundNavigationAction
): Promise<void> {
  await page.getByRole("button", { name: action, exact: true }).click();
  await page
    .getByRole("group", { name: `${action}确认` })
    .getByRole("button", { name: `确认${action}` })
    .evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
}
