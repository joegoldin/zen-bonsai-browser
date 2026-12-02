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
    const twisty = parent.querySelector(".zen-tree-twisty");
    EventUtils.synthesizeMouseAtCenter(twisty, { type: "mousemove" });
    await TestUtils.waitForCondition(
      () => getComputedStyle(twisty).pointerEvents === "auto",
      "hover exposes the tinted parent's twisty"
    );
    EventUtils.synthesizeMouseAtCenter(twisty, {});
    Assert.ok(
      child.hasAttribute("zen-tree-hidden"),
      "twisty collapses tinted tree"
    );
    EventUtils.synthesizeMouseAtCenter(twisty, {});
    Assert.ok(
      !child.hasAttribute("zen-tree-hidden"),
      "twisty reopens tinted tree"
    );
    await SpecialPowers.pushPrefEnv({
      set: [
        ["zen.tab-tree.guide-opacity", "strong"],
        ["zen.tab-tree.rainbow", true],
        ["zen.tab-tree.vary-depth", true],
      ],
    });
    const fill = tab =>
      getComputedStyle(tab.querySelector(".tab-background"), "::after")
        .backgroundColor;
    await TestUtils.waitForCondition(
      () => tint() === "none" && fill(parent) !== fill(child),
      "rainbow replaces the icon and varies by depth"
    );
    for (const style of ["lines", "elbows", "rounded"]) {
      await SpecialPowers.pushPrefEnv({
        set: [["zen.tab-tree.guides", style]],
      });
      await TestUtils.waitForCondition(
        () => guide().borderInlineStartStyle === "solid",
        `${style} guide appears after the media query updates`
      );
      Assert.equal(guide().borderInlineStartStyle, "solid", style);
      Assert.equal(guide().opacity, "0.75", "guide opacity follows preference");
      Assert.equal(
        guide().borderBottomStyle,
        style === "lines" ? "none" : "solid"
      );
      Assert.equal(guide().borderEndStartRadius !== "0px", style === "rounded");
      await SpecialPowers.popPrefEnv();
      await TestUtils.waitForCondition(
        () => guide().borderInlineStartStyle === "none",
        "turning guides off removes the connector"
      );
    }
    await SpecialPowers.popPrefEnv();
    await TestUtils.waitForCondition(() => tint().includes("defaultFavicon"));
    gZenTabTree.detachTab(child);
    Assert.ok(!tint().includes("defaultFavicon"), "detached tab loses tint");
  } finally {
    await SpecialPowers.flushPrefEnv();
    await cleanupTabs(child, parent);
  }
});

add_task(async function test_tree_preferences() {
  const tab = BrowserTestUtils.addTab(gBrowser, "about:preferences#appearance");
  try {
    const initialized = BrowserTestUtils.waitForEvent(
      tab.linkedBrowser,
      "Initialized",
      true
    );
    gBrowser.selectedTab = tab;
    await initialized;
    const doc = tab.linkedBrowser.contentDocument;
    const group = await TestUtils.waitForCondition(
      () => doc.querySelector('setting-group[groupid="zenTabTree"]'),
      "tree controls on Appearance"
    );
    Assert.equal(
      group.previousElementSibling.getAttribute("groupid"),
      "appearance",
      "below Website appearance"
    );
    const picker = await TestUtils.waitForCondition(
      () => doc.getElementById("setting-control-zenTreeGuides")?.controlEl,
      "guide picker"
    );
    const toggle = await TestUtils.waitForCondition(
      () => doc.getElementById("setting-control-zenTreeColorize")?.controlEl,
      "color toggle"
    );
    Assert.equal(
      picker.querySelectorAll("moz-visual-picker-item").length,
      4,
      "four choices including off"
    );
    Assert.ok(
      picker.checkVisibility() && toggle.checkVisibility(),
      "both settings visible"
    );
    const rounded = doc.getElementById("zen-tree-guides-rounded");
    rounded.click();
    await TestUtils.waitForCondition(
      () => Services.prefs.getStringPref("zen.tab-tree.guides") === "rounded",
      "picker writes preference"
    );
    toggle.click();
    await TestUtils.waitForCondition(
      () => Services.prefs.getBoolPref("zen.tab-tree.colorize"),
      "toggle writes preference"
    );
  } finally {
    Services.prefs.clearUserPref("zen.tab-tree.guides");
    Services.prefs.clearUserPref("zen.tab-tree.colorize");
    await BrowserTestUtils.removeTab(tab);
  }
});
