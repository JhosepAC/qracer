import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

// Isolate connection/simulation from GPU throughput. Graphics have separate real-model tests.
async function prepare(page: Page) {
  await page.addInitScript(() => {
    delete (window as unknown as Record<string, unknown>).RTCPeerConnection;
  });
  await page.route("**/assets/race-view-*.js", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `export async function createRaceView(container) {
        const canvas = document.createElement('canvas'); container.append(canvas);
        return { canvas, draw() {}, stats: () => ({}), dispose() { canvas.remove(); } };
      }`,
    }),
  );
}

test("measures thirty approved WSS pairings and three credential resumes", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180000);
  await prepare(page);
  await page.goto("/play/");
  await page.locator("#host-pair").click();
  const samples: { approvalMs: number; totalMs: number }[] = [];
  let resumes = 0;
  for (let trial = 0; trial < 30; trial++) {
    const handset = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    try {
      const phone = await handset.newPage();
      await prepare(phone);
      await page.locator("#pair-generate").click();
      await expect(page.locator("#host-link")).toBeVisible();
      const link = await page.locator("#host-link").inputValue();
      const opened = performance.now();
      await phone.goto(link);
      await expect(phone.locator("#pair-status")).toContainText("Esperando aprobación");
      await expect(page.locator("#host-pair-code")).toHaveText(
        (await phone.locator("#pair-code").textContent()) ?? "",
      );
      const approved = performance.now();
      await page.locator("#pair-approve").click();
      await expect(phone.locator("#pair-status")).toContainText("Mando vinculado");
      samples.push({
        approvalMs: performance.now() - approved,
        totalMs: performance.now() - opened,
      });
      if (trial % 10 === 9) {
        const epoch = Number(await phone.locator("#app").getAttribute("data-epoch"));
        await phone.reload();
        await expect(phone.locator("#app")).toHaveAttribute("data-epoch", String(epoch + 1));
        await expect(phone.locator("#pair-status")).toContainText("Mando vinculado");
        resumes++;
      }
      await page.locator("#pair-revoke").click();
      await expect(phone.locator("#pair-status")).toContainText("revocó");
      // Human-paced trials respect the existing eight control actions/second limit.
      await page.waitForTimeout(600);
    } finally {
      await handset.close();
    }
  }
  await page.locator("#pair-end").click();
  const withinTenSeconds = samples.filter((sample) => sample.totalMs <= 10000).length;
  const report = info.outputPath("pairing-measurements.json");
  await writeFile(
    report,
    JSON.stringify(
      {
        scope:
          "Automated engine pair on one PC; WSS; renderer stub; native timers; no physical-phone claim",
        engine: info.project.name,
        version: browser.version(),
        samples,
        resumes,
        withinTenSeconds,
      },
      null,
      2,
    ),
  );
  await info.attach("pairing-measurements", { path: report, contentType: "application/json" });
  expect(samples).toHaveLength(30);
  expect(withinTenSeconds / 30).toBeGreaterThanOrEqual(0.95);
  expect(resumes).toBe(3);
});

for (const fault of ["stall", "ROOM_EXPIRED", "QUOTA_EXHAUSTED"] as const) {
  test(`pauses mobile driving safely after ${fault}`, async ({ page, browser }, info) => {
    test.setTimeout(45000);
    const handset = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    let stalled = false;
    const held: (string | Buffer)[] = [];
    let queuedBytes = 0;
    let restore = () => {};
    let terminate = () => {};
    try {
      const phone = await handset.newPage();
      await prepare(page);
      await prepare(phone);
      await page.addInitScript(() => {
        const measured = { lastInput: 0, pauseAfterInputMs: 0 };
        Object.assign(window, { qracerBetaTiming: measured });
        window.WebSocket = new Proxy(window.WebSocket, {
          construct(target, args) {
            const socket = new target(args[0]);
            socket.addEventListener("message", (event) => {
              if (typeof event.data === "string" && JSON.parse(event.data).type === "INPUT")
                measured.lastInput = performance.now();
            });
            return socket;
          },
        });
        new MutationObserver(() => {
          if (document.querySelector<HTMLElement>("#app")?.dataset.mode === "paused")
            measured.pauseAfterInputMs = performance.now() - measured.lastInput;
        }).observe(document, { attributes: true, subtree: true, attributeFilter: ["data-mode"] });
      });
      await phone.routeWebSocket("**/session/ws/**", (client) => {
        const server = client.connectToServer();
        client.onMessage((raw) => {
          if (!stalled) return server.send(raw);
          queuedBytes += Buffer.byteLength(raw);
          if (queuedBytes > 8192) throw new Error("Fault queue exceeded contract budget");
          held.push(raw);
        });
        restore = () => {
          stalled = false;
          for (const raw of held.splice(0)) server.send(raw);
          queuedBytes = 0;
        };
      });
      await page.routeWebSocket("**/session/ws/**", (client) => {
        client.connectToServer();
        terminate = () => {
          client.send(JSON.stringify({ type: "ERROR", code: fault }));
          client.close({ code: 1008, reason: "Injected beta fault" });
        };
      });
      await page.goto("/play/");
      await page.locator("#host-pair").click();
      await page.locator("#pair-generate").click();
      await expect(page.locator("#host-link")).toBeVisible();
      await phone.goto(await page.locator("#host-link").inputValue());
      await page.locator("#pair-approve").click();
      await page.getByRole("button", { name: "Cerrar panel" }).click();
      await page.getByRole("button", { name: "Jugar con móvil" }).click();
      await expect(phone.locator("#drive-state")).toContainText("En carrera", { timeout: 15000 });
      await phone
        .getByRole("button", { name: "Acelerar" })
        .dispatchEvent("pointerdown", { pointerId: 1, pointerType: "touch", button: 0 });
      await expect
        .poll(async () => Number(await page.locator("#speed").textContent()))
        .toBeGreaterThan(20);
      const start = performance.now();
      if (fault === "stall") stalled = true;
      else terminate();
      await expect(page.getByRole("heading", { name: "Carrera en pausa" })).toBeVisible();
      const observedPauseMs = performance.now() - start;
      const nativeTiming = await page.evaluate(
        () =>
          (window as unknown as { qracerBetaTiming: { pauseAfterInputMs: number } })
            .qracerBetaTiming,
      );
      // This includes Playwright polling; it is not a physical input-to-pixel measurement.
      restore();
      await page.waitForTimeout(350);
      await expect(page.getByRole("heading", { name: "Carrera en pausa" })).toBeVisible();
      if (fault !== "stall") await expect(page.locator("#host-pair")).toHaveText("Conectar móvil");
      const report = info.outputPath("fault-measurements.json");
      await writeFile(
        report,
        JSON.stringify(
          {
            engine: info.project.name,
            fault,
            observedPauseMs,
            ...nativeTiming,
            scope:
              "Native clocks; real simulation/WSS; stub renderer; stall preserves ordered delivery; no physical latency claim",
          },
          null,
          2,
        ),
      );
      await info.attach("fault-measurements", { path: report, contentType: "application/json" });
      if (fault === "stall") expect(nativeTiming.pauseAfterInputMs).toBeLessThanOrEqual(250);
      await page.getByRole("button", { name: "Elegir otro recorrido" }).click();
      await page.locator("#host-pair").click();
      if (await page.locator("#pair-end").isVisible()) await page.locator("#pair-end").click();
    } finally {
      restore();
      await handset.close();
    }
  });
}
