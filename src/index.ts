import "@logseq/libs";
import type {
  ViewId,
  ViewDef,
  RenderElement,
  TreeNode,
  LayoutResult,
  EdgeSpec,
  RelKind,
} from "./types";
import {
  registerSettings,
  getSettings,
  parseNameList,
  DOCK_WIDTH_MIN,
  DOCK_WIDTH_MAX,
} from "./settings";
import {
  fetchTree,
  fetchBlockTree,
  flattenDeep,
  buildTree,
  filterRefsToSet,
  filterRefsByKind,
  collectExternalRefs,
  collectUuids,
  defaultFetcher,
} from "./adapter";
import type { LogseqBlock } from "./adapter";
import { DOCK_SEQ_ATTR, dockRulePrefix, framesBefore, neighbourOffset, nextSeq, type DockFrame } from "./dock";
import { buildEdgeElements, buildEdgeLabels } from "./views/edges";
import { buildBadges, buildFocusHalo } from "./views/badges";
import { edgeFocusArg } from "./views/visibility";
import { shouldReloadForRoute } from "./navigation";
import { selectGhosts, layoutGhosts, GHOST_CAP, type GhostNode } from "./views/ghosts";
import { fetchIncomingRefs } from "./reverse-refs";
import { refreshRegistry, candidateProperties, type PropertyEntry } from "./discovery";
import { identToKind, registryKinds, relColor, relStyle } from "./relations";
import { render, hitTest } from "./renderer";
import { createState, fitToView, zoomIn, zoomOut, attachHandlers } from "./controller";
import {
  buildUI,
  STYLES,
  setActiveView,
  applyThemeToUI,
  updateDockButton,
  applyPlatformClass,
  updateFullscreenClass,
  renderRelationsPopover,
  type KindRow,
} from "./ui";
import { setTheme } from "./colors";
import { renderToDataURL, exportCurrentViewAsDataURL } from "./offscreen";
import { layoutTreeChart } from "./views/tree-chart";
import { layoutTreeTable } from "./views/tree-table";
import { layoutRoadmapAlt, layoutRoadmapLinear } from "./views/roadmap";
import { layoutMindMap } from "./views/mind-map";
import { layoutRightTree } from "./views/right-tree";
import { layoutFishbone } from "./views/fishbone";
import { layoutTreemap, treemapHitBoxes } from "./views/treemap";

const VIEWS: ViewDef[] = [
  { id: "tree", label: "Tree Chart", icon: "⎅", layout: layoutTreeChart },
  { id: "table", label: "Tree Table", icon: "⊟", layout: layoutTreeTable },
  { id: "roadmap_alt", label: "Roadmap ↕", icon: "⟿", layout: layoutRoadmapAlt },
  { id: "roadmap", label: "Roadmap →", icon: "→", layout: layoutRoadmapLinear },
  { id: "mind", label: "Mind Map", icon: "◎", layout: layoutMindMap },
  { id: "rtree", label: "Right Tree", icon: "⊳", layout: layoutRightTree },
  { id: "fish", label: "Fishbone", icon: "⟜", layout: layoutFishbone },
  { id: "tmap", label: "Treemap", icon: "▦", layout: layoutTreemap },
];

// Plugin state
let activeView: ViewId = "tree";
let currentTree: TreeNode | null = null;
let currentDisplayTree: TreeNode | null = null;
let currentLayout: LayoutResult | null = null;
let focusedUuid: string | null = null;
let currentElements: RenderElement[] = [];
let canvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;
let controllerState = createState();
let cleanupController: (() => void) | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * Set when the canvas was opened on a specific block (slash command or block
 * context menu). Such a canvas stays on that block instead of following page
 * navigation.
 */
let pinnedBlockUuid: string | null = null;
/** Page the canvas last rendered, so repeat route events are cheap no-ops. */
let lastPageKey: string | null = null;

/**
 * Off-page endpoints for `relationshipScope: "graph"`. Resolving them needs
 * async work (title lookups + one reverse query), but rebuildLayout is sync,
 * so results are cached against a signature of the rendered uuid set and the
 * refresh re-triggers a rebuild when it lands.
 */
interface GhostState {
  signature: string;
  nodes: GhostNode[];
  /** Edges whose source is a ghost — no tree node declares these. */
  incoming: EdgeSpec[];
  overflow: number;
}
let ghostState: GhostState | null = null;
let ghostRefreshInFlight = "";
/**
 * The vocabulary is derived from the graph (tagged properties) plus settings,
 * so it is refreshed when either changes — keyed on a signature of the
 * settings that feed it, and cleared outright on a graph switch.
 */
let registrySignature: string | null = null;
let propertyCatalog: PropertyEntry[] = [];
/**
 * Set by the popover wiring. The registry is rebuilt asynchronously, so a
 * settings change that adds a kind can't render the new list synchronously —
 * the popover has to be told once the refresh lands.
 */
let popoverRefresh: (() => void) | null = null;
let isDocked = true; // default to docked mode

/**
 * Logseq persists plugin container layout and silently ignores
 * setMainUIInlineStyle's position/size keys once `data-inited_layout` is set
 * (see libs/src/LSPlugin.core.ts main-ui:style handler). Apply our dock /
 * full-screen styles directly to the container instead — bypasses both the
 * gate and the async Postmate round-trip.
 */
function getPluginContainer(): HTMLElement | null {
  try {
    const id = (logseq as { baseInfo?: { id?: string } }).baseInfo?.id;
    const doc = parent.document;
    const byPid = id
      ? (doc.querySelector(`.lsp-iframe-sandbox-container[data-pid="${id}"]`) as HTMLElement | null)
      : null;
    if (byPid) return byPid;
    return (window.frameElement?.parentElement as HTMLElement | null) ?? null;
  } catch {
    return null;
  }
}

function camelToKebab(k: string): string {
  return k.replace(/([A-Z])/g, "-$1").toLowerCase();
}

