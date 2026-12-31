import type { BoardEvent, DagSpec, StreamChunk } from '@factory/observability';

type Payload<T, Extra extends string = never> = T extends unknown
  ? Omit<T, 'runId' | 'seq' | 'ts' | Extra>
  : never;
type Timed<T> = [offset: number, item: T];

interface Fixture {
  id: string;
  live?: boolean;
  /** 32-char lowercase hex Cloud Trace id for this fixture run. */
  traceId?: string;
  events: Timed<Payload<BoardEvent>>[];
  streams: Record<string, Timed<Payload<StreamChunk, 'nodeId'>>[]>;
}

const passingDag: DagSpec = {
  runId: 'passing',
  nodes: [
    { id: 'coordinator', role: 'coordinator', model: 'planner' },
    { id: 'builder-api', role: 'builder', model: 'builder', fileScope: ['src/api'] },
    { id: 'builder-ui', role: 'builder', model: 'builder', fileScope: ['src/ui'] },
    { id: 'verify-api', role: 'verifier', model: 'verifier' },
    { id: 'verify-ui', role: 'verifier', model: 'verifier' },
    { id: 'reviewer', role: 'reviewer', model: 'reviewer' },
  ],
  edges: [
    { from: 'coordinator', to: 'builder-api' }, { from: 'coordinator', to: 'builder-ui' },
    { from: 'builder-api', to: 'verify-api' }, { from: 'builder-ui', to: 'verify-ui' },
    { from: 'verify-api', to: 'reviewer' }, { from: 'verify-ui', to: 'reviewer' },
  ],
};

const liveDag: DagSpec = {
  runId: 'live',
  nodes: [
    { id: 'coordinator', role: 'coordinator', model: 'planner' },
    { id: 'builder', role: 'builder', model: 'builder' },
  ],
  edges: [{ from: 'coordinator', to: 'builder' }],
};

