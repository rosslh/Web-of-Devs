import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectKnex, Knex } from 'nestjs-knex';
import {
  checkSite,
  HealthResult,
  isNetworkFailure,
  HealthState,
  nextHealthState,
} from './site-health';

// Sites that are up whenever the internet is. If the checker can't reach most of them, the
// fault is on the checking side (DNS, egress, CA bundle) and the run records no failures.
// They are judged on reachability only (see isNetworkFailure), not on framing.
export const CANARY_URLS = [
  'https://www.google.com/generate_204',
  'https://www.cloudflare.com/',
  'https://github.com/',
];
const RETRY_DELAY_MS = 30_000;
const CONCURRENCY = 6;
const URL_SQL = 'coalesce(manual_website_url, website_url)';

type HealthRow = Pick<
  HealthState,
  'health_failure' | 'health_failure_count' | 'health_hidden_at'
> & {
  id: number;
  github_username: string;
  url: string | null;
};

@Injectable()
export class SiteHealthService {
  constructor(@InjectKnex() private readonly knex: Knex) {}

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async daily() {
    console.log('🔷 cron site health');
    try {
      await this.checkAll();
    } catch (err) {
      console.error('site health cron failed', err);
    }
  }

  // Checks every public entry, and every hidden one so it comes back once its site does.
  // All checks finish before anything is written, so a run that looks like an outage on the
  // checking side can be dropped whole.
  async checkAll() {
    const rows: HealthRow[] = await this.knex('user')
      .select(
        'id',
        'github_username',
        this.knex.raw(`${URL_SQL} as url`),
        'health_failure',
        'health_failure_count',
        'health_hidden_at',
      )
      .where({ status: 'approved', user_removed: false });

    // Checked before and after, so an outage that starts mid-run is caught too.
    const reachableBefore = await this.canCheck();

    const results: { row: HealthRow; result: HealthResult }[] = [];
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, rows.length) }, async () => {
        while (cursor < rows.length) {
          const row = rows[cursor++];
          try {
            results.push({ row, result: await this.check(row) });
          } catch (err) {
            console.error('🔴 site health check failed for', row.id, err);
          }
        }
      }),
    );

    const tally = {
      pass: 0,
      fail: 0,
      inconclusive: 0,
      unknown: 0,
      hidden: 0,
      restored: 0,
    };
    for (const { result } of results) tally[result.outcome]++;
    const outage = !reachableBefore || !(await this.canCheck());
    if (outage) {
      // A pass is still good evidence, so restores go ahead; failures are dropped.
      console.error(
        '🔴 site health: the canary sites were unreachable, so the problem is on the ' +
          'checking side; no failures were recorded',
      );
    }

    const now = new Date();
    for (const { row, result } of results) {
      if (outage && result.outcome === 'fail') continue;
      try {
        const { hidden, restored } = await this.apply(row, result, now);
        if (hidden) tally.hidden++;
        if (restored) tally.restored++;
      } catch (err) {
        console.error('🔴 site health update failed for', row.id, err);
      }
    }
    console.log('🟢 site health checked', JSON.stringify(tally));
  }

  // Whether this server can reach the internet well enough for failures to mean anything.
  private async canCheck(): Promise<boolean> {
    const results = await Promise.all(CANARY_URLS.map((url) => checkSite(url)));
    const reachable = results.filter((r) => !isNetworkFailure(r)).length;
    return reachable >= CANARY_URLS.length - 1;
  }

  private async check(row: HealthRow): Promise<HealthResult> {
    if (!row.url) return { outcome: 'fail', reason: 'no_url' };
    const result = await checkSite(row.url);
    if (result.outcome !== 'fail') return result;
    // A single failure may be a blip on either end; ask again before counting it.
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    return checkSite(row.url);
  }

  private async apply(row: HealthRow, result: HealthResult, now: Date) {
    const update = nextHealthState(row, result, now);
    let hidden = false;
    let restored = false;
    if (update) {
      // Guarded on the entry still being public at the URL that was checked.
      const changed = await this.knex('user')
        .update(update)
        .where({ id: row.id, status: 'approved', user_removed: false })
        .andWhereRaw(`${URL_SQL} is not distinct from ?`, [row.url]);
      hidden =
        changed > 0 &&
        Boolean(update.health_hidden_at && !row.health_hidden_at);
      restored =
        changed > 0 &&
        Boolean(row.health_hidden_at && !update.health_hidden_at);
    }

    const reason = result.outcome === 'pass' ? '' : ` ${result.reason}`;
    if (hidden)
      console.log(`🔴 hid ${row.github_username} (${row.id}):${reason}`);
    else if (restored)
      console.log(`🟢 restored ${row.github_username} (${row.id})`);
    else if (result.outcome !== 'pass') {
      console.log(
        `🟡 ${result.outcome} ${row.github_username} (${row.id}):${reason}`,
      );
    }
    return { hidden, restored };
  }
}
