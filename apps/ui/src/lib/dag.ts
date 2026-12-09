import type { BoardEvent, DagSpec } from '@factory/observability';

export const nodeWidth = 156;
export const nodeHeight = 60;
const columnGap = 28;
const rowGap = 50;
const padding = 16;

interface DagLayout {
  nodes: (DagSpec['nodes'][number] & { depth: number; x: number; y: number })[];
  edges: (DagSpec['edges'][number] & { x1: number; y1: number; x2: number; y2: number })[];
  width: number;
  height: number;
}

export function layoutDag(dag: DagSpec): DagLayout {
  const depths = new Map(dag.nodes.map(node => [node.id, 0]));
  const incoming = new Map(dag.nodes.map(node => [node.id, 0]));
  const children = new Map(dag.nodes.map(node => [node.id, new Array<string>()]));
  for (const edge of dag.edges) {
    if (!incoming.has(edge.to) || !children.has(edge.from)) continue;
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
    children.get(edge.from)?.push(edge.to);
  }

  const queue = dag.nodes.filter(node => incoming.get(node.id) === 0).map(node => node.id);
  for (const id of queue) {
    for (const child of children.get(id) ?? []) {
      depths.set(child, Math.max(depths.get(child) ?? 0, (depths.get(id) ?? 0) + 1));
      const remaining = (incoming.get(child) ?? 0) - 1;
      incoming.set(child, remaining);
      if (remaining === 0) queue.push(child);
    }
  }

  const layers: DagSpec['nodes'][] = [];
  for (const node of dag.nodes) {
    const depth = depths.get(node.id) ?? 0;
    (layers[depth] ??= []).push(node);
  }

  const columns = Math.max(1, ...layers.map(layer => layer.length));
  const width = 2 * padding + columns * nodeWidth + (columns - 1) * columnGap;
  const height = 2 * padding + nodeHeight + Math.max(0, layers.length - 1) * (nodeHeight + rowGap);
  const nodes = layers.flatMap((layer, depth) => layer.map((node, column) => ({
    ...node,
    depth,
    x: (width - layer.length * nodeWidth - (layer.length - 1) * columnGap) / 2
      + column * (nodeWidth + columnGap),
    y: padding + depth * (nodeHeight + rowGap),
  })));
  const positions = new Map(nodes.map(node => [node.id, node]));
  const edges = dag.edges.flatMap(({ from, to }) => {
    const start = positions.get(from);
    const end = positions.get(to);
    if (!start || !end) return [];
    return [{ from, to, x1: start.x + nodeWidth / 2, y1: start.y + nodeHeight,
      x2: end.x + nodeWidth / 2, y2: end.y }];
  });
  return { nodes, edges, width, height };
}

export interface NodeStatus {
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
  attempts: number;
}

export function nodeStatuses(events: readonly BoardEvent[]): Record<string, NodeStatus> {
  const statuses = new Map<string, NodeStatus>();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.kind === 'dag.submitted') {
      for (const node of event.dag.nodes) {
        if (!statuses.has(node.id)) statuses.set(node.id, { status: 'pending', attempts: 0 });
      }
    }
    if (event.kind === 'node.started' || event.kind === 'node.finished') {
      statuses.set(event.nodeId, {
        status: event.kind === 'node.started' ? 'running' : event.status,
        attempts: Math.max(statuses.get(event.nodeId)?.attempts ?? 0, event.attempt),
      });
    }
  }
  return Object.fromEntries(statuses);
}
