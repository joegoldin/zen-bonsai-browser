/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ContextualIdentityService } from "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs";
import { JSONFile } from "resource://gre/modules/JSONFile.sys.mjs";
import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const lazy = {};

// Routes seeded from configuration (an enterprise policy, a declarative
// dotfiles setup, …). The pref holds a JSON array of route definitions; see
// getManagedRoutes() for the accepted shape. It is a live-updating getter so a
// changed pref is picked up without a restart.
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "managedRoutesJSON",
  "zen.space-routing.managed-routes",
  ""
);

const VALID_MATCH_TYPES = ["contains", "equal-to", "regex"];

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  ZenLittleWindow:
    "resource:///modules/zen/littlewindow/ZenLittleWindow.sys.mjs",
});

const MOST_RECENT_SPACE_ROUTE = "most-recent-space";
const LITTLE_WINDOW_ROUTE = "little-window";

class nsZenSpaceRoutingManager {
  #file = null;
  #loaded = null;
  #saveFilename = "zen-space-routing.jsonlz4";
  // Memoized parse of the managed-routes pref. Re-parsed only when the raw pref
  // string changes, so routeUri() can consult it per tab without re-parsing.
  #managedRoutesRaw = null;
  #managedRoutes = [];

  static SKIP_TYPE = {
    NONE: "none",
    SKIPPED_TAB: "skipped_tab",
    RESTORED_TAB: "restored_tab",
  };

  constructor() {
    this.#loaded = this.#readFromDisk();
  }

  /**
   * Auto invoked for every window on delayed startup
   *
   * @param {nsIDOMWindow} window - The browser window that just started up
   */
  onDelayedBrowserStartup(window) {
    const element = window.MozXULElement.parseXULToFragment(`
        <menuseparator/>
        <menuitem id="context_zen-add-domain-to-routing"
                  data-l10n-id="tab-context-zen-add-domain-to-sr"
                  data-l10n-args='{"tabCount": 1}'/>
      `);
    window.document.getElementById("context_undoCloseTab").after(element);

    window.document
      .getElementById("context_zen-add-domain-to-routing")
      .addEventListener("command", this.#onAddSelectedToRouting.bind(this));
    window.document
      .getElementById("tabContextMenu")
      .addEventListener(
        "popupshowing",
        this.#updateTabCloseCountState.bind(this)
      );

    this.#initReopenInContainerItems(window);
  }

  /**
   * Lifts the tab context menu's "Open in New Container Tab" choices to the
   * top level as "Reopen in <container>" items right below "Bookmark Tab",
   * since a container is what binds a tab to its Space. Unlike the stock
   * submenu, reopening closes the original tab. The rest of that
   * submenu (no container, add/manage containers) moves into "Move Tab", and
   * the stock submenu is hidden.
   *
   * @param {nsIDOMWindow} window - The browser window that just started up
   */
  #initReopenInContainerItems(window) {
    window.MozXULElement.insertFTLIfNeeded(
      "toolkit/global/contextual-identity.ftl"
    );
    const menu = window.document.getElementById("tabContextMenu");
    // Registered after TabContextMenu's own popupshowing listener (added at
    // window init), so it runs once the stock submenu's visibility is decided.
    menu.addEventListener("popupshowing", event => {
      if (event.target.id == "tabContextMenu") {
        this.#updateReopenInContainerItems(window);
      }
    });
    // Items in the Move Tab submenu bubble up to the context menu too.
    menu.addEventListener("command", event => {
      const item = event.target;
      if (
        item.classList.contains("zen-reopen-container-item") &&
        item.hasAttribute("data-usercontextid")
      ) {
        this.#reopenInContainer(window, event);
      }
    });
  }

