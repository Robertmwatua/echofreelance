import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { PrismaClient } from '@prisma/client'

const ATTEMPTS = 5

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name)

  /**
   * A serverless database that has scaled to zero refuses the first connections while it
   * wakes. Prisma connects lazily on the first query, so an eager connect is an optimisation,
   * never a reason to fail boot: throwing here aborts the Nest bootstrap and the container
   * exits, turning a few seconds of cold start into a crash loop. Retry, then carry on and
   * let the first real query connect.
   */
  async onModuleInit() {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        await this.$connect()
        if (attempt > 1) this.logger.log(`Database reached on attempt ${attempt}.`)
        return
      } catch {
        if (attempt === ATTEMPTS) {
          this.logger.warn('Database unreachable at boot; serving and connecting on first query.')
          return
        }
        this.logger.warn(`Database unreachable (attempt ${attempt}/${ATTEMPTS}); retrying.`)
        await new Promise(resolve => setTimeout(resolve, attempt * 2000))
      }
    }
  }

  async onModuleDestroy() {
    await this.$disconnect()
  }
}