function setContainerStyle(style: Partial<CSSStyleDeclaration>): void {
  const el = getPluginContainer();
  if (!el) {
    logseq.setMainUIInlineStyle(style as Record<string, string>);
    return;
  }
  if (el.dataset?.inited_layout) delete el.dataset.inited_layout;
  Object.entries(style).forEach(([k, v]) => {
    el.style.setProperty(camelToKebab(k), String(v), "important");
  });
}

function getCanvasSize(): { w: number; h: number } {
  const rect = canvas!.getBoundingClientRect();
  return { w: rect.width, h: rect.height };
}

function redraw(): void {
  if (!canvas || !ctx) return;
  const { w, h } = getCanvasSize();
  render(ctx, currentElements, controllerState.transform, w, h);
}

/**
 * Compose the flat RenderElement list from the cached layout, current focus,
 * and badges/halo. Cheap — called on every focus change or theme refresh.
 * Caller is responsible for triggering a redraw afterward.
 */
function composeElements(): void {
  if (!currentDisplayTree || !currentLayout) {
    currentElements = currentLayout?.elements ?? [];
    return;
  }
  const settings = getSettings();
  const rects = currentLayout.nodeRectsByUuid;
  const wantOverlay = settings.showRelationships && !!rects;

  // `edgeVisibility` decides the focus regime; edges and labels share it so
  // a label can never outlive the curve it belongs to.
  const focusArg = edgeFocusArg(settings.edgeVisibility, focusedUuid);

  // Edges whose source is off-page: no tree node declares them, so they ride
  // alongside the tree refs rather than inside them.
  const hidden = new Set(parseNameList(settings.hiddenKinds));
  const ghostSpecs = settings.relationshipScope === "graph" && ghostState
    ? ghostState.incoming.filter((spec) => !hidden.has(spec.kind))
    : [];

  const overlay = wantOverlay
    ? buildEdgeElements(currentDisplayTree, rects!, focusArg, ghostSpecs)
    : [];
  const labels = wantOverlay && settings.showRelationshipLabels
    ? buildEdgeLabels(currentDisplayTree, rects!, focusArg, ghostSpecs)
    : [];
  const badges = wantOverlay
    ? buildBadges(currentDisplayTree, rects!, ghostSpecs)
    : [];
  const halo = wantOverlay
    ? buildFocusHalo(focusedUuid, rects!)
    : [];

  // Render order (low → high z): halo, layout elements, edges, labels, badges.
  currentElements = [...halo, ...currentLayout.elements, ...overlay, ...labels, ...badges];
}

/** Stable identity for a pruned tree: which blocks it renders, in order. */
function treeSignature(root: TreeNode): string {
  return collectUuids(root).join("|");
}

/**
 * Resolve the off-page endpoints for `relationshipScope: "graph"`: outgoing
 * refs the tree already declares plus incoming refs recovered by one reverse
 * query, capped by connection count, with titles resolved for display.
 *
 * Fires from rebuildLayout and calls it again once resolved. Guarded against
 * overlapping runs so a fast sequence of rebuilds doesn't stack queries.
 */
async function refreshGhosts(pruned: TreeNode, signature: string): Promise<void> {
  if (ghostRefreshInFlight === signature) return;
  ghostRefreshInFlight = signature;

  try {
    const treeUuids = new Set(collectUuids(pruned));
    const outgoing = collectExternalRefs(pruned);

    const incomingAll = await fetchIncomingRefs([...treeUuids], identToKind());
    // A ref declared by a block already in the tree is not "incoming" — the
    // tree walk found it, and double-counting would inflate its badge.
    const incoming = incomingAll.filter((s) => !treeUuids.has(s.sourceUuid));

    const { uuids, overflow } = selectGhosts(
      [...outgoing, ...incoming],
      treeUuids,
      GHOST_CAP
    );
    const chosen = new Set(uuids);

    const nodes: GhostNode[] = await Promise.all(
      uuids.map(async (uuid) => ({
        uuid,
        title: (await defaultFetcher(uuid))?.trim() || `\u2197 ${uuid.slice(0, 8)}`,
      }))
    );

    ghostState = {
      signature,
      nodes,
      incoming: incoming.filter((s) => chosen.has(s.sourceUuid)),
      overflow,
    };
  } catch {
    ghostState = { signature, nodes: [], incoming: [], overflow: 0 };
  } finally {
    ghostRefreshInFlight = "";
  }

  // Only redraw if this result is still the one the canvas wants.
  if (currentTree) rebuildLayout();
}

/**
 * Recompute the full layout from the current tree, view, and settings, then
 * compose elements and reset the camera. Called when the tree changes, the
 * view changes, or settings change — NOT on focus changes (those use
 * composeElements() to avoid resetting the user's pan/zoom state).
 */
