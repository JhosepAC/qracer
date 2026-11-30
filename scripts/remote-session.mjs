import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pairedPeers } from "../scripts/session-client.mjs";

const { values } = parseArgs({
  options: {
    key: { type: "string" },
    output: { type: "string", default: "artifacts/beta/remote-session.json" },
  },
});
if (!values.key) throw Error("An ignored operator key file is required");
execFileSync("git", ["check-ignore", "--quiet", "--", values.key]);
const key = (await readFile(values.key, "utf8")).trim();
if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid operator key format");
const relay = "https://qracer-f13-beta.jhosep-ac.workers.dev";
const origin = "https://qracer-f13-beta.pages.dev";
const source = {
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  tree: execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim(),
  dirty: Boolean(
    execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
      encoding: "utf8",
    }).trim(),
  ),
};
const sorted = (values) => [...values].sort((a, b) => a - b);
const stats = (values) => {
  const data = sorted(values);
  return {
    samples: data.length,
    p50: data[Math.floor(data.length * 0.5)] ?? null,
    p95: data[Math.floor(data.length * 0.95)] ?? null,
    max: data.at(-1) ?? null,
  };
};
const denied = async (headers) =>
  (
    await fetch(`${relay}/session`, {
      method: "POST",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    })
  ).status;
const noKeyStatus = await denied({ Origin: origin });
const foreignOriginStatus = await denied({
  Origin: "https://foreign.invalid",
  Authorization: `Bearer ${key}`,
});
if (noKeyStatus !== 403 || foreignOriginStatus !== 403)
  throw Error("Remote admission guard failed; stop and inspect reservation usage");
let sent = 0,
  received = 0,
  statesSent = 0,
  statesReceived = 0,
  errors = 0,
  reordered = 0,
  last = 0;
const ages = [],
  rtts = [],
  pingAt = [null, null];
let timer, pair;
try {
  pair = await pairedPeers(
    relay,
    origin,
    (frame) => {
      if (frame.type === "INPUT") {
        received++;
        if (frame.seq <= last) reordered++;
        last = frame.seq;
        ages.push(performance.now() - frame.captured);
      }
      if (frame.type === "HEARTBEAT" && pingAt[0] !== null) {
        rtts.push(performance.now() - pingAt[0]);
        pingAt[0] = null;
      }
      if (frame.type === "ERROR") errors++;
    },
    (frame) => {
      if (frame.type === "DRIVE_STATE") statesReceived++;
      if (frame.type === "HEARTBEAT" && pingAt[1] !== null) {
        rtts.push(performance.now() - pingAt[1]);
        pingAt[1] = null;
      }
      if (frame.type === "ERROR") errors++;
    },
    { Authorization: `Bearer ${key}` },
  );
  const start = performance.now();
  let nextInput = start,
    nextState = start,
    nextPing = start;
  let failure = null;
  await new Promise((resolve) => {
    timer = setInterval(() => {
      const now = performance.now();
      if (now - start >= 60000) {
        clearInterval(timer);
        return resolve();
      }
      try {
        if (now >= nextInput) {
          pair.phone.send({
            type: "INPUT",
            epoch: pair.epoch,
            seq: ++sent,
            captured: now,
            input: { steer: 0, throttle: 0, brake: 0, boost: false, assist: false },
          });
          nextInput = now - nextInput > 1000 / 30 ? now + 1000 / 30 : nextInput + 1000 / 30;
        }
        if (now >= nextState) {
          pair.host.send({
            type: "DRIVE_STATE",
            epoch: pair.epoch,
            mode: "racing",
            speed: 0,
            integrity: 3,
            nitro: 1,
          });
          statesSent++;
          nextState = now + 200;
        }
        if (now >= nextPing) {
          for (const [index, peer] of [pair.host, pair.phone].entries())
            if (pingAt[index] === null) {
              pingAt[index] = now;
              peer.send({ type: "HEARTBEAT", epoch: pair.epoch });
            }
          nextPing = now + 1000;
        }
      } catch {
        failure = "Socket became unavailable";
        clearInterval(timer);
        resolve();
      }
    }, 5);
  });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const report = {
    experiment: "F13-controlled-remote-session",
    source,
    relay,
    origin,
    seconds: 60,
    scope:
      "One authorized room; Node endpoints on this PC through Cloudflare WSS; no physical-phone or provider-billing claim",
    noKeyStatus,
    foreignOriginStatus,
    sent,
    received,
    statesSent,
    statesReceived,
    errors,
    reordered,
    inputRoundTripThroughRelayMs: stats(ages),
    heartbeatRttMs: stats(rtts),
    failure,
    reservation: { blocks: 1, requestUnits: 12000, gbSeconds: 125, sharedAccountQuota: true },
    passed:
      !failure &&
      sent >= 1700 &&
      received / sent >= 0.95 &&
      statesReceived / statesSent >= 0.95 &&
      errors === 0 &&
      reordered === 0,
    measuredAt: new Date().toISOString(),
  };
  // Only bounded counters and aggregates leave the process. No credentials or packet histories.
  await mkdir("artifacts/beta", { recursive: true });
  await writeFile(values.output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  if (!report.passed) process.exitCode = 1;
} finally {
  clearInterval(timer);
  try {
    pair?.host.send({ type: "END" });
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 200));
  pair?.host.close();
  pair?.phone.close();
}
