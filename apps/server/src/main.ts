import { App } from "./bootstrap/App.ts";
import { readConfig } from "./bootstrap/Config.ts";

const { appConfig, host, port } = readConfig();
const app = await App.build(appConfig, true);

async function shutdown() {
  try {
    await app.close();
  } catch (error) {
    app.log.error(error, "Server shutdown failed");
    process.exitCode = 1;
  }
}

try {
  await app.listen({ host, port });
} catch (error) {
  await shutdown();
  throw error;
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
