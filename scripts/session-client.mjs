import { once } from "node:events";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { SESSION_BYTES, SESSION_VERSION } from "../packages/session-core/src/wire.ts";

const { WebSocket } = createRequire(new URL("../apps/relay-local/package.json", import.meta.url))(
  "ws",
);
/** Native test peer: bounded control inbox, no input history or credential logging. */
export async function sessionPeer(base, origin, room, receive = () => {}) {
  const socket = new WebSocket(`${base.replace(/^http/, "ws")}/session/ws/${room}`, {
    origin,
    handshakeTimeout: 5000,
    maxPayload: SESSION_BYTES,
    perMessageDeflate: false,
  });
  const inbox = [];
  socket.on("error", () => {});
  socket.on("message", (raw, binary) => {
    try {
      if (binary) throw Error("Unexpected binary response");
      const frame = JSON.parse(String(raw));
      receive(frame);
      if (["STATE", "INVITE", "RESUME", "ERROR"].includes(frame.type)) {
        if (inbox.length >= 32) throw Error("Control inbox overflow");
        inbox.push(frame);
      }
    } catch {
      socket.terminate();
    }
  });
  try {
    await once(socket, "open");
  } catch {
    socket.terminate();
    throw Error("Session upgrade failed");
  }
  const send = (frame) => {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 8192)
      throw Error("Session not writable");
    const raw = JSON.stringify(frame);
    if (Buffer.byteLength(raw) > SESSION_BYTES) throw Error("Test frame exceeds wire limit");
    socket.send(raw);
  };
  return {
    socket,
    send,
    auth: (role, token) => send({ type: "AUTH", version: SESSION_VERSION, role, token }),
    async next(type, match = () => true, timeout = 5000) {
      const until = performance.now() + timeout;
      do {
        const index = inbox.findIndex((frame) => frame.type === type && match(frame));
        if (index >= 0) return inbox.splice(index, 1)[0];
        if (socket.readyState === WebSocket.CLOSED) break;
        await sleep(10);
      } while (performance.now() < until);
      throw Error(`Expected session frame unavailable: ${type}`);
    },
    close() {
      inbox.length = 0;
      socket.terminate();
    },
  };
}

export async function pairedPeers(base, origin, receiveHost, receivePhone, headers = {}) {
  const response = await fetch(`${base}/session`, {
    method: "POST",
    headers: { ...headers, Origin: origin },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (response.status !== 201) throw Error(`Session admission failed: ${response.status}`);
  const creation = await response.json();
  let host, phone;
  try {
    host = await sessionPeer(base, origin, creation.room, receiveHost);
    host.auth("host", creation.hostToken);
    await host.next("STATE");
    host.send({ type: "ROTATE" });
    const invite = await host.next("INVITE");
    phone = await sessionPeer(base, origin, creation.room, receivePhone);
    phone.auth("invite", invite.token);
    const request = await host.next("STATE", (frame) => frame.phase === "pending");
    const pending = await phone.next("STATE", (frame) => frame.phase === "pending");
    if (pending.code !== request.code) throw Error("Approval codes differ");
    host.send({ type: "APPROVE", request: request.request });
    await phone.next("RESUME");
    const linked = await host.next("STATE", (frame) => frame.phase === "connected");
    await phone.next("STATE", (frame) => frame.phase === "connected");
    return { host, phone, epoch: linked.epoch };
  } catch (error) {
    host?.close();
    phone?.close();
    throw error;
  }
}
