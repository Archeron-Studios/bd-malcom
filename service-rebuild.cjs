const path = require("path");
const { execSync } = require("child_process");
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

svc.on("error", (err) => {
  console.error("Service error:", err);
  process.exit(1);
});

function runBuild() {
  console.log("Running prisma generate...");
  execSync("npm run prisma:generate", { stdio: "inherit", cwd: __dirname });

  console.log("Applying database migrations...");
  execSync("npm run migrate:deploy", { stdio: "inherit", cwd: __dirname });

  console.log("Cleaning and building...");
  execSync("npm run clean && npm run build", { stdio: "inherit", cwd: __dirname, shell: true });
}

function installService() {
  svc.once("install", () => {
    console.log("Service installed. Starting...");
    svc.start();
  });

  svc.once("start", () => {
    console.log("Rebuild complete. Service started.");
  });

  svc.once("alreadyinstalled", () => {
    console.error("Service is already installed. Run npm run service:uninstall first.");
    process.exit(1);
  });

  svc.install();
}

function onServiceRemoved() {
  try {
    runBuild();
  } catch (err) {
    console.error("Build failed:", err.message);
    process.exit(1);
  }
  installService();
}

svc.once("uninstall", () => {
  console.log("Service uninstalled.");
  onServiceRemoved();
});

svc.once("alreadyuninstalled", () => {
  console.log("Service was not installed.");
  onServiceRemoved();
});

console.log("Stopping and uninstalling service...");
svc.uninstall();
