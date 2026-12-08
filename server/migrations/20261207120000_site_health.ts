import { Knex } from 'knex';

// The daily site health check (src/site-health.service.ts) hides an approved entry whose site
// keeps failing, and restores it once the site passes again. These columns are separate from
// `status` so a hide never touches the moderation decision.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.string('health_failure').nullable();
    table.integer('health_failure_count').notNullable().defaultTo(0);
    table.timestamp('health_hidden_at').nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.dropColumn('health_hidden_at');
    table.dropColumn('health_failure_count');
    table.dropColumn('health_failure');
  });
}
