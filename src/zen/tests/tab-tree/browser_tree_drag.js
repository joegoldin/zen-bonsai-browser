/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Verify the handleNestDrop contract directly, without synthesizing native
// drag pixels.
add_task(async function test_drop_quick_nests_single() {
  const parent = await addNormalTab();
  const dragged = await addNormalTab();

  const handled = gZenTabTree.handleNestDrop([dragged], parent);

  ok(handled, "nest drop handled");
  Assert.equal(gZenTabTree.getParent(dragged), parent, "dragged nested");

  await cleanupTabs(parent, dragged);
});

add_task(async function test_drop_quick_nests_multiselection() {
  const parent = await addNormalTab();
  const a = await addNormalTab();
  const b = await addNormalTab();

  gZenTabTree.handleNestDrop([a, b], parent);

  Assert.equal(gZenTabTree.getParent(a), parent, "a nested as direct child");
  Assert.equal(gZenTabTree.getParent(b), parent, "b nested as direct child");
  Assert.equal(gZenTabTree.getLevel(a), 1, "a level 1");
  Assert.equal(gZenTabTree.getLevel(b), 1, "b level 1");

  await cleanupTabs(parent, a, b);
});

add_task(async function test_indicator_tracks_nest_then_reorder() {
  const target = await addNormalTab();
  const dragged = await addNormalTab();
  const dnd = gBrowser.tabContainer.tabDragAndDrop;
  try {
    const rect = target.getBoundingClientRect();
    dragged._dragData = { movingTabsSet: new Set([dragged]) };
    const over = clientY =>
      dnd._handle_tabDragOverToSplit({
        target,
        clientX: rect.left + rect.width * 0.6,
        clientY,
        dataTransfer: {
          mozItemCount: 1,
          mozTypesAt: () => ["application/x-moz-tabbrowser-tab"],
          mozGetDataAt: () => dragged,
        },
      });
    dnd._placeDropIndicator({
      left: rect.left,
      width: rect.width,
      top: rect.top,
    });
    const indicator = gZenPinnedTabManager.dragIndicator;
    over(rect.top + rect.height / 2);
    Assert.ok(target.hasAttribute("zen-tree-nest-target"), "hover nests");
    Assert.lessOrEqual(
      Math.abs(indicator.getBoundingClientRect().top - rect.bottom),
      1,
      "nest line sits below target without adding two offsets"
    );
    over(rect.top + 1);
    Assert.ok(!target.hasAttribute("zen-tree-nest-target"), "edge reorders");
    Assert.lessOrEqual(
      Math.abs(indicator.getBoundingClientRect().top - rect.top),
      1,
      "no stale nest offset when reordering"
    );
  } finally {
    dnd._clearDragOverNest();
    dnd._clearDragOverReorder();
    gZenPinnedTabManager.removeTabContainersDragoverClass();
    delete dragged._dragData;
    await cleanupTabs(dragged, target);
  }
});
