import { prepareRuntime } from "./base/lib/prepareRuntime.js";

prepareRuntime();

const { default: CustomClient } = await import("./base/classes/CustomClient.js");
const { startAdminServer } = await import("./web/adminServer.js");

const client = new CustomClient();
startAdminServer(client);
client.Init();
