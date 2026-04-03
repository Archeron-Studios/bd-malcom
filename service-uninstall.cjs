const path = require("path");
const { Service } = require("node-windows");

const scriptPath = path.join(__dirname, "dist", "index.js");

const svc = new Service({
  name: "BD Malcom Bot",
  script: scriptPath,
});

svc.on("uninstall", () => {
  console.log("Service uninstalled.");
});

svc.uninstall();

