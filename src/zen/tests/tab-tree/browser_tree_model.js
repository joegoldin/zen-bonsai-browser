/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_task(async function test_eligibility_and_level() {
  const a = await addNormalTab();
  const b = await addNormalTab();

  ok(gZenTabTree.isTreeEligible(a), "normal tab is tree-eligible");
  Assert.equal(gZenTabTree.getLevel(a), 0, "root tab is level 0");
  Assert.deepEqual(gZenTabTree.getChildren(a), [], "no children initially");

  // Manually wire a parent pointer to exercise level/children derivation.
  b._zenTreeParent = a;
  gZenTabTree.reindex(a);

  Assert.equal(gZenTabTree.getLevel(b), 1, "child tab is level 1");
  Assert.deepEqual(gZenTabTree.getChildren(a), [b], "a has child b");
  Assert.deepEqual(gZenTabTree.getDescendants(a), [b], "a has descendant b");
  // Indent tracks the configurable step pref, so derive the expectation from it
  // rather than hardcoding a value that can drift from the default.
  const step = Services.prefs.getIntPref("zen.tab-tree.indent", 20);
  Assert.equal(
    b.style.getPropertyValue("--zen-folder-indent"),
    `${step}px`,
    `child indent is one level (${step}px)`
  );

  b._zenTreeParent = null;
  await cleanupTabs(a, b);
});

add_task(async function test_tree_appearance() {
  const parent = await addNormalTab();
  const child = await addNormalTab();
  try {
    parent.setAttribute(
      "image",
      "chrome://global/skin/icons/defaultFavicon.svg"
    );
    gZenTabTree.nestTab(child, parent);
    const background = child.querySelector(".tab-background");
    const tint = () => getComputedStyle(background, "::after").backgroundImage;
    const guide = () => getComputedStyle(child, "::before");
    Assert.equal(Services.prefs.getStringPref("zen.tab-tree.guides"), "off");
    Assert.ok(!Services.prefs.getBoolPref("zen.tab-tree.colorize"));
    Assert.ok(!tint().includes("defaultFavicon"), "no default tint");
    await SpecialPowers.pushPrefEnv({ set: [["zen.tab-tree.colorize", true]] });
    await TestUtils.waitForCondition(
      () => tint().includes("defaultFavicon"),
      "child uses the root icon"
    );
    for (const style of ["lines", "elbows", "rounded"]) {
      await SpecialPowers.pushPrefEnv({
        set: [["zen.tab-tree.guides", style]],
      });
      Assert.equal(guide().borderInlineStartStyle, "solid", style);
      Assert.equal(
        guide().borderBottomStyle,
        style === "lines" ? "none" : "solid"
      );
      Assert.equal(guide().borderEndStartRadius !== "0px", style === "rounded");
      await SpecialPowers.popPrefEnv();
    }
    gZenTabTree.detachTab(child);
    Assert.ok(!tint().includes("defaultFavicon"), "detached tab loses tint");
  } finally {
    await SpecialPowers.flushPrefEnv();
    await cleanupTabs(child, parent);
  }
});
