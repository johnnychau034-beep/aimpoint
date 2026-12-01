// Run with `pnpm test` (node --test). The Aimpoint webhook -> Claude scheduled task relay helpers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  FIRE_EVENTS,
  MAX_FIRE_TEXT,
  DEFAULT_COOLDOWN_SECONDS,
  slotEnvName,
  slotConfig,
  cooldownSeconds,
  verifySignature,
  taskKeyOf,
  fireText,
} from "./claude-relay-core.ts";

const sign = (secret, ts, body) => `sha256=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;

test("slot names map to env names and reject anything else", () => {
  assert.equal(slotEnvName("game-engine"), "GAME_ENGINE");
  assert.equal(slotEnvName("review_1"), "REVIEW_1");
  assert.equal(slotEnvName("../x"), null);
  assert.equal(slotEnvName(""), null);
  assert.equal(slotEnvName("a".repeat(41)), null);
});

test("a slot is configured only with all three values and a trig_ id", () => {
  const env = { RELAY_ENGINE_WEBHOOK_SECRET: "s", RELAY_ENGINE_TRIGGER_ID: "trig_01Abc", RELAY_ENGINE_TOKEN: "sk-ant-oat01-x" };
  assert.deepEqual(slotConfig("engine", env), { slot: "ENGINE", secret: "s", triggerId: "trig_01Abc", token: "sk-ant-oat01-x" });
  assert.equal(slotConfig("engine", { ...env, RELAY_ENGINE_TOKEN: "" }), null);
  assert.equal(slotConfig("engine", { ...env, RELAY_ENGINE_TRIGGER_ID: "trig_01/../x" }), null);
  assert.equal(slotConfig("review", env), null);
});

test("cooldown defaults and accepts 0", () => {
  assert.equal(cooldownSeconds({}), DEFAULT_COOLDOWN_SECONDS);
  assert.equal(cooldownSeconds({ RELAY_COOLDOWN_SECONDS: "0" }), 0);
  assert.equal(cooldownSeconds({ RELAY_COOLDOWN_SECONDS: "-5" }), DEFAULT_COOLDOWN_SECONDS);
});

test("signature check matches Aimpoint's webhook signing", () => {
  const body = JSON.stringify({ type: "task.assigned" });
  const ts = "1764600000";
  const now = 1764600010;
  assert.deepEqual(verifySignature("secret", ts, body, sign("secret", ts, body), now), { ok: true });
  assert.equal(verifySignature("other", ts, body, sign("secret", ts, body), now).ok, false);
  assert.equal(verifySignature("secret", ts, body + " ", sign("secret", ts, body), now).ok, false);
  assert.equal(verifySignature("secret", ts, body, sign("secret", ts, body), now + 1000).ok, false);
  assert.equal(verifySignature("secret", null, body, sign("secret", ts, body), now).ok, false);
  assert.equal(verifySignature("secret", ts, body, "sha256=abc", now).ok, false);
});

test("which events start a run", () => {
  for (const e of ["task.assigned", "task.handoff", "task.resumed", "task.ready", "task.triage", "task.mentioned"]) assert.ok(FIRE_EVENTS.has(e), e);
  assert.ok(!FIRE_EVENTS.has("ping"));
  assert.ok(!FIRE_EVENTS.has("task.stopped"));
});

test("fire text names the task and carries Aimpoint's prompt, within the limit", () => {
  const ev = { bot: { name: "Game Engine Bot" }, org: { name: "TestLab" }, task: { key: "GAME-58", title: "ENG-51 loader" }, prompt: "Do the work.", followUp: true };
  assert.equal(taskKeyOf(ev), "GAME-58");
  assert.equal(taskKeyOf({ task: null }), null);
  const t = fireText(ev, "task.handoff");
  assert.match(t, /^Aimpoint event: task.handoff\nTask: GAME-58 "ENG-51 loader"\nBot: Game Engine Bot\nWorkspace: TestLab\nFollow-up:/);
  assert.ok(t.endsWith("Do the work."));
  const long = fireText({ ...ev, prompt: "x".repeat(200_000) }, "task.assigned");
  assert.ok(long.length <= MAX_FIRE_TEXT);
  assert.match(long, /\[cut: read the task with get_task\]$/);
});