function rebuildLayout(): void {
  if (!currentTree) return;
  const settings = getSettings();
  const pruned = flattenDeep(currentTree, settings.maxDepth, settings.depthMode);

  const graphScope = settings.showRelationships && settings.relationshipScope === "graph";
  const signature = treeSignature(pruned);
  // Depth pruning changes which blocks count as off-page, so the cache is
  // keyed on the pruned tree, not the fetched one.
  if (graphScope && ghostState?.signature !== signature) {
    void refreshGhosts(pruned, signature);
  }
  const ghosts = graphScope && ghostState?.signature === signature ? ghostState : null;

  // Refs to a ghost we chose to draw survive the filter; refs past the cap
  // are still dropped, so we never draw an edge into empty space.
  const allowed = new Set(ghosts?.nodes.map((n) => n.uuid) ?? []);
  const hiddenKinds = new Set(parseNameList(settings.hiddenKinds));
  const tree = settings.showRelationships
    ? filterRefsByKind(filterRefsToSet(pruned, allowed), hiddenKinds)
    : pruned;
  const view = VIEWS.find((v) => v.id === activeView)!;
  let result = view.layout(tree, settings.maxDepth);

  if (ghosts && ghosts.nodes.length) {
    const gutter = layoutGhosts(ghosts.nodes, result.bounds, ghosts.overflow);
    const rects = new Map(result.nodeRectsByUuid ?? []);
    for (const [uuid, rect] of gutter.rects) rects.set(uuid, rect);
    result = {
      elements: [...result.elements, ...gutter.elements],
      bounds: gutter.bounds,
      nodeRectsByUuid: rects,
    };
  }

  currentDisplayTree = tree;
  currentLayout = result;
  composeElements();

  // Diagnostic: surface ref state once per rebuild so users can debug missing connectors.
  let refCount = 0;
  (function count(n: TreeNode): void {
    refCount += n.refs?.length ?? 0;
    for (const c of n.children) count(c);
  })(tree);
  console.debug(
    `[OutlineCanvas] view=${activeView} focus=${focusedUuid ?? "none"} refs(intra-tree)=${refCount} rects=${result.nodeRectsByUuid?.size ?? 0}`
  );

  const { w, h } = getCanvasSize();
  controllerState.transform = fitToView(result.bounds, w, h);
  redraw();
}

/** Set the focused node and refresh display (no camera reset). */
function setFocus(uuid: string | null): void {
  if (focusedUuid === uuid) return;
  focusedUuid = uuid;
  composeElements();
  redraw();
}

/**
 * Identity of the page the user is on. Prefers uuid over name so a rename
 * doesn't read as navigation.
 */
async function currentPageKey(): Promise<string | null> {
  try {
    const page = await logseq.Editor.getCurrentPage();
    if (!page) return null;
    const p = page as Record<string, unknown>;
    const key = (p.uuid as string) ?? (p.originalName as string) ?? (p.name as string);
    return key ? String(key) : null;
  } catch {
    return null;
  }
}

/**
 * Coalesce reload triggers. Navigation and the DB-change stream both land
 * here, so a page switch that also fires DB events reloads once, not twice.
 */
function scheduleReload(delayMs: number): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    loadTree(pinnedBlockUuid ?? undefined);
  }, delayMs);
}

/**
 * Make sure the vocabulary matches the graph and settings before any tree is
 * built — the adapter resolves property keys through the registry, so a stale
 * registry means missing connectors. Cheap when nothing changed: one string
 * comparison.
 */
async function ensureRegistry(): Promise<void> {
  const s = getSettings();
  const signature = [s.markerTag, s.customKinds, s.undirectedKinds].join("\u0000");
  if (registrySignature === signature) return;

  propertyCatalog = await refreshRegistry({
    markerTag: s.markerTag,
    explicit: parseNameList(s.customKinds),
    undirected: parseNameList(s.undirectedKinds),
  });
  registrySignature = signature;
  popoverRefresh?.();
}

async function loadTree(blockUuid?: string): Promise<void> {
  await ensureRegistry();
  const settings = getSettings();

  // Remember what this canvas is scoped to; the route handler reads both.
  pinnedBlockUuid = blockUuid ?? null;
  lastPageKey = blockUuid ? null : await currentPageKey();

  currentTree = blockUuid
    ? await fetchBlockTree(blockUuid, settings.showEmptyBlocks)
    : await fetchTree(settings.showEmptyBlocks);

  // New tree → previous focus may not exist anymore.
  focusedUuid = null;

  if (currentTree) {
    rebuildLayout();
  }
}

function switchView(viewId: ViewId): void {
  if (viewId === activeView) return;
  activeView = viewId;

  const app = document.getElementById("app");
  if (app) setActiveView(app, viewId);

  const settings = getSettings();
  if (canvas && settings.animateViewSwitch) {
    canvas.classList.add("oc-fading");
    setTimeout(() => {
      rebuildLayout();
      canvas?.classList.remove("oc-fading");
    }, 180);
  } else {
    rebuildLayout();
  }
}

// --- Dock / Full-screen mode ---


// --- Docking beside other plugins (src/dock.ts: the shared dock order) ---

/** The room the plugins docked before this one take on the right edge, and how many they are. */
let dockOffsetPx = 0;
let dockRank = 0;
let dockWatch: { stop(): void } | null = null;

function hostContainers(): HTMLElement[] {
  try {
    return [...parent.document.querySelectorAll<HTMLElement>(".lsp-iframe-sandbox-container")];
  } catch {
    return []; // cross-origin: no neighbours to see
  }
}

function dockFrames(): DockFrame[] {
  return hostContainers().map((el) => {
    const r = el.getBoundingClientRect();
    const seq = el.getAttribute(DOCK_SEQ_ATTR);
    return { pid: el.dataset.pid ?? "", visible: el.classList.contains("visible"), seq: seq === null ? null : Number(seq), left: r.left, right: r.right };
  });
}

/** Re-reads what is docked before this canvas; true when the offset or rank changed. */
function measureDock(pluginId: string): boolean {
  let viewport: number;
  try {
    viewport = parent.innerWidth;
  } catch {
    return false; // cross-origin: nothing to measure
  }
  const before = framesBefore(dockFrames(), pluginId);
  const offset = neighbourOffset(before, viewport);
  const changed = offset !== dockOffsetPx || before.length !== dockRank;
  dockOffsetPx = offset;
  dockRank = before.length;
  return changed;
}

