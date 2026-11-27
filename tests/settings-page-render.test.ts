import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SettingsPage } from "../apps/web/src/settings/SettingsPage.js";

describe("SettingsPage", () => {
  it("includes speech settings without the redundant interview link", () => {
    const markup = renderToStaticMarkup(createElement(SettingsPage, {}));

    expect(markup).toContain("转写与朗读");
    expect(markup).not.toContain("查看面试");
  });
});
