// The host supplies real DOM backend ids and snapshot protocol v2 metadata.
// The upstream SDK owns durable @refs and Page-level selectors.
import { createHash } from 'node:crypto';

const roleNames = {
  RootWebArea: 'document',
  StaticText: 'text',
  generic: 'container',
  none: 'container',
  GenericContainer: 'container',
  LayoutTable: 'container',
  LayoutTableRow: 'container',
  LayoutTableCell: 'container',
  SvgRoot: 'svg_root',
  ListItem: 'listitem',
  TableCell: 'cell',
  Row: 'row',
};

const omitted = new Set(['InlineTextBox', 'LineBreak']);

const semanticRoles = new Set([
  'document', 'image', 'img', 'svg_root', 'canvas', 'iframe', 'root',
  'listitem', 'cell', 'row', 'table', 'grid', 'treegrid', 'heading',
  'navigation', 'main', 'dialog', 'alertdialog', 'banner', 'contentinfo',
  'complementary', 'region', 'form', 'list', 'menu', 'menubar', 'tablist',
  'tabpanel', 'toolbar', 'tree', 'status', 'alert',
]);

const interactiveRoles = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
  'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'treeitem', 'gridcell',
]);

const locatorRoles = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
  'switch', 'tab', 'menuitem', 'option', 'heading', 'slider', 'spinbutton',
]);

const keptProperties = new Set([
  'checked', 'selected', 'expanded', 'disabled', 'required', 'level',
  'multiline', 'readonly', 'pressed', 'focused', 'invalid', 'modal',
]);

const emptyTextPattern = /^[\s\u00a0\u200b-\u200f\u2028-\u202f\u2060\ufeff]*$/;

const valueOf = value => value?.value;

function isBlankText(text) {
  return typeof text !== 'string' || emptyTextPattern.test(text);
}

function rectangles(snapshot) {
  const result = new Map();
  for (const doc of snapshot.documents ?? []) {
    const ids = doc.nodes?.backendNodeId ?? [];
    const layout = doc.layout ?? {};
    for (let i = 0; i < (layout.nodeIndex?.length ?? 0); i++) {
      const backend = ids[layout.nodeIndex[i]];
      if (backend) {
        result.set(backend, {
          bounds: layout.bounds[i],
          x: doc.scrollOffsetX ?? 0,
          y: doc.scrollOffsetY ?? 0,
        });
      }
    }
  }
  return result;
}

