import assert from "node:assert/strict";
import { test } from "node:test";
import { Slots } from "./mail-slots.ts";

test("優先の待ちは通常より先に、優先どうし・通常どうしは先着順で枠を得る", async () => {
  const slots = new Slots(1);
  const held = await slots.acquire(1_000);
  const order: string[] = [];
  const wait = async (name: string, first: boolean) => {
    const release = await slots.acquire(1_000, first);
    order.push(name);
    release?.();
  };
  const all = [wait("本文1", false), wait("操作1", true), wait("本文2", false), wait("操作2", true)];
  held?.();
  await Promise.all(all);
  assert.deepEqual(order, ["操作1", "操作2", "本文1", "本文2"]);
});

test("時間切れになった待ちは列から外れ、残りの順番は変わらない", async () => {
  const slots = new Slots(1);
  const held = await slots.acquire(1_000);
  const expired = slots.acquire(5, true);
  const next = slots.acquire(1_000);
  assert.equal(await expired, null);
  held?.();
  const release = await next;
  assert.ok(release);
  release();
  assert.ok(await slots.acquire(5));
});
