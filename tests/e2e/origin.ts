import { networkInterfaces } from "node:os";

// Use an actual local interface so QR coverage needs no Chromium-only DNS flag,
// third-party resolver or edits to the developer's hosts file.
const address = Object.values(networkInterfaces())
  .flat()
  .find((item) => item?.family === "IPv4" && !item.internal)?.address;
export const pairingOrigin = `http://${address ?? "127.0.0.1"}:4173`;
export const hasLanOrigin = Boolean(address);
