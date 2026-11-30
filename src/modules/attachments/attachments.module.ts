import { Module } from '@nestjs/common';

import { DevicesModule } from '../devices/devices.module';
import { DocumentOptimizationModule } from '../document-optimization/document-optimization.module';

import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';

@Module({
  imports: [DevicesModule, DocumentOptimizationModule],
  controllers: [AttachmentsController],
  providers: [AttachmentsService],
  exports: [AttachmentsService],
})
export class AttachmentsModule {}
