import { SteamLogSession, type LogRequest } from './steamvrLogSession.ts';

const session = new SteamLogSession();
self.onmessage = async ({ data }: MessageEvent<LogRequest>) => {
  try {
    self.postMessage({ result: await session.run(data) });
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
};
