/** The unclaimed-P0 alert against real Postgres: claims, repeat suppression, feed rows. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "../src/lib/db";
import { runP0Check } from "../src/lib/p0-alert";

export async function testP0Alert(): Promise<void> {
  const tag = `p0-${randomUUID().slice(0, 8)}`;
  const inserted = await sql()`
    insert into tasks (title, priority, created_at)
    values (${tag}, 0, now() - interval '10 minutes'),
           (${`P0 ${tag}`}, 1, now() - interval '10 minutes'),
           (${`P0 new ${tag}`}, 1, now())
    returning id::text as id
  `;
  const [first, second] = inserted.map((r) => String(r.id));
  const mine = new Set(inserted.map((r) => String(r.id)));
  const pushed: string[] = [];
  let up = false;
  const push = async (message: string) => (up ? Boolean(pushed.push(message)) : false);
  const feed = async () => Number((await sql()`
    select count(*)::int as n from events where agent_id = 'p0-watch-cloud' and title like ${`%${tag}%`}
  `)[0].n);
  const age = async (channel: string, interval: string) => {
    await sql()`update brief_alerts set last_sent_at = now() - ${interval}::interval
      where key = ${`p0-unclaimed:${channel}:${first}`}`;
  };
  try {
    const down = await runP0Check(push);
    assert.deepEqual(down.stale.filter((id) => mine.has(id)), [first, second]);
    assert.equal(down.feed, "sent");
    assert.equal(down.push, "failed");
    assert.equal(await feed(), 1);

    up = true;
    const retry = await runP0Check(push);
    assert.equal(retry.feed, "suppressed");
    assert.equal(retry.push, "sent");
    assert.equal(pushed.length, 1);

    assert.equal((await runP0Check(push)).push, "suppressed");
    await age("push", "59 minutes");
    assert.equal((await runP0Check(push)).push, "suppressed");
    await age("push", "61 minutes");
    await age("feed", "61 minutes");
    const again = await runP0Check(push);
    assert.equal(again.push, "sent");
    assert.equal(again.feed, "sent");
    assert.match(pushed[1], new RegExp(`#${first} `));
    assert.doesNotMatch(pushed[1], new RegExp(`#${second} `));
    assert.equal(await feed(), 2);

    await sql()`update tasks set claimed_at = now() where id::text = any(${[...mine]}::text[])`;
    assert.equal((await runP0Check(push)).stale.filter((id) => mine.has(id)).length, 0);
    assert.equal((await runP0Check(null)).stale.filter((id) => mine.has(id)).length, 0);
  } finally {
    await sql()`delete from tasks where id::text = any(${[...mine]}::text[])`;
    await sql()`delete from brief_alerts where key like 'p0-unclaimed:%'`;
    await sql()`delete from events where agent_id = 'p0-watch-cloud'`;
  }
}
