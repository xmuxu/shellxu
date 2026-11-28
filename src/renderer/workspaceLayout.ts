import type { SplitLayoutNode } from '../shared/model';

export type WorkspaceNode =
  | (Extract<SplitLayoutNode, { type: 'pane' }> & { sessionId?: string })
  | (Omit<Extract<SplitLayoutNode, { type: 'split' }>, 'first' | 'second'> & {
      first: WorkspaceNode;
      second: WorkspaceNode;
    });

export const firstPaneId = (node: WorkspaceNode): string =>
  node.type === 'pane' ? node.id : firstPaneId(node.first);

export const paneEntries = (
  node: WorkspaceNode,
  rect = { left: 0, top: 0, width: 100, height: 100 },
): Array<{ pane: Extract<WorkspaceNode, { type: 'pane' }>; rect: typeof rect }> => {
  if (node.type === 'pane') return [{ pane: node, rect }];
  if (node.direction === 'vertical') {
    const firstWidth = rect.width * node.ratio;
    return [
      ...paneEntries(node.first, { ...rect, width: firstWidth }),
      ...paneEntries(node.second, {
        ...rect,
        left: rect.left + firstWidth,
        width: rect.width - firstWidth,
      }),
    ];
  }
  const firstHeight = rect.height * node.ratio;
  return [
    ...paneEntries(node.first, { ...rect, height: firstHeight }),
    ...paneEntries(node.second, {
      ...rect,
      top: rect.top + firstHeight,
      height: rect.height - firstHeight,
    }),
  ];
};

export const removePaneNode = (node: WorkspaceNode, paneId: string): WorkspaceNode | undefined => {
  if (node.type === 'pane') return node.id === paneId ? undefined : node;
  const first = removePaneNode(node.first, paneId);
  const second = removePaneNode(node.second, paneId);
  if (!first) return second;
  if (!second) return first;
  return { ...node, first, second };
};

/** Move an existing session to the right of a pane without duplicating its terminal. */
export function dockSessionRight(
  layout: WorkspaceNode,
  targetPaneId: string,
  sessionId: string,
  orderedSessionIds: string[],
  newId: () => string = () => crypto.randomUUID(),
): { layout: WorkspaceNode; paneId: string } | undefined {
  if (!orderedSessionIds.includes(sessionId)) return;
  let target = paneEntries(layout).find(({ pane }) => pane.id === targetPaneId)?.pane;
  if (!target) return;
  const source = paneEntries(layout).find(({ pane }) => pane.sessionId === sessionId)?.pane;
  let next = layout;
  if (source?.id === target.id) {
    const placed = new Set(paneEntries(layout).map(({ pane }) => pane.sessionId));
    const index = orderedSessionIds.indexOf(sessionId);
    const replacement = [
      ...orderedSessionIds.slice(0, index).reverse(),
      ...orderedSessionIds.slice(index + 1),
    ].find((id) => !placed.has(id));
    if (!replacement) return;
    target = { ...target, sessionId: replacement, profileId: undefined };
  } else if (source) {
    next = removePaneNode(next, source.id)!;
  }
  const replace = (node: WorkspaceNode, value: WorkspaceNode): WorkspaceNode =>
    node.type === 'pane'
      ? node.id === targetPaneId
        ? value
        : node
      : { ...node, first: replace(node.first, value), second: replace(node.second, value) };
  if (!target.sessionId) {
    return {
      layout: replace(next, { ...target, sessionId, profileId: undefined }),
      paneId: target.id,
    };
  }
  if (paneEntries(next).length >= 4) return;
  const paneId = newId();
  return {
    layout: replace(next, {
      type: 'split',
      id: newId(),
      direction: 'vertical',
      ratio: 0.5,
      first: target,
      second: { type: 'pane', id: paneId, sessionId },
    }),
    paneId,
  };
}

const assignUnplacedSessions = (node: WorkspaceNode, sessionIds: string[]): WorkspaceNode => {
  if (node.type === 'pane') {
    if (node.sessionId || sessionIds.length === 0) return node;
    return { ...node, sessionId: sessionIds.shift() };
  }
  return {
    ...node,
    first: assignUnplacedSessions(node.first, sessionIds),
    second: assignUnplacedSessions(node.second, sessionIds),
  };
};

/** Close a session's pane, collapse its split branch, and fill any vacancy with another open tab. */
export const closeSessionPane = (
  layout: WorkspaceNode,
  sessionId: string,
  remainingSessionIds: string[],
): WorkspaceNode => {
  const target = paneEntries(layout).find(({ pane }) => pane.sessionId === sessionId)?.pane;
  if (!target) return layout;

  const panes = paneEntries(layout);
  let next: WorkspaceNode;
  if (panes.length > 1) {
    next = removePaneNode(layout, target.id) || layout;
  } else {
    next = { ...target, sessionId: undefined, profileId: undefined };
  }

  const assigned = new Set(
    paneEntries(next)
      .map(({ pane }) => pane.sessionId)
      .filter(Boolean),
  );
  const unplaced = remainingSessionIds.filter((id) => !assigned.has(id));
  return assignUnplacedSessions(next, unplaced);
};

/** Pick the closest surviving pane after closing a session (right first, then left). */
export const adjacentSessionId = (
  layout: WorkspaceNode,
  sessionId: string,
  remainingSessionIds: string[],
): string | undefined => {
  const panes = paneEntries(layout);
  const index = panes.findIndex(({ pane }) => pane.sessionId === sessionId);
  if (index < 0) return undefined;
  const remaining = new Set(remainingSessionIds);
  for (let distance = 1; distance < panes.length; distance++) {
    const right = panes[index + distance]?.pane.sessionId;
    if (right && remaining.has(right)) return right;
    const left = panes[index - distance]?.pane.sessionId;
    if (left && remaining.has(left)) return left;
  }
  return undefined;
};
