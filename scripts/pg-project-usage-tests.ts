import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getUsageSummary, ingestUsageBatch } from "../src/lib/usage-store";

export async function testProjectUsage() {
  const source = "test-" + randomUUID();
  const now = new Date(Date.now()-1000).toISOString();
  const past = new Date(Date.now()-7200000).toISOString();
  const start = new Date(Date.now()-86400000).toISOString();
  const read = () => getUsageSummary({since:start, until:now});
  const send = (id:string, at:string, fresh:number) =>
    ingestUsageBatch({facts:[], snapshot:{account_id:"project-usage:"+id, collected_at:at,
      quota_detail:{version:1, provider:"codex", status:"observed", since:start, until:at,
        projects:[{project:"portal",fresh,cached:4,output:7,records:2}],
        quotas:[{window_minutes:300, used_percent:46, origin:"observed",
          observed_at:at, resets_at:new Date(Date.now()+3600000).toISOString()}]}}});
  const before = await read();
  await send(source,now,32);
  await send(source,now,32);
  await send(source,past,9);
  await send(source+"-old",past,12);
  const after = await read();
  const feeds = after.project_usage!.filter(x=>x.source.startsWith(source));
  assert.equal(feeds.length,2);
  assert.equal(feeds.find(x=>x.source===source)?.scan?.projects[0].fresh,32);
  assert.equal(feeds.find(x=>x.source===source)?.scan?.quotas[0].used_percent,46);
  assert.equal(feeds.find(x=>x.source===source+"-old")?.scan?.quotas[0].used_percent,null);
  assert.deepEqual(after.fleet,before.fleet);
  assert.deepEqual(after.providers,before.providers);
  assert.equal(after.collected_at,before.collected_at);
}