/** Takes the next place in the dock order and follows the frames before it (show, hide, resize, added). */
function startDockWatch(pluginId: string): void {
  if (dockWatch) return;
  const own = getPluginContainer();
  if (!own) return;
  own.setAttribute(DOCK_SEQ_ATTR, String(nextSeq(dockFrames())));
  const onChange = () => {
    if (!measureDock(pluginId)) return;
    injectHostStyles(pluginId);
    if (logseq.isMainUIVisible && isDocked) setDockedStyle();
  };
  const Observer = (parent as unknown as Window & typeof globalThis).MutationObserver;
  const attrs = new Observer(onChange);
  const watched = new Set<Element>();
  const watch = () => {
    for (const el of hostContainers()) {
      if (el === own || watched.has(el)) continue;
      watched.add(el);
      attrs.observe(el, { attributes: true, attributeFilter: ["class", "style", DOCK_SEQ_ATTR] });
    }
  };
  const added = new Observer(() => (watch(), onChange()));
  watch();
  added.observe(parent.document.body, { childList: true });
  const wrapper = own.parentElement;
  if (wrapper && wrapper !== parent.document.body) added.observe(wrapper, { childList: true });
  parent.addEventListener("resize", onChange);
  dockWatch = {
    stop: () => {
      attrs.disconnect();
      added.disconnect();
      parent.removeEventListener("resize", onChange);
    },
  };
}

/** Gives the place up: the stamp goes, the offset is forgotten. */
function stopDockWatch(): void {
  dockWatch?.stop();
  dockWatch = null;
  getPluginContainer()?.removeAttribute(DOCK_SEQ_ATTR);
  dockOffsetPx = 0;
  dockRank = 0;
}

function setDockedStyle(widthOverridePx?: number): void {
  // Both modes share the same fixed strip on the right. The difference is
  // host-side: mirror mode reserves this strip in the app layout via
  // injectHostStyles (so the sidebar opens to the left of it); overlay mode
  // doesn't reserve space — the canvas just floats above app content.
  // widthOverridePx is supplied during a live drag; otherwise we use the
  // persisted dockWidth (vw).
  const { dockBehavior, dockWidth } = getSettings();
  const width = widthOverridePx !== undefined ? `${widthOverridePx}px` : `${dockWidth}vw`;
  setContainerStyle({
    position: "fixed",
    zIndex: dockBehavior === "mirror" ? "999" : "11",
    top: "0",
    right: dockOffsetPx ? `${dockOffsetPx}px` : "0",
    left: "auto",
    width,
    height: "100vh",
    borderLeft: "none",
  });
}

async function applyDockMode(): Promise<void> {
  const pluginId = (logseq as { baseInfo?: { id?: string } }).baseInfo?.id ?? "";
  if (isDocked) {
    startDockWatch(pluginId);
    measureDock(pluginId);
    injectHostStyles(pluginId);
    setDockedStyle();
  } else {
    stopDockWatch();
    injectHostStyles(pluginId);
    // Full-screen mode
    setContainerStyle({
      position: "fixed",
      zIndex: "999",
      top: "0",
      left: "0",
      right: "auto",
      width: "100vw",
      height: "100vh",
      borderLeft: "none",
    });
  }
  updateDockButton(isDocked);
  updateFullscreenClass(isDocked);
  setTimeout(() => {
    if (currentTree) rebuildLayout();
  }, 100);
}

/**
 * Inject host-side CSS. The reserve-space rule (margin-right on
 * #app-container-wrapper) and the toggle-button hide are mirror-only —
 * overlay mode leaves the host layout untouched so the sidebar can coexist
 * with the canvas under default Logseq behavior.
 *
 * Re-callable: uses provideStyle's {key,style} form so re-injection replaces
 * the previous rule when dockBehavior changes.
 */
function injectHostStyles(pluginId: string, widthOverridePx?: number): void {
  const { dockBehavior, dockWidth } = getSettings();
  // Mirror mode reserves the canvas's right-edge strip in the host layout, so
  // Logseq's right sidebar opens to the LEFT of the canvas instead of sliding
  // under it. We shrink #app-container-wrapper (the root layout element) by
  // the canvas width via margin-right. The sidebar lives inside that wrapper,
  // so it naturally fits in the remaining space.
  //
  // Also hide the toolbar's "Toggle right sidebar" button so its icon doesn't
  // sit flush against the canvas's left edge — T R keyboard shortcut still
  // toggles the sidebar.
  //
  // widthOverridePx is used during a live resize drag; skip the transition so
  // the host follows the pointer 1:1 rather than animating per frame.
  const own = widthOverridePx !== undefined ? `${widthOverridePx}px` : `${dockWidth}vw`;
  // The strip is the offset of the plugins docked before this one plus this canvas's own width.
  const width = dockOffsetPx ? `calc(${dockOffsetPx}px + ${own})` : own;
  const transition = widthOverridePx !== undefined ? "none" : "margin-right 0.2s ease";
  const hostHas = `${dockRulePrefix(dockRank)} body:has(.lsp-iframe-sandbox-container.visible[data-pid="${pluginId}"])`;
  const sidebarHide =
    dockBehavior === "mirror"
      ? `${hostHas} #app-container-wrapper {
           margin-right: ${width} !important;
           transition: ${transition};
         }
         ${hostHas} [title^="Toggle right sidebar"] {
           visibility: hidden !important;
         }`
      : "";

  logseq.provideStyle({
    key: "outline-canvas-host",
    style: `
      .outline-canvas-btn {
        display: flex;
        align-items: center;
      }
      ${sidebarHide}
      .outline-canvas-inline {
        width: 100%;
        padding: 8px 0;
        cursor: pointer;
      }
      .outline-canvas-inline img {
        width: 100%;
        height: auto;
        border-radius: 8px;
        border: 1px solid var(--ls-border-color, #333);
        transition: border-color 0.15s;
      }
      .outline-canvas-inline img:hover {
        border-color: var(--ls-link-ref-text-color, #46a758);
      }
      .outline-canvas-inline .oc-inline-label {
        font-size: 11px;
        color: var(--ls-secondary-text-color, #888);
        margin-top: 4px;
        text-align: center;
      }
    `,
  });
}

function hideCanvas(): void {
  stopDockWatch();
  logseq.hideMainUI({ restoreEditingCursor: true });
  // The host CSS rule's :has() condition stops matching once the iframe loses
  // .visible, so the margin-right on #app-container-wrapper is dropped and the
  // app expands back. No sidebar bookkeeping needed.
}

