import assert from 'node:assert/strict';
import test from 'node:test';
import { captureSnapshot } from './snapshot.mjs';

function makePage(handlers, childTargets = new Map()) {
  return {
    childTargets,
    view: {
      webContents: {
        debugger: {
          async sendCommand(method, params = {}, sessionId) {
            const key = sessionId ? `${sessionId}:${method}` : method;
            const fn = handlers[key] ?? handlers[method];
            if (!fn) throw new Error(`Unexpected CDP command: ${key}`);
            return fn(params, sessionId);
          },
        },
      },
    },
  };
}

test('snapshot v2 compacts blank text and single-child unnamed containers while preserving sibling groups', async () => {
  const page = makePage({
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main-frame' }, childFrames: [] } }),
    'Accessibility.getFullAXTree': () => ({
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Demo' }, backendDOMNodeId: 1, childIds: ['2', '3', '8'] },
        { nodeId: '2', role: { value: 'generic' }, childIds: ['4'] }, // single-child unnamed container -> unwrap
        { nodeId: '4', role: { value: 'button' }, name: { value: 'Continue' }, backendDOMNodeId: 10 },
        { nodeId: '3', role: { value: 'generic' }, childIds: ['5', '6'] }, // multi-child unnamed container -> keep grouping
        { nodeId: '5', role: { value: 'StaticText' }, name: { value: '   \u00a0\u200b  ' }, backendDOMNodeId: 11 }, // blank text -> drop
        { nodeId: '6', role: { value: 'StaticText' }, name: { value: 'Group item' }, backendDOMNodeId: 12 },
        { nodeId: '8', role: { value: 'generic' }, childIds: ['9', '10'] },
        { nodeId: '9', role: { value: 'button' }, name: { value: 'Cancel' }, backendDOMNodeId: 13 },
        { nodeId: '10', role: { value: 'button' }, name: { value: 'Cancel' }, backendDOMNodeId: 14 }, // duplicate name -> no stable loc
      ],
    }),
  });

  const result = await captureSnapshot(page, { includeStableLocator: true });
  assert.equal(result.snapshotVersion, 2);
  assert.doesNotMatch(result.content, /\u00a0|\u200b/);
  assert.match(result.content, /button "Continue" \[ref=\d+, loc=role:button\[name="Continue"\]\]/);
  const cont = result.refs.find(r => r.name === 'Continue');
  assert.equal(cont.frameProvenance, 'page');
  assert.equal('frameId' in cont, false);
  assert.equal(cont.loc, 'role:button[name="Continue"]');

  // Duplicate buttons must not receive ambiguous locators.
  const cancels = result.refs.filter(r => r.name === 'Cancel');
  assert.equal(cancels.length, 2);
  for (const item of cancels) assert.equal(item.loc, undefined);
});

test('snapshot v2 supports interactiveOnly, viewport hints, frameId subtree scoping and rowContext verification', async () => {
  const childTargets = new Map([
    ['oopif-sess', { targetInfo: { targetId: 'oopif-1', type: 'iframe', url: 'https://embed.example' } }],
  ]);
  const page = makePage({
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main-frame' }, childFrames: [] } }),
    'Accessibility.getFullAXTree': () => ({
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Table' }, backendDOMNodeId: 1, childIds: ['2', '3'] },
        { nodeId: '2', role: { value: 'StaticText' }, name: { value: 'Plain paragraph' }, backendDOMNodeId: 2 },
        { nodeId: '3', role: { value: 'Row' }, backendDOMNodeId: 30, childIds: ['4', '5'] },
        { nodeId: '4', role: { value: 'StaticText' }, name: { value: 'Order #42' }, backendDOMNodeId: 31 },
        { nodeId: '5', role: { value: 'button' }, name: { value: 'Approve' }, backendDOMNodeId: 32 },
      ],
    }),
    'oopif-sess:Accessibility.getFullAXTree': () => ({
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Embed' }, backendDOMNodeId: 1, childIds: ['2'] },
        { nodeId: '2', role: { value: 'button' }, name: { value: 'Run iframe action' }, backendDOMNodeId: 32 }, // same backendNodeId as main frame!
      ],
    }),
    'Page.getLayoutMetrics': () => ({
      cssVisualViewport: { pageY: 200, clientWidth: 1000, clientHeight: 600 },
      cssContentSize: { width: 1000, height: 1800 },
    }),
    'DOMSnapshot.captureSnapshot': () => ({
      documents: [{
        scrollOffsetX: 0,
        scrollOffsetY: 0,
        nodes: { backendNodeId: [1, 2, 30, 31, 32] },
        layout: {
          nodeIndex: [0, 1, 2, 3, 4],
          bounds: [[0, 0, 1000, 1800], [10, 10, 200, 20], [0, 50, 900, 40], [10, 55, 100, 20], [200, 55, 80, 28]],
        },
      }],
    }),
  }, childTargets);

  const viewportSnap = await captureSnapshot(page, {
    scope: 'only_within_viewport',
    interactiveOnly: true,
    includeViewportHint: true,
    includeStableLocator: true,
  });
  assert.equal(viewportSnap.viewportHandled, true);
  assert.match(viewportSnap.content, /200px above and 1000px below/);
  assert.doesNotMatch(viewportSnap.content, /Plain paragraph/);
  const approve = viewportSnap.refs.find(r => r.name === 'Approve');
  assert.ok(approve?.rowContext);
  const iframeBtn = viewportSnap.refs.find(r => r.name === 'Run iframe action');
  assert.equal(iframeBtn.frameProvenance, 'frame');
  assert.equal(iframeBtn.frameId, 'oopif-1');

  // Disambiguate repeated backendNodeId=32 using frameId.
  const sub = await captureSnapshot(page, { scope: 'subtree', root: 32, frameId: 'oopif-1' });
  assert.match(sub.content, /Run iframe action/);
  assert.doesNotMatch(sub.content, /Approve/);

  // Row context check.
  const rowOk = await captureSnapshot(page, { scope: 'subtree', root: 32, frameId: '', expectedRowContext: approve.rowContext });
  assert.equal(rowOk.rowMatches, true);
  const rowBad = await captureSnapshot(page, { scope: 'subtree', root: 32, frameId: '', expectedRowContext: 'deadbeef' });
  assert.equal(rowBad.rowMatches, false);
});

test('snapshot v2 fast-path maxResultLength=1 checks control without fetching AX tree', async () => {
  let controlChecked = false;
  const page = makePage({});
  const result = await captureSnapshot(page, { maxResultLength: 1 }, async () => { controlChecked = true; });
  assert.equal(controlChecked, true);
  assert.equal(result.snapshotVersion, 2);
  assert.equal(result.content, 'root');
  assert.deepEqual(result.refs, []);
});
