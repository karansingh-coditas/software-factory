import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createApp } from "../src/app.js";

async function withServer(fn) {
  const server = createServer(createApp());
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}
const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("health", () => withServer(async (b) => {
  const r = await fetch(`${b}/health`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { status: "ok" });
}));

test("creates and lists todos in order", () => withServer(async (b) => {
  const a = await post(`${b}/todos`, { title: "milk" });
  assert.equal(a.status, 201);
  assert.deepEqual(await a.json(), { id: 1, title: "milk", done: false });
  await post(`${b}/todos`, { title: "eggs" });
  const list = await fetch(`${b}/todos`);
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), [{ id: 1, title: "milk", done: false }, { id: 2, title: "eggs", done: false }]);
}));

test("rejects a missing or blank title", () => withServer(async (b) => {
  for (const body of [{}, { title: "   " }]) {
    const r = await post(`${b}/todos`, body);
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: "title is required" });
  }
}));

test("each app has its own list", async () => {
  await withServer(async (b) => { await post(`${b}/todos`, { title: "x" }); });
  await withServer(async (b) => { assert.deepEqual(await (await fetch(`${b}/todos`)).json(), []); });
});