/**
 * Live drag-to-resize on the canvas's left edge. We can't read the parent
 * viewport width directly (cross-origin), so derive it once at drag-start from
 * `iframeWidthPx / (dockWidthVw / 100)`. During the drag we apply pixel
 * widths to both the iframe and the host margin-right; on release we convert
 * the final px back to vw and persist via updateSettings.
 *
 * pointerdown captures the pointer to the handle, and because we keep the
 * iframe's left edge under the cursor as we shrink/grow, the cursor never
 * leaves the iframe — events continue to flow even when dragging across what
 * would otherwise be the parent-frame boundary.
 */
function setupResizeHandle(pluginId: string): void {
  const handle = document.getElementById("oc-resize-handle");
  if (!handle) return;

  let drag: { parentViewportPx: number; currentPx: number } | null = null;

  handle.addEventListener("pointerdown", (e) => {
    if (!isDocked) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("oc-dragging");
    const startVw = getSettings().dockWidth;
    const currentPx = window.innerWidth;
    const parentViewportPx = currentPx / (startVw / 100);
    drag = { parentViewportPx, currentPx };
  });

  handle.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const minPx = drag.parentViewportPx * (DOCK_WIDTH_MIN / 100);
    const maxPx = drag.parentViewportPx * (DOCK_WIDTH_MAX / 100);
    const next = Math.max(minPx, Math.min(maxPx, drag.currentPx - e.movementX));
    drag.currentPx = next;
    setDockedStyle(next);
    injectHostStyles(pluginId, next);
  });

  const endDrag = (e: PointerEvent): void => {
    if (!drag) return;
    handle.releasePointerCapture(e.pointerId);
    handle.classList.remove("oc-dragging");
    const finalVw = Math.round((drag.currentPx / drag.parentViewportPx) * 100);
    drag = null;
    // updateSettings triggers onSettingsChanged, which re-injects the host
    // CSS (now in vw, with the transition restored) and re-applies dock mode.
    logseq.updateSettings({ dockWidth: finalVw });
  };
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
}

/**
 * Flip page <-> graph scope. Shared by the global keybinding, the in-iframe
 * key handler, and the command palette so all three stay in step.
 */
function toggleRelationshipScope(): void {
  const next = getSettings().relationshipScope === "graph" ? "page" : "graph";
  logseq.updateSettings({ relationshipScope: next });
  logseq.UI.showMsg(
    next === "graph"
      ? "OutlineCanvas: relationships across the graph"
      : "OutlineCanvas: relationships on this page only",
    "success",
    { timeout: 2000 }
  );
}

function toggleDockMode(): void {
  isDocked = !isDocked;
  applyDockMode();
}

