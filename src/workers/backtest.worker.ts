import { executeBacktestPipeline, type PriorRunHoldoutRef } from '../engine/backtestEngine';
import type { BacktestRequestConfig, DatasetRecord } from '../types/nautilab';

export interface WorkerRequestMessage {
  type: 'START';
  dataset: DatasetRecord;
  supportDatasets?: DatasetRecord[];
  config: BacktestRequestConfig;
  attemptNumber: number;
  priorRuns?: PriorRunHoldoutRef[];
}

export type WorkerResponseMessage =
  | { type: 'PROGRESS'; pct: number; stage: string }
  | { type: 'DONE'; run: ReturnType<typeof executeBacktestPipeline> }
  | { type: 'ERROR'; error: string };

self.onmessage = (event: MessageEvent<WorkerRequestMessage>) => {
  const msg = event.data;
  if (msg.type !== 'START') return;

  try {
    const run = executeBacktestPipeline(
      msg.dataset,
      msg.config,
      msg.attemptNumber,
      (pct, stage) => {
        const resp: WorkerResponseMessage = { type: 'PROGRESS', pct, stage };
        self.postMessage(resp);
      },
      { priorRuns: msg.priorRuns, supportDatasets: msg.supportDatasets }
    );
    const done: WorkerResponseMessage = { type: 'DONE', run };
    self.postMessage(done);
  } catch (err) {
    const errResp: WorkerResponseMessage = {
      type: 'ERROR',
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(errResp);
  }
};
