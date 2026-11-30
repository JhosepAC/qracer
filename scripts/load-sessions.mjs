import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createHistogram, monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createRelay } from "../apps/relay-local/src/server.ts";
import { pairedPeers } from "./session-client.mjs";

const summary = (histogram) => ({
  samples: Number(histogram.count),
  p50: histogram.percentile(50) / 1e6,
  p95: histogram.percentile(95) / 1e6,
  max: histogram.max / 1e6,
});
export async function runSessionLoad({ rooms = 8, seconds = 300 } = {}) {
  if (
    !Number.isInteger(rooms) ||
    rooms < 1 ||
    rooms > 8 ||
    !Number.isInteger(seconds) ||
    seconds < 1 ||
    seconds > 300
  )
    throw Error("Load bounds: 1–8 local rooms, 1–300 seconds");
  const relay = createRelay({ allowedOrigins: ["https://load.example"] });
  const records = [];
  const peers = [];
  let timer;
  const eventLoop = monitorEventLoopDelay({ resolution: 10 });
  try {
    relay.server.listen(0, "127.0.0.1");
    await once(relay.server, "listening");
    const base = `http://127.0.0.1:${relay.server.address().port}`;
    for (let i = 0; i < rooms; i++) {
      const metrics = {
        sent: 0,
        received: 0,
        statesSent: 0,
        statesReceived: 0,
        errors: 0,
        nonMonotonic: 0,
        last: -1,
      };
      const age = createHistogram(),
        rtt = createHistogram();
      const pending = [0, 0];
      const heartbeat = (frame, side) => {
        if (frame.type === "HEARTBEAT" && pending[side]) {
          rtt.record(Math.max(1, Math.round((performance.now() - pending[side]) * 1e6)));
          pending[side] = 0;
        }
        if (frame.type === "ERROR") metrics.errors++;
      };
      const pair = await pairedPeers(
        base,
        "https://load.example",
        (frame) => {
          heartbeat(frame, 0);
          if (frame.type !== "INPUT") return;
          if (frame.seq <= metrics.last) metrics.nonMonotonic++;
          metrics.last = frame.seq;
          metrics.received++;
          age.record(Math.max(1, Math.round((performance.now() - frame.captured) * 1e6)));
        },
        (frame) => {
          heartbeat(frame, 1);
          if (frame.type === "DRIVE_STATE") metrics.statesReceived++;
        },
      );
      peers.push(pair);
      records.push({ metrics, age, rtt, pending });
    }
    let ninthDenied = null;
    if (rooms === 8)
      ninthDenied =
        (
          await fetch(`${base}/session`, {
            method: "POST",
            headers: { Origin: "https://load.example" },
          })
        ).status === 429;
    const cpu = process.cpuUsage(),
      heapStart = process.memoryUsage().heapUsed;
    let heapPeak = heapStart;
    const start = performance.now();
    let inputAt = start,
      stateAt = start,
      heartbeatAt = start,
      sampleAt = start;
    let failure;
    eventLoop.enable();
    timer = setInterval(() => {
      try {
        const now = performance.now();
        const inputDue = now >= inputAt,
          stateDue = now >= stateAt,
          heartbeatDue = now >= heartbeatAt;
        if (inputDue) inputAt = Math.max(inputAt + 1000 / 30, now);
        if (stateDue) stateAt = Math.max(stateAt + 200, now);
        if (heartbeatDue) heartbeatAt = now + 1000;
        for (const [index, pair] of peers.entries()) {
          const record = records[index],
            m = record.metrics;
          if (inputDue) {
            pair.phone.send({
              type: "INPUT",
              epoch: pair.epoch,
              seq: ++m.sent,
              captured: now,
              input: { steer: 0.1, throttle: 0.5, brake: 0, boost: false, assist: false },
            });
          }
          if (stateDue) {
            pair.host.send({
              type: "DRIVE_STATE",
              epoch: pair.epoch,
              mode: "racing",
              speed: 80,
              integrity: 3,
              nitro: 1,
            });
            m.statesSent++;
          }
          if (heartbeatDue)
            for (const [side, peer] of [pair.host, pair.phone].entries()) {
              if (!record.pending[side]) {
                record.pending[side] = now;
                peer.send({ type: "HEARTBEAT", epoch: pair.epoch });
              }
            }
        }
        if (now >= sampleAt) {
          heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
          sampleAt = now + 5000;
        }
      } catch {
        failure = "Socket stopped accepting bounded traffic";
        clearInterval(timer);
      }
    }, 5);
    await sleep(seconds * 1000);
    clearInterval(timer);
    await sleep(150);
    eventLoop.disable();
    const elapsedMs = performance.now() - start;
    const used = process.cpuUsage(cpu);
    const report = {
      experiment: "F13-eight-local-rooms",
      scope:
        "Native Node/ws loopback; harness and relay share one process; no GPU or physical-phone claim",
      seconds,
      elapsedMs,
      ninthDenied,
      failure: failure ?? null,
      cpuSeconds: (used.user + used.system) / 1e6,
      heap: {
        start: heapStart,
        peak: heapPeak,
        end: process.memoryUsage().heapUsed,
        forcedGC: false,
      },
      eventLoopMs: { p95: eventLoop.percentile(95) / 1e6, max: eventLoop.max / 1e6 },
      rooms: records.map(({ metrics, age, rtt }) => ({
        ...metrics,
        deliveryRatio: metrics.received / metrics.sent,
        inputAgeMs: summary(age),
        heartbeatRttMs: summary(rtt),
      })),
    };
    report.passed =
      !failure &&
      (rooms !== 8 || ninthDenied) &&
      report.rooms.every(
        (r) =>
          r.deliveryRatio >= 0.95 &&
          r.statesReceived === r.statesSent &&
          !r.errors &&
          !r.nonMonotonic &&
          r.heartbeatRttMs.samples > 0,
      );
    return report;
  } finally {
    clearInterval(timer);
    eventLoop.disable();
    for (const pair of peers) {
      pair.host.close();
      pair.phone.close();
    }
    await relay.close();
  }
}
if (import.meta.main) {
  const source = {
    commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    tree: execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim(),
    dirty: Boolean(execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim()),
  };
  const { values } = parseArgs({
    options: {
      seconds: { type: "string", default: "300" },
      rooms: { type: "string", default: "8" },
      output: { type: "string", default: "artifacts/beta/local-load.json" },
    },
  });
  const result = await runSessionLoad({
    seconds: Number(values.seconds),
    rooms: Number(values.rooms),
  });
  const output = resolve(values.output);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(
    output,
    JSON.stringify({ ...result, source, measuredAt: new Date().toISOString() }, null, 2),
  );
  console.log(JSON.stringify(result));
  if (!result.passed) process.exitCode = 1;
}
