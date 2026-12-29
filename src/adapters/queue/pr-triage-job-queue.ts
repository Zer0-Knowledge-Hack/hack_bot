import { QueueSendFailedError } from "../../domain/errors";
import type { PrTriageJobMessage } from "../../domain/entities";
import type { PrTriageQueue } from "../../domain/ports";

export interface PrTriageQueueSender {
  send(message: PrTriageJobMessage): Promise<unknown>;
}

export function createQueuePrTriageQueue(queue: PrTriageQueueSender): PrTriageQueue {
  return {
    async enqueue(message: PrTriageJobMessage): Promise<void> {
      try {
        await queue.send(message);
      } catch {
        throw new QueueSendFailedError("PR triage Queue.send failed");
      }
    },
  };
}
