import assert from "node:assert/strict";
import { test } from "node:test";
import { app, functionBody, production, read, rust } from "../../../scripts/lib/gpui-source.mjs";

const bodyOf = (path, name) => functionBody(production(read(`${app}/${path}`)), name) ?? assert.fail(`${path} has no function ${name}: name the one that does its work now`);

test("the Dock icon is only drawn after asking whether a sidebar slides", () => {
  const dock = `${app}/app_icon_choice/macos.rs`;
  const setters = rust(app).filter((path) => /\bsetApplicationIconImage\b/.test(production(read(path))));
  assert.deepEqual(setters, [dock], "drawing the Dock icon takes two to three frames, so only set_app_icon does it");
  const draws = bodyOf("app_icon_choice/macos.rs", "draw_dock");
  assert.match(draws, /let show = move \|\| match pixels \{\s*Some\(pixels\) => set_app_icon\(Some\(&icon_image\(&pixels, DOCK_ICON_POINTS\)\)\)[\s\S]*DOCK_DRAWS\.draw_once_still\(draw, Duration::ZERO, on_main_later, sliding, show\)/, "at 512 points AppKit first scales the icon up to 1024 pixels, which makes drawing it about four times slower");
  const code = production(read(dock));
  assert.equal([...code.matchAll(/(?<!fn )\bset_app_icon\(/g)].length, 3, "draw_dock and show_untinted are the only callers");
  assert.equal([...code.matchAll(/(?<!fn )\bshow_untinted\(/g)].length, 2, "a waiting draw, or no thread to draw on");
  assert.doesNotMatch(bodyOf("app_icon_choice/macos.rs", "show"), /set_app_icon\(|show_untinted\(/, "a shortcut starts its slide after the pump that asks for the icon, so the look happens on a later turn");
});

test("the menu bar and the Dock icon wait for the same slides", () => {
  assert.match(bodyOf("shell/menu.rs", "menu_waits_for_pager"), /if !slides_on_screen\(&self\.coordinator, state\)/);
  assert.match(bodyOf("app_icon_theme.rs", "sync_app_icon_theme"), /slides_on_screen\(&app, &app\.store\.snapshot\(\)\)[\s\S]*sync_theme\(self\.app_icon_theme_seed\(\), sliding\)/);
  const choice = "app_icon_choice/macos.rs";
  assert.match(bodyOf(choice, "apply"), /^\W*show\(id, \|\| false\);/, "an icon picked in Settings never waits");
});
