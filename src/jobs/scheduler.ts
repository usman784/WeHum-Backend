import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { env } from '../config/env';
import { K, REDIS } from '../infra/redis';
import { QUEUES, QueueService } from './queues';

const LEASE_MS = 15_000, RENEW_MS = 5_000;

/** Leader-elected scheduler (APP_ROLE=scheduler): one pod holds `scheduler:leader` and registers the repeatable jobs (spec §8.7). */
@Injectable()
export class SchedulerService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger('Scheduler');
  private readonly podId = randomUUID();
  private timer?: NodeJS.Timeout;
  private leader = false;

  constructor(@Inject(REDIS) private readonly redis: Redis, private readonly queues: QueueService) {}

  onModuleInit() { if (env.APP_ROLE === 'scheduler') void this.start(); }

  isLeader() { return this.leader; }

  async start() {
    await this.tick();
    this.timer = setInterval(() => void this.tick(), RENEW_MS);
  }

  /** `SET NX PX` to take the lease, extend it while we hold it. */
  async tick() {
    try {
      const got = await this.redis.set(K.leader, this.podId, 'PX', LEASE_MS, 'NX');
      const holds = got === 'OK' || (await this.redis.get(K.leader)) === this.podId;
      if (holds && got !== 'OK') await this.redis.pexpire(K.leader, LEASE_MS);
      if (holds && !this.leader) { this.leader = true; this.log.log('became leader'); await this.register(); }
      if (!holds && this.leader) { this.leader = false; this.log.log('lost leadership'); }
    } catch (e) { this.log.warn(`leader tick failed: ${(e as Error).message}`); }
  }

  /** Idempotent: re-registering the same scheduler id just updates it. */
  async register() {
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('catalog.publishDue', { every: 60_000 }, { name: 'catalog.publishDue', opts: { removeOnComplete: 100, removeOnFail: 500 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('analytics.rollup', { pattern: '5 * * * *' }, { name: 'analytics.rollup', opts: { removeOnComplete: 48, removeOnFail: 100 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('analytics.final', { pattern: '30 0 * * *' }, { name: 'analytics.rollup', opts: { removeOnComplete: 7, removeOnFail: 100 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('data.lifecycle', { pattern: '0 3 * * *' }, { name: 'data.lifecycle', opts: { removeOnComplete: 7, removeOnFail: 100 } });
    // at second 0 of each minute: reminders go out at 07:00:00, not up to a minute late (an `every` interval keeps its start's offset)
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('push.minute', { pattern: '* * * * *' }, { name: 'push.minute', opts: { removeOnComplete: 100, removeOnFail: 500 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('newsletter.sync', { every: 60_000 }, { name: 'newsletter.sync', opts: { removeOnComplete: 50, removeOnFail: 200 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('push.trial', { pattern: '0 9 * * *' }, { name: 'push.trial', opts: { removeOnComplete: 30, removeOnFail: 100 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('bugfix.sweep', { every: 300_000 }, { name: 'bugfix.sweep', opts: { removeOnComplete: 20, removeOnFail: 100 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('bugreports.purge', { pattern: '30 3 * * *' }, { name: 'bugreports.purge', opts: { removeOnComplete: 7, removeOnFail: 100 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('members.renew', { pattern: '15 * * * *' }, { name: 'members.renew', opts: { removeOnComplete: 48, removeOnFail: 100 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('rc.reconcile', { every: 86_400_000 }, { name: 'rc.reconcile', opts: { removeOnComplete: 30, removeOnFail: 100 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('beta.expire', { every: 60_000 }, { name: 'beta.expire', opts: { removeOnComplete: 50, removeOnFail: 200 } });
    await this.queues.queue(QUEUES.cron).upsertJobScheduler('counters.flush', { every: 60_000 }, { name: 'counters.flush', opts: { removeOnComplete: 100, removeOnFail: 500 } });
  }

  async onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    if (this.leader && (await this.redis.get(K.leader).catch(() => null)) === this.podId) await this.redis.del(K.leader).catch(() => 0);
  }
}