function setupCanvas(): void {
  canvas = document.getElementById("oc-canvas") as HTMLCanvasElement;
  if (!canvas) return;
  ctx = canvas.getContext("2d");
  if (!ctx) return;

  const resizeObserver = new ResizeObserver(() => {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas!.getBoundingClientRect();
    canvas!.width = rect.width * dpr;
    canvas!.height = rect.height * dpr;
    redraw();
  });
  resizeObserver.observe(canvas);

  controllerState = createState();
  cleanupController = attachHandlers(canvas, controllerState, redraw);

  // Click on a node: focus its relationships AND navigate Logseq to the block.
  // Click on empty canvas: clear focus (edges fade out).
  canvas.addEventListener("click", async (e) => {
    if (controllerState.isDragging) return;
    const rect = canvas!.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    const hit = hitTest(currentElements, cx, cy, controllerState.transform);
    if (hit?.uuid) {
      setFocus(hit.uuid);
      const block = await logseq.Editor.getBlock(hit.uuid);
      if (block) {
        const page = await logseq.Editor.getPage((block as Record<string, unknown>).page as number);
        const pageName = (page as Record<string, unknown>)?.originalName as string
          ?? (page as Record<string, unknown>)?.name as string ?? "";
        if (pageName) {
          await logseq.Editor.scrollToBlockInPage(pageName, hit.uuid);
        }
      }
    } else {
      setFocus(null);
    }
  });

  // Treemap breadcrumb hover
  canvas.addEventListener("mousemove", (e) => {
    if (activeView !== "tmap" || !treemapHitBoxes.length) return;
    const bcEl = document.getElementById("oc-breadcrumb");
    if (!bcEl) return;

    const rect = canvas!.getBoundingClientRect();
    const mx = (e.clientX - rect.left - controllerState.transform.ox) / controllerState.transform.scale;
    const my = (e.clientY - rect.top - controllerState.transform.oy) / controllerState.transform.scale;

    let found: (typeof treemapHitBoxes)[0] | null = null;
    for (let i = treemapHitBoxes.length - 1; i >= 0; i--) {
      const h = treemapHitBoxes[i];
      if (mx >= h.x && mx <= h.x + h.w && my >= h.y && my <= h.y + h.h) {
        found = h;
        break;
      }
    }

    if (found) {
      bcEl.textContent = found.path.join(" → ");
      bcEl.classList.add("oc-show");
    } else {
      bcEl.classList.remove("oc-show");
    }
  });

  // --- Relations popover -------------------------------------------------

  const popover = document.getElementById("oc-relations-pop");

  /**
   * Persist one relationship setting and re-render. The popover is a faster
   * surface onto the same settings the plugin panel writes, not a parallel
   * store, so a change made here survives a reload identically.
   */
  const applyRelationSetting = (patch: Record<string, unknown>): void => {
    logseq.updateSettings(patch);
    if (popover && !popover.hidden) renderPopover();
  };

  const renderPopover = (): void => {
    if (!popover) return;
    const s = getSettings();
    const hidden = new Set(parseNameList(s.hiddenKinds));

    // Two kinds "collide" when they'd draw the same color and dash — possible
    // once the custom vocabulary outgrows the palette. Saying so beats
    // implying every kind is distinguishable.
    const seenStyles = new Map<string, number>();
    for (const def of registryKinds()) {
      const sig = `${relColor(def.kind)}|${(relStyle(def.kind).dash ?? []).join(",")}`;
      seenStyles.set(sig, (seenStyles.get(sig) ?? 0) + 1);
    }

    const kinds: KindRow[] = registryKinds().map((def) => {
      const style = relStyle(def.kind);
      const color = relColor(def.kind);
      const sig = `${color}|${(style.dash ?? []).join(",")}`;
      return {
        kind: def.kind,
        color,
        dash: style.dash ?? [],
        directed: !!style.arrowEnd,
        source: def.source,
        hidden: hidden.has(def.kind),
        // No ident means no property in the graph carries this name, so the
        // adapter can never match it.
        present: !!def.ident,
        collides: (seenStyles.get(sig) ?? 0) > 1,
      };
    });

    const known = new Set(kinds.map((k) => k.kind));
    popover.innerHTML = renderRelationsPopover({
      scope: s.relationshipScope,
      visibility: s.edgeVisibility,
      labels: s.showRelationshipLabels,
      markerTag: s.markerTag,
      kinds,
      candidates: candidateProperties(propertyCatalog, known),
    });
  };

  popoverRefresh = (): void => {
    if (popover && !popover.hidden) renderPopover();
  };

  const togglePopover = (force?: boolean): void => {
    if (!popover) return;
    const next = force ?? popover.hidden;
    if (next) {
      renderPopover();
      // Anchor under the button rather than a fixed offset: the toolbar wraps
      // to two or three rows in docked mode, and a constant top would put the
      // panel over the view switcher.
      const anchor = document.getElementById("oc-relations");
      const root = document.querySelector(".oc-root");
      if (anchor && root) {
        const a = anchor.getBoundingClientRect();
        const r = root.getBoundingClientRect();
        popover.style.top = `${a.bottom - r.top + 6}px`;
      }
    }
    popover.hidden = !next;
  };

  const addKind = (name: string): void => {
    const existing = parseNameList(getSettings().customKinds);
    if (existing.includes(name)) return;
    applyRelationSetting({ customKinds: [...existing, name].join(", ") });
  };

  const addKindByName = (): void => {
    const input = document.getElementById("oc-pop-add-input") as HTMLInputElement | null;
    const name = input?.value.trim();
    if (!name) return;
    addKind(name);
    if (input) input.value = "";
  };

  /**
   * Drop a user-added kind. Also clears it from the hidden and undirected
   * lists so removing and re-adding a name doesn't resurrect settings the
   * user set on a kind that no longer exists.
   */
  const removeKindByName = (name: string): void => {
    const s = getSettings();
    const without = (value: string): string =>
      parseNameList(value).filter((k) => k !== name).join(", ");
    applyRelationSetting({
      customKinds: without(s.customKinds),
      hiddenKinds: without(s.hiddenKinds),
      undirectedKinds: without(s.undirectedKinds),
    });
  };

  // Popover controls. Kept off the main delegated handler because these are
  // inputs and segmented buttons rather than plain toolbar actions.
  popover?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement | null)?.closest("button") as HTMLButtonElement | null;
    if (!btn) return;
    const scope = btn.getAttribute("data-scope");
    if (scope) return applyRelationSetting({ relationshipScope: scope });
    const vis = btn.getAttribute("data-vis");
    if (vis) return applyRelationSetting({ edgeVisibility: vis });
    const remove = btn.getAttribute("data-remove-kind");
    if (remove) return removeKindByName(remove);
    if (btn.id === "oc-pop-add-btn") addKindByName();
  });

  popover?.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement | null;
    if (!input) return;
    if (input.id === "oc-pop-labels") {
      return applyRelationSetting({ showRelationshipLabels: input.checked });
    }
    const enable = input.getAttribute("data-enable-kind");
    if (enable) {
      // Checking a candidate is the same act as typing its name, minus the
      // chance of typing it wrong.
      if (input.checked) addKind(enable);
      return;
    }
    const kind = input.getAttribute("data-kind");
    if (kind) {
      const hidden = new Set(parseNameList(getSettings().hiddenKinds));
      if (input.checked) hidden.delete(kind);
      else hidden.add(kind);
      applyRelationSetting({ hiddenKinds: [...hidden].join(", ") });
    }
  });

  popover?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.target as HTMLElement).id === "oc-pop-add-input") {
      e.preventDefault();
      addKindByName();
    }
  });

  // Click anywhere else closes it — including on the canvas, where a click
  // also changes focus and would otherwise leave a stale panel floating.
  //
  // Tests `composedPath` rather than `contains`: a click on a popover control
  // re-renders the popover's innerHTML, so by the time this listener runs the
  // clicked node has been detached and `contains` reports false — which would
  // close the panel on every interaction. The path is captured at dispatch.
  document.addEventListener("click", (e) => {
    if (!popover || popover.hidden) return;
    if (e.composedPath().includes(popover)) return;
    if ((e.target as HTMLElement | null)?.closest("#oc-relations")) return;
    popover.hidden = true;
  });

  // Delegated click handler on #app in capture phase. Covers both the
  // toolbar controls (by id) and the view switcher buttons (by class).
  const app = document.getElementById("app");
  app?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement | null)?.closest("button") as HTMLButtonElement | null;
    if (!btn) return;
    if (btn.classList.contains("oc-vb")) {
      const viewId = btn.getAttribute("data-view") as ViewId | null;
      if (viewId) switchView(viewId);
      return;
    }
    switch (btn.id) {
      case "oc-close": hideCanvas(); break;
      case "oc-dock-toggle": toggleDockMode(); break;
      case "oc-zoom-in": {
        const { w, h } = getCanvasSize();
        controllerState.transform = zoomIn(controllerState.transform, w / 2, h / 2);
        redraw();
        break;
      }
      case "oc-zoom-out": {
        const { w, h } = getCanvasSize();
        controllerState.transform = zoomOut(controllerState.transform, w / 2, h / 2);
        redraw();
        break;
      }
      case "oc-fit": rebuildLayout(); break;
      case "oc-relations": togglePopover(); break;
      case "oc-export": exportCurrentView(); break;
      case "oc-copy": copyCurrentView(); break;
    }
  }, true);
}

