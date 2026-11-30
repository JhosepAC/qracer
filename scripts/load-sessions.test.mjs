import { expect, it } from "vitest";
import { runSessionLoad } from "./load-sessions.mjs";

it("drives eight authenticated rooms concurrently, denies a ninth and tears down all sockets", async () => {
  const result = await runSessionLoad({ seconds: 2 });
  expect(result.passed).toBe(true);
  expect(result.ninthDenied).toBe(true);
  expect(result.rooms).toHaveLength(8);
  for (const room of result.rooms) {
    expect(room.received).toBeGreaterThan(40);
    expect(room.statesReceived).toBeGreaterThanOrEqual(9);
    expect(room.heartbeatRttMs.samples).toBeGreaterThan(0);
  }
  expect(JSON.stringify(result)).not.toMatch(/token|sdp|candidate|steer/);
});
it("refuses accidental unbounded or remote-scale load before opening a server", async () => {
  for (const options of [{ rooms: 9 }, { rooms: 0 }, { seconds: 301 }, { seconds: NaN }])
    await expect(runSessionLoad(options)).rejects.toThrow("Load bounds");
});