export const fixtures: Fixture[] = [
  {
    id: 'passing',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    events: [
      [0, { kind: 'run.queued', requestId: 'req-1', repo: 'factory/catalog', title: 'Add catalog filters' }],
      [100, { kind: 'dag.submitted', dag: passingDag }],
      [200, { kind: 'node.started', nodeId: 'coordinator', attempt: 1 }],
      [400, { kind: 'node.message', nodeId: 'coordinator', text: 'Split API and UI work so the builders can run in parallel.' }],
      [500, { kind: 'node.finished', nodeId: 'coordinator', status: 'passed', attempt: 1 }],
      [600, { kind: 'node.started', nodeId: 'builder-api', attempt: 1 }],
      [600, { kind: 'node.started', nodeId: 'builder-ui', attempt: 1 }],
      [900, { kind: 'node.check', nodeId: 'builder-api', check: 'typecheck', passed: false, failureType: 'typecheck' }],
      [950, { kind: 'node.finished', nodeId: 'builder-api', status: 'failed', attempt: 1 }],
      [1000, { kind: 'node.started', nodeId: 'builder-api', attempt: 2 }],
      [1050, { kind: 'node.message', nodeId: 'builder-ui', to: 'verify-ui', text: 'The filter controls are ready for verification.' }],
      [1100, { kind: 'node.finished', nodeId: 'builder-ui', status: 'passed', attempt: 1 }],
      [1150, { kind: 'node.started', nodeId: 'verify-ui', attempt: 1 }],
      [1200, { kind: 'node.check', nodeId: 'builder-api', check: 'typecheck', passed: true }],
      [1250, { kind: 'node.finished', nodeId: 'builder-api', status: 'passed', attempt: 2 }],
      [1300, { kind: 'node.started', nodeId: 'verify-api', attempt: 1 }],
      [1400, { kind: 'node.finished', nodeId: 'verify-ui', status: 'passed', attempt: 1 }],
      [1500, { kind: 'node.finished', nodeId: 'verify-api', status: 'passed', attempt: 1 }],
      [1600, { kind: 'node.started', nodeId: 'reviewer', attempt: 1 }],
      [1750, { kind: 'node.message', nodeId: 'reviewer', to: 'coordinator', text: 'Verified both branches and approved the change.' }],
      [1800, { kind: 'node.finished', nodeId: 'reviewer', status: 'passed', attempt: 1 }],
      [1900, { kind: 'run.finished', status: 'passed' }],
    ],
    streams: {
      coordinator: [[400, { type: 'text', text: 'Planning two parallel branches.' }], [500, { type: 'done', status: 'ok' }]],
      'builder-api': [
        [800, { type: 'tool_call', name: 'typecheck', input: 'Check catalog API' }],
        [900, { type: 'tool_result', name: 'typecheck', output: 'Filter type mismatch', isError: true }],
        [1100, { type: 'text', text: 'Corrected the filter type on the second attempt.' }],
        [1200, { type: 'usage', model: 'builder', inputTokens: 2000, cachedInputTokens: 500, outputTokens: 300, costUsd: 0.024 }],
        [1250, { type: 'done', status: 'ok' }],
      ],
      'builder-ui': [[1050, { type: 'text', text: 'Added filter controls.' }], [1100, { type: 'done', status: 'ok' }]],
      'verify-ui': [[1350, { type: 'text', text: 'Verified keyboard controls.' }], [1400, { type: 'done', status: 'ok' }]],
      'verify-api': [[1450, { type: 'text', text: 'Verified the filter responses.' }], [1500, { type: 'done', status: 'ok' }]],
      reviewer: [[1750, { type: 'text', text: 'Approved both branches.' }], [1800, { type: 'done', status: 'ok' }]],
    },
  },
  {
    id: 'failed',
    traceId: '0af7651916cd43dd8448eb211c80319c',
    events: [
      [0, { kind: 'run.queued', requestId: 'req-2', repo: 'factory/catalog', title: 'Migrate inventory indexing' }],
      [500, { kind: 'dag.rejected', reasons: ['Builder file scopes overlap.'] }],
      [600, { kind: 'run.finished', status: 'failed' }],
    ],
    streams: {},
  },
  {
    id: 'live',
    live: true,
    traceId: 'b7ad6b7169203331e4b1a2c3d4e5f601',
    events: [
      [0, { kind: 'run.queued', requestId: 'req-3', repo: 'factory/catalog', title: 'Improve search empty states' }],
      [0, { kind: 'dag.submitted', dag: liveDag }],
      [0, { kind: 'node.started', nodeId: 'coordinator', attempt: 1 }],
      [2500, { kind: 'node.message', nodeId: 'coordinator', to: 'builder', text: 'Add guidance for searches with no results.' }],
      [3000, { kind: 'node.finished', nodeId: 'coordinator', status: 'passed', attempt: 1 }],
      [4000, { kind: 'node.started', nodeId: 'builder', attempt: 1 }],
      [9000, { kind: 'node.message', nodeId: 'builder', to: 'coordinator', text: 'Found the shared search results component.' }],
      [20000, { kind: 'node.message', nodeId: 'builder', to: 'coordinator', text: 'The empty state now suggests clearing filters or changing the query.' }],
      [35000, { kind: 'node.check', nodeId: 'builder', check: 'typecheck', passed: true }],
      [44000, { kind: 'node.message', nodeId: 'builder', text: 'Verified the empty state with and without filters.' }],
      [55000, { kind: 'node.finished', nodeId: 'builder', status: 'passed', attempt: 1 }],
      [57000, { kind: 'run.finished', status: 'passed' }],
    ],
    streams: {
      coordinator: [[0, { type: 'text', text: 'Reading the request.' }], [3000, { type: 'done', status: 'ok' }]],
      builder: [
        [4000, { type: 'text', text: 'Inspecting the search results. ' }],
        [7500, { type: 'text', text: 'Looking for the empty state.' }],
        [9000, { type: 'tool_call', name: 'search', input: 'SearchResults' }],
        [12500, { type: 'tool_result', name: 'search', output: 'src/search/SearchResults.tsx', isError: false }],
        [20000, { type: 'text', text: 'Added query and filter guidance.' }],
        [28000, { type: 'tool_call', name: 'typecheck', input: 'Check updated search component' }],
        [35000, { type: 'tool_result', name: 'typecheck', output: 'Typecheck passed', isError: false }],
        [44000, { type: 'text', text: 'Verified the empty state for both search paths.' }],
        [52000, { type: 'usage', model: 'builder', inputTokens: 1200, cachedInputTokens: 300, outputTokens: 180, costUsd: 0.013 }],
        [55000, { type: 'done', status: 'ok' }],
      ],
    },
  },
];