function computeRowContext(rowNode, byId) {
  if (!rowNode) return undefined;
  const parts = [];
  const queue = [...(rowNode.childIds ?? [])];
  const visited = new Set([rowNode.nodeId]);
  while (queue.length && parts.length < 16) {
    const id = queue.shift();
    if (!id || visited.has(id)) continue;
    visited.add(id);
    const child = byId.get(id);
    if (!child || child.ignored) continue;
    const rawRole = valueOf(child.role) ?? '';
    if (rawRole === 'StaticText' || rawRole === 'cell' || rawRole === 'columnheader' || rawRole === 'rowheader') {
      const text = String(valueOf(child.name) ?? '').trim();
      if (text && !isBlankText(text)) parts.push(text.slice(0, 80));
    }
    for (const next of child.childIds ?? []) queue.push(next);
  }
  const seed = `${rowNode.backendDOMNodeId ?? 0}:${parts.join('|')}`;
  return createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

function formatStableLocator(role, name) {
  if (!locatorRoles.has(role) || !name || isBlankText(name) || name.length > 160) return undefined;
  if (/[\r\n\t]/.test(name)) return undefined;
  const escaped = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `role:${role}[name="${escaped}"]`;
}

function buildCompactTree(node, context) {
  const {
    byId, geometry, viewport, scope, interactiveOnly, seen,
    frameId, isMainFrame, stableCounts, rowContext: inheritedRow,
  } = context;
  if (!node || seen.has(node.nodeId) || seen.size > 16000) return [];
  seen.add(node.nodeId);

  const rawRole = valueOf(node.role) ?? 'container';
  const role = roleNames[rawRole] ?? rawRole;
  const backendNodeId = node.backendDOMNodeId;
  const name = String(valueOf(node.name) ?? '').slice(0, 3000);
  const value = valueOf(node.value);
  const properties = (node.properties ?? []).filter(p => keptProperties.has(p.name));

  const nextRowContext = role === 'row' ? computeRowContext(node, byId) : inheritedRow;
  const childContext = nextRowContext === inheritedRow ? context : { ...context, rowContext: nextRowContext };
  const children = [];
  for (const id of node.childIds ?? []) {
    for (const child of buildCompactTree(byId.get(id), childContext)) children.push(child);
  }

  if (node.ignored || omitted.has(rawRole)) return children;

  const rect = geometry.get(backendNodeId);
  const bounds = rect?.bounds;
  const visible = !bounds || (
    bounds[2] > 0 && bounds[3] > 0 &&
    bounds[0] - rect.x < (viewport.clientWidth ?? viewport.width) &&
    bounds[1] - rect.y < (viewport.clientHeight ?? viewport.height) &&
    bounds[0] + bounds[2] > rect.x &&
    bounds[1] + bounds[3] > rect.y
  );
  if (scope === 'only_within_viewport' && !visible) return children;

  if (role === 'text' && isBlankText(name)) return [];

  const isInteractive = interactiveRoles.has(role);
  if (interactiveOnly && !isInteractive && role !== 'document' && role !== 'iframe') {
    return children;
  }

  const hasValue = value !== undefined && value !== '';
  const hasMetadata = Boolean(name) || hasValue || properties.length > 0;
  const isUnnamedContainer = role === 'container' && !hasMetadata;
  if (isUnnamedContainer) {
    if (children.length === 0) return [];
    if (children.length === 1) return children;
    return [{ role, name: '', value: undefined, properties: [], backendNodeId: 0, frameId, isMainFrame, rowContext: nextRowContext, children }];
  }

  const keepNode = hasMetadata || isInteractive || semanticRoles.has(role) || children.length > 0;
  if (!keepNode) return [];

  const attachRef = backendNodeId > 0 && (isInteractive || hasMetadata || role === 'image' || role === 'canvas' || role === 'iframe');
  if (attachRef && locatorRoles.has(role) && name) {
    const key = `${frameId}\0${role}\0${name}`;
    stableCounts.set(key, (stableCounts.get(key) ?? 0) + 1);
  }

  return [{
    role,
    name,
    value: hasValue ? String(value).slice(0, 1500) : undefined,
    properties,
    backendNodeId: attachRef ? backendNodeId : 0,
    frameId,
    isMainFrame,
    rowContext: nextRowContext,
    children,
  }];
}

function viewportFooter(metrics) {
  if (!metrics) return undefined;
  const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
  const content = metrics.cssContentSize ?? metrics.contentSize;
  if (!viewport || !content) return undefined;
  const top = Math.max(0, Math.round(viewport.pageY ?? 0));
  const visibleHeight = Math.max(0, Math.round(viewport.clientHeight ?? viewport.height ?? 0));
  const totalHeight = Math.max(0, Math.round(content.height ?? 0));
  const above = top > 24;
  const below = totalHeight - (top + visibleHeight) > 24;
  if (!above && !below) return undefined;
  const hints = [];
  if (above) hints.push(`${top}px above`);
  if (below) hints.push(`${Math.max(0, totalHeight - top - visibleHeight)}px below`);
  return `  text ${JSON.stringify(`[Viewport ${visibleHeight}px of ${totalHeight}px; more content ${hints.join(' and ')}]`)}`;
}

export async function captureSnapshot(page, options = {}, ensureControl = async () => {}) {
  const send = (method, params = {}, sessionId) => page.view.webContents.debugger.sendCommand(method, params, sessionId);
  const scope = options.scope ?? 'full_page';
  const interactiveOnly = Boolean(options.interactiveOnly);
  const includeStableLocator = Boolean(options.includeStableLocator);
  const includeViewportHint = Boolean(options.includeViewportHint);
  const requestedFrameId = typeof options.frameId === 'string' ? options.frameId : undefined;
  const expectedRowContext = typeof options.expectedRowContext === 'string' ? options.expectedRowContext : undefined;

  // Fast-path probe (e.g. waitForAgentControl calling snapshot({ maxResultLength: 1 })).
  if (options.maxResultLength === 1 && options.root === undefined && !expectedRowContext) {
    await ensureControl();
    return { snapshotVersion: 2, content: 'root', refs: [] };
  }

  const tree = await send('Page.getFrameTree');
  const mainFrameId = tree.frameTree.frame.id;
  const frames = [];
  const visitFrame = branch => {
    frames.push(branch.frame);
    for (const child of branch.childFrames ?? []) visitFrame(child);
  };
  visitFrame(tree.frameTree);
  for (const child of page.childTargets.values()) {
    if (child.targetInfo?.type === 'iframe' && !frames.some(f => f.id === child.targetInfo.targetId)) {
      frames.push({ id: child.targetInfo.targetId, url: child.targetInfo.url });
    }
  }

  const limit = Math.min(250000, Number(options.maxResultLength) || 250000);
  const captures = [];
  const missingFrameNotices = [];
  let mainLayoutMetrics;

  const targetFrames = requestedFrameId !== undefined
    ? frames.filter(frame => requestedFrameId === '' ? frame.id === mainFrameId : frame.id === requestedFrameId)
    : frames.slice(0, 32);

  for (const frame of targetFrames) {
    await ensureControl();
    const child = [...page.childTargets.entries()].find(([, data]) => data.targetInfo?.targetId === frame.id);
    const sessionId = child?.[0];
    try {
      const ax = await send('Accessibility.getFullAXTree', { frameId: frame.id }, sessionId);
      let geometry = new Map();
      let viewport = { width: 100000, height: 100000 };
      if (scope === 'only_within_viewport' || (includeViewportHint && frame.id === mainFrameId)) {
        const metrics = await send('Page.getLayoutMetrics', {}, sessionId);
        if (frame.id === mainFrameId) mainLayoutMetrics = metrics;
        viewport = metrics.cssVisualViewport ?? metrics.visualViewport ?? viewport;
      }
      if (scope === 'only_within_viewport') {
        const dom = await send('DOMSnapshot.captureSnapshot', { computedStyles: [], includeDOMRects: true }, sessionId);
        geometry = rectangles(dom);
      }
      captures.push({ frame, nodes: ax.nodes ?? [], geometry, viewport });
    } catch (error) {
      // Missing a frame must be explicit: never silently claim a complete capture.
      if (frame.id === mainFrameId || requestedFrameId !== undefined) throw error;
      missingFrameNotices.push('  text "[Embedded frame unavailable; use a fresh screenshot or retry]"');
    }
  }

  const matches = options.root === undefined
    ? []
    : captures.flatMap(capture => capture.nodes
        .filter(n => n.backendDOMNodeId === options.root)
        .map(node => ({ capture, node })));

  if (options.root !== undefined) {
    if (matches.length !== 1) {
      throw Object.assign(new Error('Snapshot subtree root is missing or ambiguous across frames'), { error_code: 'EGO_SNAPSHOT_FAILED' });
    }
    if (expectedRowContext !== undefined) {
      const { capture, node } = matches[0];
      const byId = new Map(capture.nodes.map(n => [n.nodeId, n]));
      const parentOf = new Map();
      for (const item of capture.nodes) {
        if (item.parentId) parentOf.set(item.nodeId, item.parentId);
        for (const childId of item.childIds ?? []) parentOf.set(childId, item.nodeId);
      }
      let cursor = node;
      let rowNode;
      while (cursor) {
        const role = roleNames[valueOf(cursor.role) ?? ''] ?? valueOf(cursor.role);
        if (role === 'row') { rowNode = cursor; break; }
        const parentId = parentOf.get(cursor.nodeId);
        cursor = parentId ? byId.get(parentId) : undefined;
      }
      const actual = computeRowContext(rowNode, byId);
      return { snapshotVersion: 2, rowMatches: Boolean(actual && actual === expectedRowContext) };
    }
  }

  const stableCounts = new Map();
  const renderedForests = [];
  let foundRoot = options.root === undefined;

  for (const capture of captures) {
    const { frame, nodes, geometry, viewport } = capture;
    const byId = new Map(nodes.map(n => [n.nodeId, n]));
    const selectedRoot = options.root === undefined
      ? nodes.find(n => !n.parentId || !byId.has(n.parentId))
      : matches[0]?.capture === capture ? matches[0].node : null;
    if (!selectedRoot) continue;
    foundRoot = true;
    const isMainFrame = frame.id === mainFrameId;
    const forest = buildCompactTree(selectedRoot, {
      byId,
      geometry,
      viewport,
      scope,
      interactiveOnly,
      seen: new Set(),
      frameId: frame.id,
      isMainFrame,
      stableCounts,
      rowContext: undefined,
    });
    renderedForests.push({ isMainFrame, forest });
  }

  if (!foundRoot) {
    throw Object.assign(new Error('Snapshot subtree was not found'), { error_code: 'EGO_SNAPSHOT_FAILED' });
  }

  // Count cross-frame collisions so a stable locator is emitted only when unique across the captured document.
  const globalRoleNameCounts = new Map();
  for (const [key, count] of stableCounts) {
    const [, role, name] = key.split('\0');
    const globalKey = `${role}\0${name}`;
    globalRoleNameCounts.set(globalKey, (globalRoleNameCounts.get(globalKey) ?? 0) + count);
  }

  const refs = [];
  const lines = ['root'];
  let refId = 0;
  let length = 5;
  let truncated = false;

  const serialize = (node, depth) => {
    if (truncated) return;
    const indent = '  '.repeat(Math.min(depth, 30));
    const nativeRef = node.backendNodeId > 0 ? ++refId : undefined;
    let loc;
    if (nativeRef && includeStableLocator && node.isMainFrame && locatorRoles.has(node.role) && node.name) {
      const globalKey = `${node.role}\0${node.name}`;
      if (globalRoleNameCounts.get(globalKey) === 1) {
        loc = formatStableLocator(node.role, node.name);
      }
    }

    let text = `${indent}${node.role}${node.name ? ` ${JSON.stringify(node.name)}` : ''}`;
    if (node.value !== undefined) text += ` value=${JSON.stringify(node.value)}`;
    for (const property of node.properties) text += ` ${property.name}=${JSON.stringify(valueOf(property.value))}`;
    if (nativeRef) {
      text += loc ? ` [ref=${nativeRef}, loc=${loc}]` : ` [ref=${nativeRef}]`;
    }

    if (length + text.length > limit) { truncated = true; return; }
    lines.push(text);
    length += text.length + 1;

    if (nativeRef) {
      // The SDK treats frameId as an embedded-frame scope, even when
      // frameProvenance is page. Top-level refs must remain unscoped.
      const owner = node.isMainFrame
        ? { frameProvenance: 'page' }
        : { frameId: node.frameId, frameProvenance: 'frame' };
      const refEntry = {
        refId: nativeRef,
        backendNodeId: node.backendNodeId,
        role: node.role,
        name: node.name,
        ...owner,
      };
      if (loc) refEntry.loc = loc;
      if (node.rowContext) refEntry.rowContext = node.rowContext;
      refs.push(refEntry);
    }

    for (const child of node.children) serialize(child, depth + 1);
  };

  for (const { isMainFrame, forest } of renderedForests) {
    if (!isMainFrame && forest.length > 0 && !truncated) {
      lines.push('  iframe');
      length += 9;
    }
    const baseDepth = isMainFrame ? 1 : 2;
    for (const node of forest) serialize(node, baseDepth);
  }

  for (const notice of missingFrameNotices) {
    if (length + notice.length <= limit) {
      lines.push(notice);
      length += notice.length + 1;
    }
  }

  let viewportHandled = false;
  if (includeViewportHint && scope === 'only_within_viewport' && !truncated) {
    viewportHandled = true;
    const footer = viewportFooter(mainLayoutMetrics);
    if (footer && length + footer.length <= limit) lines.push(footer);
  }

  if (truncated) lines.push('  text "[Snapshot truncated; request a subtree or inspect a screenshot]"');

  const result = { snapshotVersion: 2, content: lines.join('\n'), refs };
  if (includeViewportHint) result.viewportHandled = viewportHandled;
  return result;
}
