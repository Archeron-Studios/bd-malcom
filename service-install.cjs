const path = require("path");
const { Service } = require("node-windows");

const scriptPath = path.join(__dirname, "dist", "index.js");

const svc = new Service({
  name: "BD Malcom Bot",
  description: "Discord bot for the Black Dagger ArmA 3 Community",
  script: scriptPath,
  wait: 3,
  grow: 1,
  maxRestarts: 5,
});

svc.on("install", () => {
  console.log("Service installed. Starting...");
  svc.start();
});

svc.on("alreadyinstalled", () => {
  console.log("Service is already installed.");
});

svc.on("start", () => {
  console.log("Service started.");
});

svc.on("error", (err) => {
  console.error("Service error:", err);
});

svc.install();

