import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';

import { QUEUE_NAMES } from '../../jobs/queue.constants';

import { DocumentOptimizationService } from './document-optimization.service';
import { PdfOptimizerRunner } from './pdf-optimizer.runner';

/**
 * Post-upload PDF optimization. Imported by the upload registration modules
 * (attachments, library) to enqueue, and by the jobs module, whose worker-only
 * consumer does the work. See document-optimization.constants.ts.
 */
@Module({
  imports: [BullModule.registerQueue({ name: QUEUE_NAMES.documentOptimization })],
  providers: [DocumentOptimizationService, PdfOptimizerRunner],
  exports: [DocumentOptimizationService, PdfOptimizerRunner],
})
export class DocumentOptimizationModule {}
