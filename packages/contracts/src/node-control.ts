export const NODE_PROTOCOL_VERSION = 1;
export const NODE_REPOSITORY = 'ZenEcho/relay-node';
export type NodeAction = 'pause' | 'resume' | 'check_update' | 'cancel_update';
export type NodeUpdatePhase =
  | 'queued'
  | 'draining'
  | 'checking'
  | 'downloading'
  | 'installing'
  | 'restarting'
  | 'current'
  | 'completed'
  | 'failed'
  | 'rolled_back'
  | 'cancelled';
export type NodeUpdateStatus = {
  id: string;
  phase: NodeUpdatePhase;
  requestedAt: string;
  updatedAt: string;
  version?: string;
  previousVersion?: string;
  error?: string;
};
export type NodeCommand = {
  id: string;
  action: NodeAction;
  revision: number;
  at: string;
};
export type NodeControl = {
  drainOrderIds?: string[];
  revision: number;
  desiredState: 'running' | 'paused';
  update?: NodeUpdateStatus;
  command?: NodeCommand;
};

export type WorkerMetadata = {
  metrics?: import('../../runtime/src/system-metrics.js').SystemMetrics;
  version: string;
  protocolVersion: number;
  platform: string;
  arch: string;
  transportReady: boolean;
  paymentRuntime: 'on_demand' | 'unavailable';
  standaloneCredits?: boolean;
  // 节点能力位。控制台只在看到升级能力后才派发 workflow.operation='upgrade' 的单。
  capabilities?: { upgrade?: boolean };
  // 扁平写法，兼容按单一字段读取心跳的控制台版本。
  supportsUpgrade?: boolean;
  inFlightCount: number;
  runtimeState: string;
};