  /**
   * Reopens the context tabs in the chosen container, then closes each
   * original. "Move to" already relocates a tab within its container; the
   * point of reopening is to end up with the tab in the target container only.
   *
   * TabContextMenu.reopenInContainer() silently skips a tab it cannot reopen
   * (a lazy tab whose principal does not deserialize), so it is handed one tab
   * at a time and an original is only closed once its replacement opened.
   *
   * @param {nsIDOMWindow} window - The owning browser window
   * @param {Event} event - The command event from the chosen menuitem
   */
  #reopenInContainer(window, event) {
    const { gBrowser, TabContextMenu } = window;
    const contextTabs = TabContextMenu.contextTabs;
    const reopenedTabs = [];
    try {
      for (const tab of contextTabs) {
        // On the window, since Zen keeps tabs (essentials, spaces) outside
        // gBrowser.tabContainer; TabOpen bubbles up to it either way.
        let opened = false;
        const onTabOpen = () => (opened = true);
        window.addEventListener("TabOpen", onTabOpen);
        TabContextMenu.contextTabs = [tab];
        try {
          TabContextMenu.reopenInContainer(event);
        } finally {
          window.removeEventListener("TabOpen", onTabOpen);
        }
        if (opened) {
          reopenedTabs.push(tab);
        }
      }
    } finally {
      TabContextMenu.contextTabs = contextTabs;
    }
    gBrowser.removeTabs(reopenedTabs);
  }

  /**
   * Rebuilds the container items for the tab the context menu opened on.
   *
   * @param {nsIDOMWindow} window - The owning browser window
   */
  #updateReopenInContainerItems(window) {
    const { document, TabContextMenu } = window;
    for (const item of document.querySelectorAll(
      ".zen-reopen-container-item"
    )) {
      item.remove();
    }

    const stockMenu = document.getElementById("context_reopenInContainer");
    // TabContextMenu.updateContextMenu() already hid it when containers do not
    // apply (the pref is off, or this is a private window).
    if (stockMenu.hidden) {
      return;
    }
    stockMenu.hidden = true;

    const contextTab = TabContextMenu.contextTab;
    const currentUserContextId = parseInt(
      contextTab.getAttribute("usercontextid") || "0"
    );
    const createItem = (l10nId, args) => {
      const item = document.createXULElement("menuitem");
      item.classList.add("zen-reopen-container-item");
      document.l10n.setAttributes(item, l10nId, args);
      return item;
    };
    const createSeparator = () => {
      const separator = document.createXULElement("menuseparator");
      separator.classList.add("zen-reopen-container-item");
      return separator;
    };

    const reopenItems = ContextualIdentityService.getPublicIdentities()
      .filter(identity => identity.userContextId != currentUserContextId)
      .map(identity => {
        const item = createItem("tab-context-zen-reopen-in-container", {
          container: ContextualIdentityService.getUserContextLabel(
            identity.userContextId
          ),
        });
        item.setAttribute("data-usercontextid", identity.userContextId);
        item.classList.add(
          "menuitem-iconic",
          `identity-color-${identity.color}`,
          `identity-icon-${identity.icon}`
        );
        item.disabled = contextTab.hidden;
        return item;
      });
    document.getElementById("context_bookmarkTab").after(...reopenItems);

    const moveItems = [createSeparator()];
    if (currentUserContextId) {
      const noContainer = createItem(
        "tab-context-zen-reopen-without-container"
      );
      noContainer.setAttribute("data-usercontextid", "0");
      noContainer.disabled = contextTab.hidden;
      moveItems.push(noContainer);
    }
    const addContainer = createItem("user-context-add-container");
    addContainer.addEventListener("command", () =>
      window.ContainerCreationPanel.open(window, "tab_context_menu")
    );
    const manageContainers = createItem("user-context-manage-containers");
    manageContainers.addEventListener("command", () =>
      window.openPreferences("paneContainers", {
        urlParams: { entrypoint: "tab_context_menu" },
      })
    );
    moveItems.push(addContainer, manageContainers);
    document.getElementById("moveTabOptionsMenu").append(...moveItems);
  }

  /**
   * Updates the "context_zen-add-domain-to-routing" command
   * to reflect the number of selected tabs, when applicable.
   *
   * @param {Event} event - The event param
   */
  #updateTabCloseCountState(event) {
    const window = event.target.documentGlobal;
    window.document.l10n.setArgs(
      window.document.getElementById("context_zen-add-domain-to-routing"),
      { tabCount: window.gBrowser.selectedTabs.length }
    );
  }

  /**
   * Callback for whenever the menuitem command is ran
   *
   * @param {Event} event - The event parameter
   */
  #onAddSelectedToRouting(event) {
    const window = event.target.documentGlobal;
    const tabs = window.TabContextMenu.contextTab.multiselected
      ? window.gBrowser.selectedTabs
      : [window.TabContextMenu.contextTab];
    this.addRouteForSelected(tabs, window);
  }

  /**
   * Callback that will be executed from tabbrowser.js
   * This method can be used to stop the tab from being created.
   *
   * @param {string} uriString - The URI as a string
   * @param {object} options - The tab creation options
   * @param {Window} win - The window which the tab will be added to
   * @returns {object} Returns an object with { shouldEarlyExit, userContextId, isRouteFound, targetRoute, targetWorkspaceName }
   */
  onBeforeAddTab(uriString, options, win) {
    let userContextId = null;
    let isRouteFound = false;
    let targetRoute = null;
    let targetWorkspaceName = null;

    if (
      this.#shouldSkipProcessing(options, win) !=
      nsZenSpaceRoutingManager.SKIP_TYPE.NONE
    ) {
      return {
        shouldEarlyExit: false,
        userContextId,
        isRouteFound,
        targetRoute,
        targetWorkspaceName,
      };
    }

    // An explicit container choice (e.g. "Open in New Container Tab") is a
    // deliberate override and wins over any routing rule: skip routing so the
    // chosen container, and its own Space, are used instead of the route's.
    // External links are exempt: they carry a container from the opening
    // context rather than a deliberate choice, and must still be routed.
    //
    // Test for presence, not truthiness: "Open Link in New Tab" passes
    // userContextId 0 for "No Container", which is as deliberate a choice as
    // any other. It also has to agree with the caller-side gate in the
    // tabbrowser patch (typeof userContextId === "undefined"), or a 0 would
    // skip that gate while still resolving a route here, and the tab would be
    // moved into the routed Space carrying the active Space's container.
    if (typeof options.userContextId !== "undefined" && !options.fromExternal) {
      return {
        shouldEarlyExit: false,
        userContextId,
        isRouteFound,
        targetRoute,
        targetWorkspaceName,
      };
    }

    targetRoute = this.routeUri(uriString, options, win);
    switch (targetRoute) {
      case "most-recent-space":
        break;
      default: {
        const targetWorkspace =
          win.gZenWorkspaces.getWorkspaceFromId(targetRoute);

        if (targetWorkspace) {
          userContextId = targetWorkspace.containerTabId;
          isRouteFound = true;
          targetWorkspaceName = targetWorkspace.name;
        }
      }
    }

    return {
      shouldEarlyExit: false,
      userContextId,
      isRouteFound,
      targetRoute,
      targetWorkspaceName,
    };
  }

  /**
   * Resolves the container a startup URI from another application belongs in,
   * so Tabbrowser can hand it to the initial tab.
   *
   * @param {Window} win - The browser window receiving the startup URI
   * @returns {number|null} The container to use, or null to leave it alone
   */
  getStartupUserContextId(win) {
    try {
      const targetRoute = this.#startupExternalRoute(win);
      if (!targetRoute) {
        return null;
      }

      const workspace =
        win.gZenWorkspaces.getWorkspaceFromId(targetRoute) ??
        win.gZenWorkspaces
          .getWorkspaces(true)
          .find(space => space.uuid === targetRoute);
      return workspace?.containerTabId ?? null;
    } catch (err) {
      console.error("[ZenSpaceRouting]: Error routing the startup URI:", err);
      return null;
    }
  }

  /**
   * The space an externally supplied startup URI is configured to land in, or
   * null when Firefox's usual handling should be left alone.
   *
   * @param {Window} win - The browser window receiving the startup URI
   * @returns {string|null} The destination space's id, or null
   */
  #startupExternalRoute(win) {
    const extraOptions = win.arguments?.[1];
    if (
      !(extraOptions instanceof Ci.nsIPropertyBag2) ||
      !extraOptions.hasKey("fromExternal") ||
      !extraOptions.getPropertyAsBool("fromExternal")
    ) {
      return null;
    }

    // Resolved synchronously for anything but the homepage, which is never
    // an external link.
    const uriString = win.gBrowserInit.uriToLoadPromise;
    if (typeof uriString != "string") {
      return null;
    }

    const targetRoute = this.routeUri(uriString, { fromExternal: true });
    return this.#isSpaceRoute(targetRoute) ? targetRoute : null;
  }

  /**
   * Moves the initial tab into the space its rule points at, when the startup
   * URI came from another application.
   *
   * @param {Element} initialTab - The tab the startup URI was loaded into
   * @param {Window} win - The browser window receiving the startup URI
   * @returns {Promise<void>} Resolved once the tab has been routed
   */
  async routeStartupTab(initialTab, win) {
    const targetRoute = this.#startupExternalRoute(win);
    if (!targetRoute) {
      return;
    }

    await this.#routeToWorkspace(targetRoute, initialTab, false, win);
  }

  /**
   * Callback that will be executed from tabbrowser.js
   *
   * @param {string} uriString - The URI as a string
   * @param {Element} newTab - The tab element
   * @param {object} options - The tab creation options
   * @param {Window} win - The window which the tab was added to
   * @param {object} [beforeResult] - The result returned by onBeforeAddTab for
   *   this tab. When present its precomputed targetRoute is reused instead of
   *   running routeUri() a second time.
   */
  onAfterAddTab(uriString, newTab, options, win, beforeResult) {
    const targetRoute = beforeResult?.targetRoute;
    if (!targetRoute) {
      return;
    }

    this.#routeToWorkspace(targetRoute, newTab, options.inBackground, win);
  }

  shouldDeferTabSelection(beforeResult, win) {
    return (
      beforeResult.isRouteFound &&
      beforeResult.targetRoute !== win.gZenWorkspaces.activeWorkspace &&
      this.#isMostRecentBrowserWindow(win)
    );
  }

  /**
   * Decides whether an in-place top-level navigation should be pulled out of
   * the current tab and re-opened in a new tab, so that addTab()'s routing can
   * move it into the space its rule points at.
   *
   * Only navigations whose rule targets a *different* space than the one the
   * navigating tab already lives in are redirected. Staying put when the tab is
   * already in the destination space keeps normal browsing in place and also
   * prevents the freshly routed tab from being redirected again (infinite loop).
   *
   * @param {string} uriString - The destination URI
   * @param {string|null} currentWorkspaceId - The zen-workspace-id of the navigating tab
   * @param {Window} win - The owning browser window
   * @returns {boolean} True when the navigation should open in a new routed tab
   */
  shouldRedirectNavigation(uriString, currentWorkspaceId, win) {
    return !!this.getRedirectTargetWorkspaceId(
      uriString,
      currentWorkspaceId,
      win
    );
  }

  /**
   * Resolves the destination space for an in-place top-level navigation, or
   * null when the navigation should be left alone (no rule, the destination is
   * "most-recent-space", the tab already lives there, or the space is gone).
   *
   * @param {string} uriString - The destination URI
   * @param {string|null} currentWorkspaceId - The zen-workspace-id of the navigating tab
   * @param {Window} win - The owning browser window
   * @returns {string|null} The target workspace id, or null to leave the navigation in place
   */
  getRedirectTargetWorkspaceId(uriString, currentWorkspaceId, win) {
    if (!win?.gZenWorkspaces?.workspaceEnabled) {
      return null;
    }

    const targetRoute = this.routeUri(uriString, { fromExternal: false });

    // No specific destination, or the tab is already where the rule points.
    if (
      !this.#isSpaceRoute(targetRoute) ||
      targetRoute === currentWorkspaceId
    ) {
      return null;
    }

    // Only redirect when the destination space actually exists.
    return win.gZenWorkspaces.getWorkspaceFromId(targetRoute)
      ? targetRoute
      : null;
  }

  /**
   * Picks the browser window an externally opened URI should be handed to.
   *
   * @param {nsIURI} uri - The URI about to be opened
   * @param {Window} defaultWindow - The window Firefox picked
   * @returns {Window} The window the URI should be opened in
   */
  getWindowForExternalUri(uri, defaultWindow) {
    try {
      const targetRoute = this.routeUri(uri?.spec, { fromExternal: true });
      if (
        !this.#isSpaceRoute(targetRoute) ||
        this.#isDisplayingWorkspace(defaultWindow, targetRoute)
      ) {
        return defaultWindow;
      }

      const isPrivate =
        lazy.PrivateBrowsingUtils.isWindowPrivate(defaultWindow);
      if (isPrivate) {
        return defaultWindow;
      }
      const candidates = lazy.BrowserWindowTracker.getOrderedWindows({
        private: isPrivate,
      });
      for (const win of candidates) {
        if (
          win !== defaultWindow &&
          this.#isDisplayingWorkspace(win, targetRoute)
        ) {
          return win;
        }
      }
    } catch (err) {
      console.error(
        "[ZenSpaceRouting]: Error picking a window for an external URI:",
        err
      );
    }

    return defaultWindow;
  }

  /**
   * @param {nsIURI} uri - A URI another application asked to have opened
   * @returns {boolean} Whether it belongs in a little window rather than in
   *   a space. Always false until the routes have been read.
   */
  shouldOpenExternalUriInLittleWindow(uri) {
    return (
      !!uri &&
      !!this.#file?.dataReady &&
      this.routeUri(uri.spec, { fromExternal: true }) === LITTLE_WINDOW_ROUTE
    );
  }

  /**
   * On Windows, the windows of other virtual desktops are not ones a link
   * from another application gets opened in. A little window only needs one
   * to open from though, so that no regular window has to be opened here.
   *
   * @param {nsIURI} uri - The URI about to be opened
   * @returns {Window|null} A regular window of another virtual desktop when
   *   the URI goes to a little window, which opens on the current one.
   */
  getOpenerOnAnotherDesktop(uri) {
    if (!this.shouldOpenExternalUriInLittleWindow(uri)) {
      return null;
    }
    const win = lazy.BrowserWindowTracker.getTopWindow({
      private: false,
      allowFromInactiveWorkspace: true,
    });
    return win && !lazy.PrivateBrowsingUtils.isWindowPrivate(win) ? win : null;
  }

  /**
   * Opens an externally opened URI in a little window, when that is where
   * links from other applications are set to go.
   *
   * @param {nsIURI} uri - The URI about to be opened
   * @param {Window} defaultWindow - The window Firefox picked
   * @param {nsIPrincipal} triggeringPrincipal - The principal to load it with
   * @returns {boolean} Whether a little window took the URI
   */
  openExternalUriInLittleWindow(uri, defaultWindow, triggeringPrincipal) {
    try {
      if (
        lazy.PrivateBrowsingUtils.isWindowPrivate(defaultWindow) ||
        !this.shouldOpenExternalUriInLittleWindow(uri)
      ) {
        return false;
      }
      return !!lazy.ZenLittleWindow.open({
        openerWindow: defaultWindow,
        url: uri.spec,
        triggeringPrincipal,
        fromAnotherApplication: true,
      });
    } catch (err) {
      console.error(
        "[ZenSpaceRouting]: Error opening an external URI in a little window:",
        err
      );
      return false;
    }
  }

  /**
   * Takes an externally opened URI off the hands of the window Firefox
   * picked for it, when it may belong in a little window.
   *
   * @param {nsIURI} uri - The URI about to be opened
   * @param {Window} defaultWindow - The window Firefox picked
   * @param {nsIPrincipal} triggeringPrincipal - The principal to load it with
   * @returns {boolean} Whether the URI was taken
   */
  handleExternalUri(uri, defaultWindow, triggeringPrincipal) {
    if (lazy.PrivateBrowsingUtils.isWindowPrivate(defaultWindow)) {
      return false;
    }
    if (this.#file?.dataReady && defaultWindow.gZenStartup?.isReady) {
      return this.openExternalUriInLittleWindow(
        uri,
        defaultWindow,
        triggeringPrincipal
      );
    }
    this.openExternalUrisAfterStartup([
      { uri, principal: triggeringPrincipal },
    ]);
    return true;
  }

  get takesExternalUrisWithoutWindow() {
    return true;
  }

  async openExternalUrisAfterStartup(entries) {
    try {
      const [win] = await Promise.all([
        this.#regularWindowReady(),
        this.#loaded,
      ]);
      for (const { uri, principal } of entries) {
        if (this.openExternalUriInLittleWindow(uri, win, principal)) {
          continue;
        }
        this.getWindowForExternalUri(uri, win).browserDOMWindow.openURI(
          uri,
          null,
          Ci.nsIBrowserDOMWindow.OPEN_DEFAULTWINDOW,
          Ci.nsIBrowserDOMWindow.OPEN_EXTERNAL,
          principal
        );
      }
    } catch (err) {
      console.error(
        "[ZenSpaceRouting]: Error opening external URIs after startup:",
        err
      );
    }
  }

  /**
   * @returns {Promise<Window>} A regular window that has finished starting
   *   up. At launch the one the caller just opened is not a top window yet,
   *   only a pending one.
   */
  async #regularWindowReady() {
    const options = { private: false, allowFromInactiveWorkspace: true };
    const win =
      lazy.BrowserWindowTracker.getTopWindow(options) ??
      (await lazy.BrowserWindowTracker.getPendingWindow(options));
    await win.delayedStartupPromise;
    await win.gZenStartup.promiseInitialized;
    return win;
  }

  /**
   * @param {string} route - What routeUri() gave
   * @returns {boolean} Whether the route names a space, rather than leaving
   *   the choice of one to wherever the URI ends up
   */
  #isSpaceRoute(route) {
    return route !== MOST_RECENT_SPACE_ROUTE && route !== LITTLE_WINDOW_ROUTE;
  }

  /**
   * Checks whether a window is a usable routing destination that already
   * displays the given space.
   *
   * @param {Window} win - The candidate window
   * @param {string} workspaceId - The space the URI routes to
   * @returns {boolean} True when the window currently displays that space
   * @private
   */
  #isDisplayingWorkspace(win, workspaceId) {
    return (
      !!win &&
      !win.closed &&
      !!win.toolbar?.visible &&
      !!win.gZenStartup?.isReady &&
      !!win.gZenWorkspaces?.workspaceEnabled &&
      win.gZenWorkspaces.activeWorkspace === workspaceId
    );
  }

  /**
   * Whether a matched route's destination container should replace the one the
   * new tab would otherwise get.
   *
   * @param {number|undefined} userContextId - The container the tab would inherit
   * @param {boolean} fromExternal - True when the link came from outside the browser
   * @param {Window} win - The window the tab is being added to
   * @returns {boolean} True when the route's container should be applied
   */
  shouldUseRouteContainer(userContextId, fromExternal, win) {
    if (typeof userContextId === "undefined" || fromExternal) {
      return true;
    }

    const workspaces = win?.gZenWorkspaces;
    if (!workspaces?.workspaceEnabled) {
      return false;
    }

    const sourceContainerId =
      workspaces.getActiveWorkspaceFromCache()?.containerTabId ?? 0;
    return (userContextId ?? 0) === sourceContainerId;
  }

  /**
   * Checks if the tab should be processed or not
   *
   * @param {object} options - The tab creation options
   * @param {Window} win - The owning window
   * @returns {SKIP_TYPE} The type of skip or null if not skipped
   */
  #shouldSkipProcessing(options, win) {
    if (options.skipRoute || options.pinned || options.tabGroup) {
      return nsZenSpaceRoutingManager.SKIP_TYPE.SKIPPED_TAB;
    }

    // addTab() is called for restored tabs before startup is ready, but an
    // external link can also arrive during that window. Keep restored tabs in
    // their saved spaces while still honoring routing for external links.
    if (!win.gZenStartup.isReady && !options.fromExternal) {
      return nsZenSpaceRoutingManager.SKIP_TYPE.RESTORED_TAB;
    }

    return nsZenSpaceRoutingManager.SKIP_TYPE.NONE;
  }

  /**
   * Will route the given tab to a space if a rule applies
   *
   * @param {string} targetRoute - The precomputed route for the tab
   * @param {Element} newTab - The tab element
   * @param {boolean} inBackground - True if tab opened in background
   * @param {Window} win - The window which the tab was added to
   * @private
   */
  async #routeToWorkspace(targetRoute, newTab, inBackground, win) {
    try {
      if (!newTab || !newTab.parentNode) {
        return;
      }

      switch (targetRoute) {
        case "most-recent-space":
          break;

        default: {
          const workspaces = win?.gZenWorkspaces;
          const targetWorkspace = workspaces?.getWorkspaceFromId?.(targetRoute);

          if (targetWorkspace) {
            workspaces.moveTabToWorkspace(newTab, targetWorkspace.uuid);

            if (this.#isMostRecentBrowserWindow(win)) {
              win.gZenWorkspaces.lastSelectedWorkspaceTabs[
                targetWorkspace.uuid
              ] = newTab;

              if (!inBackground) {
                await win.gZenWorkspaces.changeWorkspace(targetWorkspace);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error("[ZenSpaceRouting]: Error moving tab to workspace:", err);
    }
  }

  #isMostRecentBrowserWindow(win) {
    return win === Services.wm.getMostRecentWindow("navigator:browser");
  }

  /**
   * This will give the id of the workspace this uri will
   * route to, or "most-recent-space"
   *
   * @param {string} uriString - The uri which will be routed
   * @param {object} options - The tab creation options
   * @param {Window} [win] - The window the tab is being added to, used to
   *   resolve a managed route's target Space by name
   * @returns {string} Route instructions
   */
  routeUri(uriString, options, win) {
    const isExternal = options.fromExternal;

    // Managed routes come from configuration (the zen.space-routing.managed-routes
    // pref) and are the deterministic source of truth, so they are evaluated
    // before — and win over — the routes a user created in the dialog.
    for (const route of this.getManagedRoutes()) {
      if (this.isRouteMatching(uriString, route)) {
        return this.#resolveManagedTarget(route, win);
      }
    }

    // Go over all routes and return the open type for the first match
    const allRoutes = this.getAllRoutes();
    for (const route of allRoutes) {
      if (this.isRouteMatching(uriString, route)) {
        return route.openIn;
      }
    }

    // If nothing matches and it's an external link,
    // use the default external route
    if (isExternal) {
      return this.getDefaultExternalRoute();
    }

    // If nothing matches, open in most recent space
    return "most-recent-space";
  }

  /**
   * Returns the configuration-managed routes, parsed from the
   * `zen.space-routing.managed-routes` pref.
   *
   * The pref holds either a JSON array of route objects, or a JSON object with
   * a `routes` array. Each route object accepts:
   *
   *   - reference   {string} the pattern to match (required, non-empty)
   *   - matchType   {string} "contains" | "equal-to" | "regex" (default "contains")
   *   - openInSpace {string} the NAME of the Space to route to. Resolved to the
   *                          Space's id at routing time, which is what makes a
   *                          declarative config deterministic — Space ids are
   *                          random per profile, but names are stable.
   *   - openIn      {string} a literal target ("most-recent-space" or a Space
   *                          id). Used when `openInSpace` is absent.
   *
   * The result is memoized and only re-parsed when the pref changes. The
   * returned array is owned by the manager and must be treated as read-only.
   *
   * @returns {Array<object>} The managed routes (possibly empty)
   */
  getManagedRoutes() {
    const raw = lazy.managedRoutesJSON;
    if (raw === this.#managedRoutesRaw) {
      return this.#managedRoutes;
    }
    this.#managedRoutesRaw = raw;
    this.#managedRoutes = this.#parseManagedRoutes(raw);
    return this.#managedRoutes;
  }

  /**
   * Parses and normalizes the managed-routes pref value.
   *
   * Invalid input never throws: a parse error or an unexpected shape simply
   * yields an empty list (logged), so a malformed pref can't break tab opening.
   *
   * @param {string} raw - The raw pref value
   * @returns {Array<object>} The normalized managed routes
   * @private
   */
  #parseManagedRoutes(raw) {
    if (typeof raw !== "string" || raw.trim() === "") {
      return [];
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      console.error(
        "[ZenSpaceRouting] Could not parse zen.space-routing.managed-routes:",
        e
      );
      return [];
    }

    // Accept a bare array, or an object with a `routes` array.
    const list = Array.isArray(parsed) ? parsed : parsed?.routes;
    if (!Array.isArray(list)) {
      console.error(
        "[ZenSpaceRouting] zen.space-routing.managed-routes must be a JSON " +
          "array of routes, or an object with a `routes` array."
      );
      return [];
    }

    const routes = [];
    for (let index = 0; index < list.length; index++) {
      const entry = list[index];
      if (
        !entry ||
        typeof entry.reference !== "string" ||
        entry.reference.trim() === ""
      ) {
        continue;
      }

      const matchType = VALID_MATCH_TYPES.includes(entry.matchType)
        ? entry.matchType
        : "contains";

      const route = {
        id: `managed-${index}`,
        reference: entry.reference,
        matchType,
        managed: true,
        openIn:
          typeof entry.openIn === "string" && entry.openIn.trim() !== ""
            ? entry.openIn
            : "most-recent-space",
      };

      if (
        typeof entry.openInSpace === "string" &&
        entry.openInSpace.trim() !== ""
      ) {
        route.openInSpace = entry.openInSpace;
      }

      routes.push(route);
    }
    return routes;
  }

  /**
   * Resolves a managed route's target to a value routeUri() can return: either
   * "most-recent-space" or a concrete Space id.
   *
   * @param {object} route - A managed route
   * @param {Window} [win] - The window whose Spaces resolve a name reference
   * @returns {string} The resolved target
   * @private
   */
  #resolveManagedTarget(route, win) {
    if (route.openInSpace) {
      return (
        this.#resolveSpaceNameToId(route.openInSpace, win) ??
        "most-recent-space"
      );
    }
    return route.openIn ?? "most-recent-space";
  }

  /**
   * Looks up a Space id from its (user-visible) name.
   *
   * @param {string} name - The Space name
   * @param {Window} [win] - The window whose Spaces are searched
   * @returns {string|null} The matching Space id, or null if none/unavailable
   * @private
   */
  #resolveSpaceNameToId(name, win) {
    try {
      const workspaces = win?.gZenWorkspaces?.getWorkspaces?.() ?? [];
      const match = workspaces.find(workspace => workspace?.name === name);
      return match?.uuid ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Checks if a given rule matches a uriString
   *
   * @param {string} uriString - The uri
   * @param {object} route - The route
   * @returns {boolean} True if the rule matches
   */
  isRouteMatching(uriString, route) {
    if (typeof uriString !== "string" || typeof route?.reference !== "string") {
      return false;
    }

    let reference = route.reference.toLowerCase();
    if (reference.trim() == "") {
      return false;
    }

    const uri = uriString.toLowerCase();
    switch (route.matchType) {
      case "contains":
        if (uri.includes(reference)) {
          return true;
        }
        break;
      case "equal-to":
        if (this.#normalizeURL(uri) == this.#normalizeURL(reference)) {
          return true;
        }
        break;
      case "regex": {
        let unmodifiedReference = route.reference;
        try {
          // Case insensitive match (see gh-15835)
          const regex = new RegExp(unmodifiedReference, "i");
          if (regex.test(uriString)) {
            return true;
          }
        } catch (e) {
          console.error(
            "[ZenSpaceRouting] Failed to resolve regular expression:",
            unmodifiedReference,
            e
          );
        }
        break;
      }
    }
    return false;
  }

  /**
   * Will remove any protocol sequences to normalize the url
   *
   * @param {string} uriString - The url
   * @returns {string} The normalized url
   */
  #normalizeURL(uriString) {
    if (!uriString) {
      return "";
    }
    let clean = uriString.trim();

    // Remove protocol sequences with regex
    clean = clean.replace(/^https?:\/\//i, "");
    clean = clean.replace(/^www\./i, "");

    // If there is a trailing slash, remove
    if (clean.endsWith("/")) {
      clean = clean.slice(0, -1);
    }

    return clean;
  }

  /**
   * Shows the routes, which live in the library.
   *
   * @param {Window} parentWindow - The window to show them in
   */
  openSpaceRoutingSettings(parentWindow) {
    // The library is a custom element of the window it belongs to, which is
    // the only place a shared module can reach it from.
    parentWindow.customElements.get("zen-library")?.toggle("space-routing");
  }

  /**
   * @returns {object} Returns a new empty Space Routing route
   */
  getEmptyRoute() {
    return {
      id: crypto.randomUUID(),
      reference: "",
      openIn: "most-recent-space",
      matchType: "contains",
    };
  }

  /**
   * @returns {Array<object>} A copy of the routes list
   */
  getAllRoutes() {
    if (!this.#file?.data?.routes) {
      return [];
    }
    return structuredClone(this.#file.data.routes);
  }

  /**
   * Returns a specific route
   *
   * @param {string} id - The ID of the given route
   * @returns {object|null} The route, or null if no route has the given id
   */
  getRoute(id) {
    const idx = this.#file.data.routes.findIndex(r => r.id === id);
    if (idx === -1) {
      return null;
    }
    return structuredClone(this.#file.data.routes[idx]);
  }

  /**
   * Will update an existing route
   *
   * @param {object} route - The updated route
   */
  updateRoute(route) {
    const idx = this.#file.data.routes.findIndex(r => r.id === route.id);
    if (idx === -1) {
      return;
    }
    this.#file.data.routes[idx] = structuredClone(route);
  }

  /**
   * Creates a new route and returns it
   *
   * @returns {object} Returns the empty route
   */
  createNewRoute() {
    const newRoute = this.getEmptyRoute();
    this.#file.data.routes.push(newRoute);

    return structuredClone(newRoute);
  }

  /**
   * Removes an existing route with the given id
   *
   * @param {string} id - The given id
   */
  removeRoute(id) {
    const objWithIdIndex = this.#file.data.routes.findIndex(r => r.id === id);
    if (objWithIdIndex === -1) {
      return;
    }
    this.#file.data.routes.splice(objWithIdIndex, 1);
  }

  /**
   * @returns {string} Returns the default route type for external links
   */
  getDefaultExternalRoute() {
    return this.#file?.data?.defaultRouteExternal ?? LITTLE_WINDOW_ROUTE;
  }

  /**
   * @param {string} routeType - Sets the default route type for external links
   */
  setDefaultExternalRoute(routeType) {
    this.#file.data.defaultRouteExternal = routeType;
  }

  /**
   * Adds a new route for all given tabs
   *
   * @param {Array<object>} selectedTabs - The tabs that should be routed
   * @param {Window} parentWindow - The window from which this is being executed
   */
  addRouteForSelected(selectedTabs, parentWindow) {
    const newRoute = this.createNewRoute();
    let routeReference = "";

    if (selectedTabs.length == 1) {
      newRoute.matchType = "contains";
      routeReference = selectedTabs[0].linkedBrowser.currentURI.host;
    } else {
      newRoute.matchType = "regex";
      routeReference = "(";
      for (let i = 0; i < selectedTabs.length; i++) {
        const domain = selectedTabs[i].linkedBrowser.currentURI.host;
        routeReference += domain.replaceAll(".", "\\.");
        if (i != selectedTabs.length - 1) {
          routeReference += "|";
        }
      }
      routeReference += ")";
    }

    newRoute.reference = routeReference;
    this.updateRoute(newRoute);
    this.saveRoutes();
    this.openSpaceRoutingSettings(parentWindow);
  }

  /**
   * Saves all routes. The list of
   * routes is stripped of empty routes
   * before being saved
   */
  saveRoutes() {
    this.#file.data.routes = this.#file.data.routes.filter(
      route => route.reference.trim() !== ""
    );
    this.#writeToDisk();
  }

  /**
   * Writes the Space Routing data back onto the disk.
   *
   * @private
   */
  #writeToDisk() {
    this.#file.saveSoon();
  }

  /**
   * Reads Space Routing data from disk and decompresses it.
   *
   * @returns {Promise<Map>} A promise that resolves to an array of Space Routing rules.
   * @private
   */
  async #readFromDisk() {
    this.#file = new JSONFile({
      path: this.#storePath,
      compression: "lz4",

      dataPostProcessor(data) {
        if (!data || typeof data !== "object") {
          data = {};
        }
        if (!Array.isArray(data.routes)) {
          data.routes = [];
        }
        if (typeof data.defaultRouteExternal !== "string") {
          delete data.defaultRouteExternal;
        }
        return data;
      },
    });

    await this.#file.load();
  }

  /**
   * Gets the file path where Space Routing data is stored in the user's profile directory.
   *
   * @returns {string} The full path to the Space Routing storage file.
   * @private
   */
  get #storePath() {
    const profilePath = PathUtils.profileDir;
    return PathUtils.join(profilePath, this.#saveFilename);
  }
}

export const gZenSpaceRoutingManager = new nsZenSpaceRoutingManager();
