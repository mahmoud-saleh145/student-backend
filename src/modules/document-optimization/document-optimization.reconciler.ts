import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';

import { pdfOptimizationSettings } from './document-optimization.constants';
import { DocumentOptimizationService } from './document-optimization.service';
import { PdfOptimizerRunner } from './pdf-optimizer.runner';

/**
 * Worker-only sweep for optimization rows whose job was lost.
 *
 * One database query per pass (default every 30 minutes) and no Redis traffic
 * unless something is actually stale, so it costs nothing measurable on
 * Upstash. Registered only where the document-optimization consumer runs.
 */
@Injectable()
export class DocumentOptimizationReconciler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DocumentOptimizationReconciler.name);
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;

  constructor(
    private readonly service: DocumentOptimizationService,
    private readonly runner: PdfOptimizerRunner,
  ) {}

  onApplicationBootstrap(): void {
    const every = pdfOptimizationSettings().reconcileEveryMs;
    const sweep = () => {
      this.service.requeueStale().catch((e) => this.logger.warn(`stale PDF optimization sweep failed: ${(e as Error).message}`));
      this.runner.sweepScratch().catch(() => undefined);
    };
    // Not at boot itself: BootRecovery and the processors come up first.
    this.first = setTimeout(sweep, 60_000);
    this.first.unref();
    this.timer = setInterval(sweep, every);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearTimeout(this.first);
    clearInterval(this.timer);
  }
}