/**
 * Capture the current view as a PNG (WYSIWYG — uses the live transform and
 * canvas dimensions). Includes both `depends_on` and `relates_to` edges
 * regardless of focus / showRelationships. Triggers a browser download.
 */
function exportCurrentView(): void {
  if (!currentDisplayTree || !currentLayout) return;
  const settings = getSettings();
  const { w, h } = getCanvasSize();
  const dataURL = exportCurrentViewAsDataURL(
    currentDisplayTree,
    currentLayout,
    w,
    h,
    controllerState.transform,
    settings.showRelationshipLabels
  );
  if (!dataURL) return;

  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const link = document.createElement("a");
  link.download = `outline-canvas-${activeView}-${ts}.png`;
  link.href = dataURL;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

async function copyCurrentView(): Promise<void> {
  if (!currentDisplayTree || !currentLayout) return;
  const settings = getSettings();
  const { w, h } = getCanvasSize();
  const dataURL = exportCurrentViewAsDataURL(
    currentDisplayTree,
    currentLayout,
    w,
    h,
    controllerState.transform,
    settings.showRelationshipLabels
  );
  if (!dataURL) return;

  try {
    const blob = await (await fetch(dataURL)).blob();
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    logseq.UI.showMsg("OutlineCanvas: image copied to clipboard", "success");
  } catch (err) {
    console.error("OutlineCanvas: clipboard write failed", err);
    logseq.UI.showMsg("OutlineCanvas: clipboard copy failed (try export instead)", "warning");
  }
}

function setupUI(): void {
  const app = document.getElementById("app");
  if (!app) return;

  app.innerHTML = buildUI(VIEWS, activeView);
  setupCanvas();
}

// --- Macro Renderer ---

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function main(): Promise<void> {
  const offHooks: Array<() => void> = [];

  // Settings
  registerSettings();
  activeView = getSettings().defaultView;

  // Detect initial theme
  try {
    const configs = await logseq.App.getUserConfigs();
    const mode = configs?.preferredThemeMode === "light" ? "light" : "dark";
    setTheme(mode);
  } catch {
    setTheme("dark");
  }

  // Listen for theme changes
  const offTheme = logseq.App.onThemeModeChanged(({ mode }) => {
    setTheme(mode === "light" ? "light" : "dark");
    applyThemeToUI();
    if (logseq.isMainUIVisible) {
      rebuildLayout();
    }
  });
  if (typeof offTheme === "function") offHooks.push(offTheme);

  // CSS — injected into parent frame. The sidebar-hide rule is gated on
  // dockBehavior, so we re-inject on settings change using the same key.
  const pluginId = (logseq as { baseInfo?: { id?: string } }).baseInfo?.id ?? "";
  injectHostStyles(pluginId);

  // Inject styles into plugin iframe
  const styleEl = document.createElement("style");
  styleEl.textContent = STYLES;
  document.head.appendChild(styleEl);

  // Load Google Font
  const fontLink = document.createElement("link");
  fontLink.href = "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600;700&display=swap";
  fontLink.rel = "stylesheet";
  document.head.appendChild(fontLink);

  // Build UI
  setupUI();
  setupResizeHandle(pluginId);
  applyThemeToUI();
  applyPlatformClass();

  // Model for click handlers
  logseq.provideModel({
    async openOutlineCanvas() {
      await applyDockMode();
      logseq.showMainUI({ autoFocus: true });
      await loadTree();
    },
    async openOutlineCanvasForBlock(e: { dataset: Record<string, string> }) {
      const uuid = e.dataset.blockUuid;
      if (uuid) {
        await applyDockMode();
        logseq.showMainUI({ autoFocus: true });
        await loadTree(uuid);
      }
    },
  });

  // Scope flip — the one relationship control used often enough to deserve a
  // key. Writes the same setting the popover does.
  logseq.App.registerCommandPalette(
    {
      key: "outline-canvas-toggle-scope",
      label: "OutlineCanvas: Toggle relationship scope (page / graph)",
      keybinding: {
        mode: "global",
        binding: "mod+shift+g",
      },
    },
    async () => toggleRelationshipScope()
  );

  // Toolbar button
  logseq.App.registerUIItem("toolbar", {
    key: "outline-canvas-btn",
    template: `
      <a class="button outline-canvas-btn" data-on-click="openOutlineCanvas" title="OutlineCanvas — Visual Diagrams">
        <span style="font-size: 18px;">◈</span>
      </a>
    `,
  });

  // Command palette + keyboard shortcut
  logseq.App.registerCommandPalette(
    {
      key: "outline-canvas-open",
      label: "OutlineCanvas: Open diagram view",
      keybinding: {
        mode: "global",
        binding: "mod+shift+o",
      },
    },
    async () => {
      if (logseq.isMainUIVisible) {
        // Toggle dock/full when already open
        toggleDockMode();
      } else {
        await applyDockMode();
        logseq.showMainUI({ autoFocus: true });
        await loadTree();
      }
    }
  );

  // Slash command — opens focused on current block (interactive overlay)
  logseq.Editor.registerSlashCommand("outline", async () => {
    const block = await logseq.Editor.getCurrentBlock();
    await applyDockMode();
    logseq.showMainUI({ autoFocus: true });
    if (block) {
      await loadTree(block.uuid);
    } else {
      await loadTree();
    }
  });

  // Slash command — inserts inline macro renderer
  logseq.Editor.registerSlashCommand("outline-canvas", async () => {
    try {
      await logseq.Editor.insertAtEditingCursor("{{renderer :outline-canvas}}");
    } catch (err) {
      console.error("OutlineCanvas: Failed to insert macro", err);
      await logseq.UI.showMsg("Failed to insert outline-canvas macro", "error");
    }
  });

  // --- Macro renderer: {{renderer :outline-canvas}} ---
  logseq.App.onMacroRendererSlotted(async ({ slot, payload }) => {
    const [type, viewArg] = payload.arguments;
    if (type !== ":outline-canvas") return;

    const blockUuid = payload.uuid;
    const settings = getSettings();
    const viewId: ViewId = (viewArg?.trim() as ViewId) || settings.defaultView;

    try {
      const block = await logseq.Editor.getBlock(blockUuid, { includeChildren: true });
      if (!block || !block.children || block.children.length === 0) {
        logseq.provideUI({
          key: `outline-canvas-${blockUuid}`,
          slot,
          template: `<div class="outline-canvas-inline">
            <div class="oc-inline-label">OutlineCanvas: Add child blocks to visualize</div>
          </div>`,
        });
        return;
      }

      // Build tree from children — strip macro syntax from root label
      const rawContent = (block as Record<string, unknown>).content as string ?? "Outline";
      const rootLabel = rawContent.replace(/\{\{renderer\s[^}]*\}\}/g, "").replace(/\{\{[^}]*\}\}/g, "").trim() || "Outline";
      await ensureRegistry();
      const tree = await buildTree(
        block.children as unknown as LogseqBlock[],
        rootLabel,
        settings.showEmptyBlocks
      );
      const flattened = flattenDeep(tree, settings.maxDepth, settings.depthMode);

      // Render to image
      const dataURL = renderToDataURL(flattened, viewId, settings.maxDepth, 800, 450);

      logseq.provideUI({
        key: `outline-canvas-${blockUuid}`,
        slot,
        template: `<div class="outline-canvas-inline">
          <img src="${dataURL}" alt="OutlineCanvas diagram"
               data-on-click="openOutlineCanvasForBlock"
               data-block-uuid="${blockUuid}" />
          <div class="oc-inline-label">◈ ${escapeHtml(VIEWS.find(v => v.id === viewId)?.label ?? "Tree Chart")} · Click to interact</div>
        </div>`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      logseq.provideUI({
        key: `outline-canvas-${blockUuid}`,
        slot,
        template: `<div class="outline-canvas-inline">
          <div class="oc-inline-label" style="color: var(--ls-error-text-color, #e55);">
            OutlineCanvas error: ${escapeHtml(msg)}
          </div>
        </div>`,
      });
    }
  });

  // Close on Escape
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideCanvas();
      return;
    }
    // The host's mod+shift+g never fires while the canvas iframe holds focus —
    // which is exactly when you want it, since the shortcut exists to flip
    // scope while looking at a diagram. Handle it here too.
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "g") {
      e.preventDefault();
      toggleRelationshipScope();
    }
  });

  // Property idents are per-graph (they carry a graph-local suffix), so the
  // cache must not survive a graph switch.
  logseq.App.onCurrentGraphChanged(() => {
    registrySignature = null;
    propertyCatalog = [];
    ghostState = null;
  });

  // Live updates via DB.onChanged (debounced)
  const offChanged = logseq.DB.onChanged(() => {
    if (!logseq.isMainUIVisible) return;
    // A change may have tagged a property, which changes the vocabulary
    // without changing any setting — so re-derive rather than trust the
    // signature.
    registrySignature = null;
    scheduleReload(500);
  });

  // Follow the user to another page. Without this the canvas keeps rendering
  // the page it was opened on until you close and reopen it.
  //
  // Shorter debounce than the DB stream: navigation is a direct user action
  // and should feel immediate, while DB changes arrive in bursts.
  const offRoute = logseq.App.onRouteChanged(async () => {
    if (!logseq.isMainUIVisible) return;
    const nextPageKey = await currentPageKey();
    if (!shouldReloadForRoute({
      visible: true,
      pinnedBlockUuid,
      nextPageKey,
      lastPageKey,
    })) {
      return;
    }
    lastPageKey = nextPageKey;
    scheduleReload(120);
  });
  if (typeof offRoute === "function") offHooks.push(offRoute);
  if (typeof offChanged === "function") offHooks.push(offChanged);

  // Settings change — re-inject host CSS + re-apply dock geometry when either
  // the dock behavior or the dock width changes (drag end persists dockWidth,
  // which lands here).
  let prevDockBehavior = getSettings().dockBehavior;
  let prevDockWidth = getSettings().dockWidth;
  logseq.onSettingsChanged(() => {
    const { dockBehavior: nextBehavior, dockWidth: nextWidth } = getSettings();
    if (nextBehavior !== prevDockBehavior || nextWidth !== prevDockWidth) {
      prevDockBehavior = nextBehavior;
      prevDockWidth = nextWidth;
      injectHostStyles(pluginId);
      if (logseq.isMainUIVisible && isDocked) {
        applyDockMode();
      }
    }
    if (!logseq.isMainUIVisible) return;

    // Vocabulary settings change what the adapter matches, so the tree has to
    // be rebuilt from source — a re-layout of the existing tree would keep the
    // old refs.
    const s = getSettings();
    const nextKindSig = [s.markerTag, s.customKinds, s.undirectedKinds].join("\u0000");
    if (nextKindSig !== registrySignature) {
      loadTree();
    } else {
      rebuildLayout();
    }
  });

  // Cleanup
  logseq.beforeunload(async () => {
    cleanupController?.();
    offHooks.forEach((off) => off());
    offHooks.length = 0;
    if (debounceTimer) clearTimeout(debounceTimer);
  });

}

logseq.ready(main).catch(console.error);
