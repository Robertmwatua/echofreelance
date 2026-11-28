import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { PrismaClient } from '@prisma/client'

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name)

  /**
   * Connect eagerly so the first request is not the one paying for it, but never block boot
   * on it. Nest aborts the whole bootstrap if this throws, so a database still waking from
   * zero would stop the API listening at all — and the platform then fails the deploy for
   * not binding a port. Prisma connects lazily on the first query, so losing this race costs
   * one slow request, not an outage. Retrying here is also pointless for the same reason,
   * and it delays the port by however long the backoff runs.
   */
  async onModuleInit() {
    try {
      await this.$connect()
    } catch {
      this.logger.warn('Database not reachable at boot; connecting on the first query instead.')
    }
  }

  async onModuleDestroy() {
    await this.$disconnect()
  }
}
