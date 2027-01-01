import type { Express } from "express";
import { cloudNotice } from "../sync/cloud-notice.js";
import { readConnection } from "../sync/cloud-connection.js";
import { connectCloudDeviceFlow } from "../sync/cloud-pending.js";

/** The upload banner of the local screens and its reconnect button. */
export function registerCloudRoutes(app: Express, home: string, env: NodeJS.ProcessEnv, log: (line: string) => void): void {
  let pending: Promise<string> | null = null;
  app.get("/api/cloud/notice", (_req, res) => { res.json({ notice: cloudNotice(home) }); });
  app.post("/api/cloud/reconnect", async (_req, res) => {
    const connection = readConnection(home);
    if (connection === null) { res.status(409).json({ error: "not_connected" }); return; }
    pending ??= new Promise<string>((resolve, reject) => {
      connectCloudDeviceFlow(home, {
        origin: connection.origin, env,
        io: { err() {}, out: text => {
          const url = /https?:\/\/\S+\/connections\/\?code=\S+/.exec(text)?.[0];
          if (url !== undefined) resolve(url);
        } },
      }).catch((error: unknown) => {
        log(`reconnect failed: ${(error as Error).message}`);
        reject(error);
      }).finally(() => { pending = null; });
    });
    try {
      res.json({ url: await pending });
    } catch (error) {
      res.status(502).json({ error: (error as { code?: string }).code ?? "reconnect_failed" });
    }
  });
}
