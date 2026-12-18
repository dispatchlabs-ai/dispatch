#!/usr/bin/env node
import { checkCoordinatorHealth } from "./cloud-health.js";

const applicationName = process.env.COORDINATOR_HEALTH_APP_NAME?.trim() || "dispatch-coordinator-health";
try {
  await checkCoordinatorHealth({ applicationName });
} catch (error) {
  console.error(error instanceof Error ? error.message : "Coordinator health check failed.");
  process.exitCode = 1;
}
