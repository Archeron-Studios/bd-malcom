import CustomClient from "./base/classes/CustomClient.js";
import { startAdminServer } from "./web/adminServer.js";

const client = new CustomClient();
startAdminServer(client);
client.Init();