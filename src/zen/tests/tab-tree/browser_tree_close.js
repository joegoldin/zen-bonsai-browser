/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_task(async function test_close_parent_promotes_children() {
  await SpecialPowers.pushPrefEnv({
    set: [["zen.tab-tree.close-parent-behavior", "promote"]],
  });
  const grand = await addNormalTab();
  const parent = await addNormalTab();
  const child = await addNormalTab();
  gZenTabTree.nestTab(parent, grand);
  gZenTabTree.nestTab(child, parent);

  BrowserTestUtils.removeTab(parent);
  await TestUtils.waitForCondition(() => !parent.isConnected);

  Assert.equal(
    gZenTabTree.getParent(child),
    grand,
    "child promoted to grandparent when parent closed"
  );

  await cleanupTabs(grand, child);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_close_parent_closes_subtree() {
  await SpecialPowers.pushPrefEnv({
    set: [["zen.tab-tree.close-parent-behavior", "close-subtree"]],
  });
  const parent = await addNormalTab();
  const child = await addNormalTab();
  gZenTabTree.nestTab(child, parent);

  BrowserTestUtils.removeTab(parent);
  await TestUtils.waitForCondition(() => child.closing || !child.isConnected);
  ok(true, "descendants closed with the parent");

  await cleanupTabs(parent, child);
  await SpecialPowers.popPrefEnv();
});

// A parent must drop its twisty once its last child is fully gone. The closing
// child lingers in gBrowser.tabs (keeping its parent pointer) during its close
// animation, so the refresh has to ignore closing tabs — otherwise the twisty
// stays visible after the child is removed and no further reindex runs.
add_task(async function test_parent_drops_twisty_when_last_child_closes() {
  await SpecialPowers.pushPrefEnv({
    set: [["zen.tab-tree.close-parent-behavior", "promote"]],
  });
  const parent = await addNormalTab();
  const child = await addNormalTab();
  gZenTabTree.nestTab(child, parent);

  Assert.ok(
    parent.hasAttribute("zen-tree-parent"),
    "parent shows the twisty while it has a child"
  );

  BrowserTestUtils.removeTab(child);
  await TestUtils.waitForCondition(() => !child.isConnected);

  await TestUtils.waitForCondition(
    () => !parent.hasAttribute("zen-tree-parent"),
    "parent drops the twisty once its last child is gone"
  );
  Assert.ok(
    !parent.querySelector(".zen-tree-twisty"),
    "the twisty element is removed from the parent"
  );

  await cleanupTabs(parent);
  await SpecialPowers.popPrefEnv();
});

// close-subtree recurses the whole branch, not just direct children.
add_task(async function test_close_subtree_closes_grandchildren() {
  await SpecialPowers.pushPrefEnv({
    set: [["zen.tab-tree.close-parent-behavior", "close-subtree"]],
  });
  const a = await addNormalTab();
  const b = await addNormalTab();
  const c = await addNormalTab();
  gZenTabTree.nestTab(b, a);
  gZenTabTree.nestTab(c, b);

  BrowserTestUtils.removeTab(a);
  await TestUtils.waitForCondition(
    () => (b.closing || !b.isConnected) && (c.closing || !c.isConnected),
    "both the child and grandchild close with the subtree"
  );
  ok(true, "grandchild closed with the subtree");

  await cleanupTabs(a, b, c);
  await SpecialPowers.popPrefEnv();
});

async function openTreeMenu(tab) {
  const menu = document.getElementById("tabContextMenu");
  const shown = BrowserTestUtils.waitForPopupEvent(menu, "shown");
  EventUtils.synthesizeMouseAtCenter(
    tab,
    { type: "contextmenu", button: 2 },
    window
  );
  await shown;
}

add_task(async function test_branch_context_commands() {
  const outside = await addNormalTab();
  const parent = await addNormalTab();
  const child = await addNormalTab();
  const leaf = await addNormalTab();
  const menu = document.getElementById("tabContextMenu");
  const closeId = "context_zen-close-tree";
  const unloadId = "context_zen-unload-tree";
  try {
    gBrowser.selectedTab = outside;
    gZenTabTree.nestTab(child, parent);
    gZenTabTree.nestTab(leaf, child);
    await openTreeMenu(leaf);
    Assert.ok(!document.getElementById(closeId), "leaf has no tree actions");
    const hidden = BrowserTestUtils.waitForPopupEvent(menu, "hidden");
    menu.hidePopup();
    await hidden;
    gZenTabTree.setCollapsed(parent, true);
    await openTreeMenu(parent);
    const unload = document.getElementById(unloadId);
    await TestUtils.waitForCondition(
      () => unload.label === "Unload Tree",
      "localized unload command"
    );
    Assert.ok(!unload.disabled, "Unload Tree is available");
    menu.activateItem(unload);
    await TestUtils.waitForCondition(
      () => [parent, child, leaf].every(t => !t.linkedPanel),
      "all three tabs unloaded"
    );
    Assert.ok(outside.linkedPanel, "unrelated tab remains loaded");
    Assert.equal(gZenTabTree.getParent(leaf), child, "unload preserves links");
    await openTreeMenu(parent);
    Assert.ok(
      document.getElementById(unloadId).disabled,
      "already unloaded tree"
    );
    const close = document.getElementById(closeId);
    await TestUtils.waitForCondition(
      () => close.label === "Close Tree",
      "localized close command"
    );
    menu.activateItem(close);
    await TestUtils.waitForCondition(
      () => [parent, child, leaf].every(t => !t.isConnected),
      "closed the collapsed branch"
    );
    Assert.ok(outside.isConnected, "unrelated tab remains open");
  } finally {
    menu.hidePopup();
    await cleanupTabs(leaf, child, parent, outside);
  }
});
