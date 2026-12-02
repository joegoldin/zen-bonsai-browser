// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(
  new URL("../../src/zen/tab-tree/ZenTabTree.mjs", import.meta.url),
  "utf8",
);
// The chrome-only base class handles startup. Exercise the real feature's
// initialization with that one import supplied by the test environment.
const importLine = /^import \{ nsZenDOMOperatedFeature \} from "[^"]+";\n/m;
assert.match(source, importLine);

for (const kind of ["normal", "private", "unsynced"]) {
  for (const preference of [true, false]) {
    test(`${kind} window honors tree preference ${preference}`, () => {
      const listeners = [];
      const window = {
        addEventListener: (event) => listeners.push(event),
      };
      runInNewContext(source.replace(importLine, ""), {
        nsZenDOMOperatedFeature: class {},
        Services: {
          prefs: {
            getBoolPref: (name) => {
              assert.equal(name, "zen.tab-tree.enabled");
              return preference;
            },
          },
        },
        gZenWorkspaces: { privateWindowOrDisabled: kind !== "normal" },
        window,
      });
      window.gZenTabTree.init();
      assert.equal(window.gZenTabTree.enabled, preference);
      if (preference) {
        assert.ok(listeners.includes("TabOpen"));
        assert.ok(listeners.includes("TabClose"));
        assert.ok(listeners.includes("SSTabRestored"));
      } else {
        assert.deepEqual(listeners, []);
      }
    });
  }
}

for (const kind of ["tab", "split"]) {
  test(`${kind} nodes from another window cannot join this tree`, () => {
    const window = {};
    const document = {};
    runInNewContext(source.replace(importLine, ""), {
      nsZenDOMOperatedFeature: class {},
      window,
      document,
      gBrowser: {
        isTab: (node) => node?.kind === "tab",
        isTabGroup: (node) => node?.kind === "split",
      },
    });
    const node = {
      kind,
      ownerDocument: document,
      pinned: false,
      group: null,
      hasAttribute: (name) => kind === "split" && name === "split-view-group",
    };
    assert.equal(window.gZenTabTree.isTreeEligible(node), true);
    node.ownerDocument = {};
    assert.equal(window.gZenTabTree.isTreeEligible(node), false);
  });
}

test("tints follow roots through reordering and children through reparenting", () => {
  const window = {};
  const tabs = [];
  runInNewContext(source.replace(importLine, ""), {
    nsZenDOMOperatedFeature: class {},
    window,
    gBrowser: { tabs, isTabGroup: () => false },
    Services: { prefs: { getIntPref: () => 14 } },
    CSS: { escape: (icon) => icon },
  });
  const tree = window.gZenTabTree;
  function tab(parent = null, site = "https://example.org") {
    const attrs = new Map([["image", "icon.png"]]);
    const style = new Map();
    const node = {
      id: `tab-${tabs.length}`,
      isConnected: true,
      linkedBrowser: { currentURI: { prePath: site } },
      _zenTreeParent: parent,
      hasAttribute: (name) => attrs.has(name),
      getAttribute: (name) => attrs.get(name),
      setAttribute: (name, value) => attrs.set(name, value),
      removeAttribute: (name) => attrs.delete(name),
      toggleAttribute: (name, value) =>
        value ? attrs.set(name, "") : attrs.delete(name),
      querySelector: () => (parent ? null : { remove() {} }),
      style: {
        setProperty: (name, value) => style.set(name, value),
        removeProperty: (name) => style.delete(name),
      },
      tint: (name) => style.get(`--zen-tree-${name}`),
    };
    tabs.push(node);
    return node;
  }
  const a = tab();
  const child = tab(a);
  const b = tab();
  tab(b);
  const c = tab(null, "https://example.net");
  tab(c);
  for (const root of [a, b, c]) tree.reindex(root);
  const hue = b.tint("hue");
  assert.notEqual(hue, a.tint("hue"));
  assert.equal(a.tint("variation"), "0");
  assert.equal(b.tint("variation"), "38");
  assert.equal(c.tint("variation"), "0");
  assert.equal(child.tint("hue"), a.tint("hue"));
  assert.notEqual(child.tint("depth"), a.tint("depth"));
  tabs.reverse();
  tree.reindex(b);
  assert.equal(b.tint("hue"), hue);
  assert.equal(b.tint("variation"), "38");
  child._zenTreeParent = tabs.find((node) => node._zenTreeParent === b);
  child._zenTreeParent.querySelector = () => ({ remove() {} });
  tree.reindex(b);
  assert.equal(child.tint("hue"), hue);
  assert.equal(child.tint("depth"), "34");
  child._zenTreeParent = null;
  tree.reindex(child);
  assert.equal(child.tint("hue"), undefined);
  assert.equal(child.tint("icon"), undefined);
});
