import { test } from "node:test";
import assert from "node:assert/strict";
import { Comms, MAX_MESSAGES, cleanText } from "../comms.js";

function make() {
  const sent = [];
  return { comms: new Comms((type, payload) => sent.push({ type, payload })), sent };
}

test("post validates, cleans and broadcasts", () => {
  const { comms, sent } = make();
  assert.throws(() => comms.post({ from: "Drums", text: "   " }), /empty/);
  assert.throws(() => comms.post({ text: "Hi" }), /name/);
  const m = comms.post({ from: " Drums ", fromId: "a", text: "More\nclick  in my ears", category: "mix", to: "Monitors" });
  assert.equal(m.text, "More click in my ears");
  assert.equal(m.from, "Drums");
  assert.equal(m.to, "Monitors");
  assert.equal(m.urgent, false);
  assert.deepEqual(m.acks, []);
  assert.equal(sent.at(-1).type, "comms-message");
  assert.equal(cleanText("x".repeat(500), 200).length, 200);
});

test("acks are recorded once per device/name and broadcast", () => {
  const { comms, sent } = make();
  const m = comms.post({ from: "Guitar", text: "Broken string", urgent: true });
  comms.ack(m.id, { name: "Tech", clientId: "t1" });
  comms.ack(m.id, { name: "Tech", clientId: "t1" });
  comms.ack(m.id, { name: "FOH", clientId: "f1" });
  assert.deepEqual(m.acks.map((a) => a.name), ["Tech", "FOH"]);
  assert.equal(sent.filter((s) => s.type === "comms-ack").length, 2);
  assert.equal(comms.ack("nope", { name: "x" }), null);
});

test("roster lists unique names of connected devices", () => {
  const { comms } = make();
  const a = {}, b = {}, c = {};
  comms.hello(a, { name: "Drums", clientId: "1" });
  comms.hello(b, { name: "drums", clientId: "2" });
  comms.hello(c, { name: "FOH", clientId: "3" });
  assert.deepEqual(comms.roster(), ["Drums", "FOH"]);
  comms.leave(c);
  assert.deepEqual(comms.roster(), ["Drums"]);
});

test("keeps only the most recent messages", () => {
  const { comms } = make();
  for (let i = 0; i < MAX_MESSAGES + 5; i++) comms.post({ from: "A", text: `m${i}` });
  assert.equal(comms.messages.length, MAX_MESSAGES);
  assert.equal(comms.messages[0].text, "m5");
  comms.clear();
  assert.equal(comms.messages.length, 0);
});
