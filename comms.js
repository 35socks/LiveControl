/**
 * comms.js — "Comms": short messages between crew and artists
 * (quick presets like "More vocals in my ears" or "Show stop", or typed text).
 *
 * Messages live in memory (the most recent MAX_MESSAGES); devices that join
 * late get them on connect. Who is online ("roster") comes from the name each
 * device announces over its /comms WebSocket.
 */

import { randomUUID } from "crypto";

export const MAX_MESSAGES = 150;
const MAX_TEXT = 200;
const MAX_NAME = 40;

// Trim, drop control characters, collapse whitespace, cap length.
export function cleanText(value, max) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

const sameName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;

export class Comms {
  /** @param {(type: string, payload: any) => void} send broadcast to comms sockets */
  constructor(send) {
    this.send = send;
    this.messages = [];
    this.clients = new Map(); // ws → { name, clientId }
  }

  roster() {
    const names = [];
    for (const { name } of this.clients.values()) {
      if (name && !names.some((n) => sameName(n, name))) names.push(name);
    }
    return names.sort((a, b) => a.localeCompare(b));
  }

  snapshot() {
    // serverTime lets each device correct for its own clock being off.
    return { messages: this.messages, roster: this.roster(), serverTime: Date.now() };
  }

  hello(ws, payload) {
    this.clients.set(ws, {
      name: cleanText(payload?.name, MAX_NAME),
      clientId: cleanText(payload?.clientId, 64),
    });
    this.send("comms-roster", this.roster());
  }

  leave(ws) {
    if (this.clients.delete(ws)) this.send("comms-roster", this.roster());
  }

  post(input) {
    const text = cleanText(input?.text, MAX_TEXT);
    if (!text) throw new Error("Message is empty");
    const from = cleanText(input?.from, MAX_NAME);
    if (!from) throw new Error("Set your name before sending");
    const message = {
      id: randomUUID(),
      from,
      fromId: cleanText(input?.fromId, 64),
      to: cleanText(input?.to, MAX_NAME), // "" = everyone
      text,
      category: cleanText(input?.category, 24) || "general",
      urgent: !!input?.urgent,
      ts: Date.now(),
      acks: [],
    };
    this.messages.push(message);
    if (this.messages.length > MAX_MESSAGES) this.messages.splice(0, this.messages.length - MAX_MESSAGES);
    this.send("comms-message", message);
    return message;
  }

  ack(id, input) {
    const message = this.messages.find((m) => m.id === id);
    if (!message) return null;
    const name = cleanText(input?.name, MAX_NAME) || "Someone";
    const clientId = cleanText(input?.clientId, 64);
    if (!message.acks.some((a) => (clientId && a.clientId === clientId) || sameName(a.name, name))) {
      message.acks.push({ name, clientId, ts: Date.now() });
      this.send("comms-ack", { id, acks: message.acks });
    }
    return message;
  }

  clear() {
    this.messages = [];
    this.send("comms-clear", null);
  }
}
