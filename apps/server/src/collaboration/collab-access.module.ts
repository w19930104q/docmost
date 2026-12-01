import { Global, Module } from '@nestjs/common';
import { CollabAccessService } from './services/collab-access.service';
import { CollaborationModule } from './collaboration.module';

@Global()
@Module({
  imports: [CollaborationModule],
  providers: [CollabAccessService],
  exports: [CollabAccessService],
})
export class CollabAccessModule {}
