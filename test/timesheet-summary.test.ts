// Run: node --import tsx --test test/timesheet-summary.test.ts
// Fixtures only. The injected Axios adapter means no request can leave the process.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import axios, { AxiosError, AxiosHeaders } from "axios";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { KimaiClient } from "../src/services/kimai-client.js";
import { registerTools } from "../src/tools/index.js";

type Reply = { data: unknown; headers?: Record<string, string>; status?: number };
type Result = { isError?: boolean; structuredContent: Record<string, any>; content: Array<{ text: string }> };

async function connect(t: TestContext, reply: Reply) {
  const urls: URL[] = [];
  const kimai = new KimaiClient({
    baseUrl: "https://kimai.test",
    apiToken: "fixture-only",
    timeoutMs: 1000,
    allowDelete: false
  });
  // Replace only this fixture's transport. Keep the real URI and header parser
  // in the test without altering Axios defaults for concurrent callers.
  kimai["http"].defaults.adapter = async (config) => {
    urls.push(new URL(axios.getUri(config)));
    const response = {
      data: reply.data,
      status: reply.status ?? 200,
      statusText: "",
      headers: AxiosHeaders.from(reply.headers ?? {}),
      config
    };
    if (response.status >= 400) throw new AxiosError("refused", "ERR_BAD_RESPONSE", config, null, response);
    return response;
  };
  const server = new McpServer({ name: "fixture", version: "0" });
  registerTools(server, kimai);
  const client = new Client({ name: "fixture", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());
  const list = async (args: Record<string, unknown> = {}) =>
    (await client.callTool({ name: "kimai_list_timesheets", arguments: args })) as unknown as Result;
  return { client, list, urls };
}

const stopped = (id: number, duration: unknown, user: unknown = 1) => ({
  id,
  user,
  project: 2,
  activity: 3,
  begin: "2026-01-01T10:00:00-0800",
  end: "2026-01-01T11:00:00-0800",
  duration,
  description: `private note ${id}`
});
const running = (id: number, duration: unknown = 0, user: unknown = 1) => ({ ...stopped(id, duration, user), end: null });
const paging = (page: number, pages: number, total: number, size: number) => ({
  "x-page": String(page),
  "x-total-pages": String(pages),
  "x-total-count": String(total),
  "x-per-page": String(size)
});

test("a complete single page sums exactly and omits the records", async (t) => {
  const { list } = await connect(t, { data: [stopped(1, 3600), stopped(2, 0), stopped(3, 61, 9)], headers: paging(1, 1, 3, 50) });
  const result = await list({ view: "summary", response_format: "json" });
  const expected = {
    scope: "returned_page",
    total: 3,
    count: 3,
    page: 1,
    size: 50,
    has_more: false,
    total_pages: 1,
    covers_all_matches: true,
    duration_seconds: 3661,
    duration_count: 3,
    active_count: 0,
    missing_duration_count: 0,
    duration_complete: true,
    user_ids: [1, 9]
  };
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(JSON.parse(result.content[0].text), expected);
  assert(!JSON.stringify(result).includes("private note"));
});

test("running entries and unusable durations are excluded, counted, and never look complete", async (t) => {
  const { duration: _omitted, ...absent } = stopped(4, 0);
  const { end: _end, ...noEnd } = stopped(5, 500);
  const rows = [stopped(1, 100), running(2), running(3, 9999), noEnd, absent, ...[null, "60", -5, 1.5].map((d, i) => stopped(10 + i, d)), null];
  const { list } = await connect(t, { data: rows, headers: paging(1, 1, rows.length, 50) });
  const summary = (await list({ view: "summary" })).structuredContent;
  assert.equal(summary.duration_seconds, 100);
  assert.equal(summary.duration_count, 1);
  assert.equal(summary.active_count, 3);
  assert.equal(summary.missing_duration_count, 6);
  assert.equal(summary.duration_count + summary.active_count + summary.missing_duration_count, summary.count);
  assert.equal(summary.duration_complete, false);
  assert.equal(summary.covers_all_matches, true);
  assert.deepEqual(summary.user_ids, [1, null]);
});

test("a partial page keeps its paging metadata and never claims full coverage", async (t) => {
  const rows = [stopped(1, 10), stopped(2, 20)];
  const middle = await connect(t, { data: rows, headers: paging(2, 3, 6, 2) });
  const result = await middle.list({ view: "summary", page: 2, size: 2 });
  const { total, count, page, size, has_more, next_page, total_pages, covers_all_matches } = result.structuredContent;
  assert.deepEqual(
    { total, count, page, size, has_more, next_page, total_pages, covers_all_matches },
    { total: 6, count: 2, page: 2, size: 2, has_more: true, next_page: 3, total_pages: 3, covers_all_matches: false }
  );
  assert.match(result.content[0].text, /Page total only\. Check page 3 for more entries\./);

  const last = await connect(t, { data: rows, headers: paging(3, 3, 6, 2) });
  const end = await last.list({ view: "summary", page: 3, size: 2 });
  assert.equal(end.structuredContent.has_more, false);
  assert.equal(end.structuredContent.covers_all_matches, false);
  assert.match(end.content[0].text, /does not establish a total/);
});

test("missing or contradictory totals are not reported as complete", async (t) => {
  const rows = [stopped(1, 10), stopped(2, 20)];
  const bare = (await (await connect(t, { data: rows })).list({ view: "summary" })).structuredContent;
  assert.equal(bare.total, null);
  assert.equal(bare.covers_all_matches, false);

  // The server capped the page below the requested size and sent no page count.
  const capped = await connect(t, { data: rows, headers: { "x-total-count": "5", "x-per-page": "2" } });
  const partial = (await capped.list({ view: "summary", size: 500 })).structuredContent;
  assert.equal(partial.has_more, true);
  assert.equal(partial.next_page, 2);
  assert.equal(partial.covers_all_matches, false);

  const conflict = await connect(t, { data: rows, headers: paging(1, 1, 7, 50) });
  assert.equal((await conflict.list({ view: "summary" })).structuredContent.covers_all_matches, false);
});

test("an empty result is a proven zero only when Kimai reports zero", async (t) => {
  const { list } = await connect(t, { data: [], headers: paging(1, 1, 0, 50) });
  const summary = (await list({ view: "summary" })).structuredContent;
  assert.deepEqual(
    [summary.total, summary.count, summary.duration_seconds, summary.duration_complete, summary.covers_all_matches, summary.user_ids],
    [0, 0, 0, true, true, []]
  );
});

test("effective size controls unknown totals, an exact total closes the last full page", async (t) => {
  const data = [stopped(1, 10), stopped(2, 0)];
  const capped = await connect(t, { data, headers: { "x-per-page": "2" } });
  const open = (await capped.list({ size: 500, view: "summary" })).structuredContent;
  assert.deepEqual([open.size, open.next_page, open.has_more, open.covers_all_matches], [2, 2, true, false]);
  const exact = await connect(t, { data, headers: { "x-per-page": "2", "x-total-count": "2" } });
  const full = (await exact.list({ size: 500, view: "summary" })).structuredContent;
  assert.deepEqual([full.has_more, full.next_page, full.covers_all_matches], [false, undefined, true]);
});

test("conflicting or invalid page metadata never certifies a complete report", async (t) => {
  const data = [stopped(1, 10), stopped(2, 20)];
  for (const headers of [paging(1, 2, 2, 2), paging(1, 1, 2, 1), paging(1, 1, 7, 50)]) {
    const result = await (await connect(t, { data, headers })).list({ view: "summary" });
    assert.equal(result.structuredContent.covers_all_matches, false);
    assert.equal(result.structuredContent.pagination_consistent, false);
    assert.match(result.content[0].text, /Inconsistent paging/);
  }
  for (const headers of [paging(0, 1, 2, 2), paging(1, -1, 2, 2), paging(1, 1, -2, 2), paging(1, 1, 2, 0)]) {
    assert.equal((await (await connect(t, { data, headers })).list({ view: "summary" })).isError, true);
  }
});

test("a sum that loses integer precision is an error", async (t) => {
  const { list } = await connect(t, { data: [stopped(1, Number.MAX_SAFE_INTEGER), stopped(2, 1)] });
  const result = await list({ view: "summary" });
  assert.equal(result.isError, true);
  assert.equal("duration_seconds" in result.structuredContent, false);
});

test("the summary sends the same single request as the records view", async (t) => {
  const { list, urls } = await connect(t, { data: [], headers: paging(1, 1, 0, 25) });
  const filters = {
    page: 2, size: 25, user: "all", users: [4, 5], customers: [6], project: 7, activities: [8, 9],
    begin: "2026-01-01T00:00:00", end: "2026-02-01T00:00:00", modified_after: "2026-01-02T00:00:00",
    exported: false, active: false, billable: true, full: true, term: "x", order_by: "begin", order: "ASC", tags: ["a", "b"]
  };
  await list(filters);
  await list({ ...filters, view: "summary" });
  assert.equal(urls.length, 2);
  assert.equal(urls[1].href, urls[0].href);
  assert.equal(urls[1].searchParams.get("user"), "all");
  assert.equal(urls[1].searchParams.get("active"), "0");
  assert.deepEqual(urls[1].searchParams.getAll("tags[]"), ["a", "b"]);

  await list({ view: "summary" });
  assert.equal(urls[2].searchParams.has("user"), false, "the token-owner default must not be widened");
});

test("full records still identify the user", async (t) => {
  const { list } = await connect(t, { data: [stopped(1, 5, { id: 4, username: "a" }), stopped(2, 5, { id: 4 })], headers: paging(1, 1, 2, 50) });
  assert.deepEqual((await list({ view: "summary", full: true })).structuredContent.user_ids, [4]);
});

test("a body that is not a list, or an upstream failure, is an error and not a zero", async (t) => {
  for (const data of ["<html>sign in</html>", { message: "nope" }, null, ""]) {
    const result = await (await connect(t, { data })).list({ view: "summary" });
    assert.equal(result.isError, true);
    assert.equal("duration_seconds" in result.structuredContent, false);
  }
  const refused = await (await connect(t, { data: { message: "no" }, status: 403 })).list({ view: "summary" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /denied the request \(403\)/);
});

test("the default response is unchanged, explicit records match it, and other views are refused", async (t) => {
  const rows = [stopped(1, 10), running(2)];
  const { client, list, urls } = await connect(t, { data: rows, headers: paging(1, 2, 3, 2) });
  const expected = { total: 3, count: 2, page: 1, size: 2, items: rows, has_more: true, next_page: 2, total_pages: 2 };
  const implicit = await list({ size: 2, response_format: "json" });
  assert.deepEqual(implicit.structuredContent, expected);
  assert.equal(implicit.content[0].text, JSON.stringify(expected, null, 2));
  assert.deepEqual(await list({ size: 2, response_format: "json", view: "records" }), implicit);
  assert.match((await list({ size: 2 })).content[0].text, /^# Kimai Timesheets\n\nShowing 2 of 3 records on page 1\./);

  const before = urls.length;
  const invalid = await client.callTool({ name: "kimai_list_timesheets", arguments: { view: "totals" } }).catch(() => ({ isError: true }));
  assert.equal(invalid.isError, true);
  assert.equal(urls.length, before);

  const { tools } = await client.listTools();
  assert.equal(tools.length, 16);
  assert.deepEqual(tools.filter((tool) => "view" in (tool.inputSchema.properties ?? {})).map((tool) => tool.name), ["kimai_list_timesheets"]);
});
