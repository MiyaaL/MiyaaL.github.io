"use strict";

// Keeps the Supabase Free-tier project active by running a light PostgREST read
// on the public fitness plan snapshot. When the project is unreachable or
// paused and SUPABASE_ACCESS_TOKEN is provided, calls the Supabase Management
// API to restore the project and waits until PostgREST responds again.

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, "..", "_config.yml");
const MANAGEMENT_API_BASE = "https://api.supabase.com/v1";
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_POLL_INTERVAL_MS = 15000;
const DEFAULT_MAX_WAIT_MS = 300000;

function stripQuotes(value) {
  const trimmed = String(value || "").trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function readPlanConfig(configPath) {
  const source = fs.readFileSync(configPath || DEFAULT_CONFIG_PATH, "utf8");
  const lines = source.split(/\r?\n/);
  let inPlan = false;
  let supabaseUrl = "";
  let publishableKey = "";
  for (const line of lines) {
    if (/^plan:\s*$/.test(line)) {
      inPlan = true;
      continue;
    }
    if (inPlan && /^\S/.test(line)) {
      inPlan = false;
    }
    if (!inPlan) {
      continue;
    }
    const urlMatch = line.match(/^\s+supabase_url:\s*(.+?)\s*$/);
    if (urlMatch) {
      supabaseUrl = stripQuotes(urlMatch[1]);
    }
    const keyMatch = line.match(/^\s+supabase_publishable_key:\s*(.+?)\s*$/);
    if (keyMatch) {
      publishableKey = stripQuotes(keyMatch[1]);
    }
  }
  return { supabaseUrl, publishableKey };
}

function projectRefFromUrl(url) {
  const match = String(url || "").match(/^https?:\/\/([a-z0-9-]+)\.supabase\.co(?:\/|$)/i);
  return match ? match[1] : "";
}

function dashboardUrl(ref) {
  return ref ? `https://supabase.com/dashboard/project/${ref}` : "https://supabase.com/dashboard";
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, Object.assign({}, init, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

async function pingPublicPlan({ supabaseUrl, publishableKey, fetchImpl, timeoutMs }) {
  const base = String(supabaseUrl || "").replace(/\/+$/, "");
  const endpoint = `${base}/rest/v1/fitness_plan_public?select=plan_key,updated_at&plan_key=eq.fitness&limit=1`;
  try {
    const response = await fetchWithTimeout(fetchImpl, endpoint, {
      method: "GET",
      headers: {
        apikey: publishableKey,
        Authorization: `Bearer ${publishableKey}`,
        Accept: "application/json"
      }
    }, timeoutMs);
    const body = typeof response.text === "function" ? await response.text() : "";
    return {
      ok: Boolean(response.ok),
      status: Number(response.status || 0),
      body: body.slice(0, 240),
      error: null
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      body: "",
      error: error && error.message ? String(error.message) : String(error)
    };
  }
}

function isResumableFailure(ping) {
  if (!ping || ping.ok) {
    return false;
  }
  return ping.status === 0 || ping.status === 540 || ping.status >= 500;
}

async function getProjectStatus({ projectRef, accessToken, fetchImpl, timeoutMs }) {
  const response = await fetchWithTimeout(
    fetchImpl,
    `${MANAGEMENT_API_BASE}/projects/${encodeURIComponent(projectRef)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json"
      }
    },
    timeoutMs
  );
  const text = typeof response.text === "function" ? await response.text() : "";
  if (!response.ok) {
    throw new Error(`Management API GET /projects/${projectRef} failed with HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch (_) {
    parsed = {};
  }
  return String(parsed.status || "UNKNOWN").toUpperCase();
}

async function restoreProject({ projectRef, accessToken, fetchImpl, timeoutMs }) {
  const response = await fetchWithTimeout(
    fetchImpl,
    `${MANAGEMENT_API_BASE}/projects/${encodeURIComponent(projectRef)}/restore`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json"
      }
    },
    timeoutMs
  );
  const text = typeof response.text === "function" ? await response.text() : "";
  if (!response.ok) {
    throw new Error(`Management API POST /projects/${projectRef}/restore failed with HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  return response.status;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runKeepAlive(options) {
  const opts = options || {};
  const env = opts.env || process.env;
  const fetchImpl = opts.fetch || globalThis.fetch;
  const sleep = opts.sleep || defaultSleep;
  const log = opts.log || ((message) => console.log(message));
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;
  const pollIntervalMs = Number(opts.pollIntervalMs) >= 0 ? Number(opts.pollIntervalMs) : DEFAULT_POLL_INTERVAL_MS;
  const maxWaitMs = Number(opts.maxWaitMs) >= 0 ? Number(opts.maxWaitMs) : DEFAULT_MAX_WAIT_MS;

  const fileConfig = opts.config || readPlanConfig(opts.configPath);
  const supabaseUrl = env.SUPABASE_URL || fileConfig.supabaseUrl || "";
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY || fileConfig.publishableKey || "";
  const projectRef = env.SUPABASE_PROJECT_REF || projectRefFromUrl(supabaseUrl);
  const accessToken = (env.SUPABASE_ACCESS_TOKEN || "").trim();

  if (!supabaseUrl || !publishableKey) {
    throw new Error("Missing supabase_url or supabase_publishable_key in _config.yml or environment.");
  }

  const initialPing = await pingPublicPlan({ supabaseUrl, publishableKey, fetchImpl, timeoutMs });
  if (initialPing.ok) {
    log(`Supabase project ${projectRef || supabaseUrl} is active (HTTP ${initialPing.status}).`);
    return { action: "active", status: initialPing.status };
  }

  const failureSummary = initialPing.status
    ? `HTTP ${initialPing.status}${initialPing.body ? ` (${initialPing.body})` : ""}`
    : (initialPing.error || "network error");
  log(`Initial PostgREST ping failed: ${failureSummary}`);

  if (!isResumableFailure(initialPing)) {
    throw new Error(`PostgREST ping returned non-resumable error (${failureSummary}). Check publishable key and RLS policies.`);
  }

  if (!accessToken) {
    throw new Error(
      `Supabase project ${projectRef || supabaseUrl} is unreachable (${failureSummary}) and SUPABASE_ACCESS_TOKEN is not set. ` +
      `Configure the SUPABASE_ACCESS_TOKEN GitHub Actions secret for automatic resume, or resume manually at ${dashboardUrl(projectRef)}.`
    );
  }

  if (!projectRef) {
    throw new Error("Could not derive Supabase project ref from supabase_url; set SUPABASE_PROJECT_REF to enable auto-resume.");
  }

  const projectStatus = await getProjectStatus({ projectRef, accessToken, fetchImpl, timeoutMs });
  log(`Supabase Management API reports project ${projectRef} status: ${projectStatus}`);

  let restoreTriggered = false;
  if (projectStatus.includes("INACTIVE") || projectStatus.includes("PAUSE")) {
    const restoreStatus = await restoreProject({ projectRef, accessToken, fetchImpl, timeoutMs });
    restoreTriggered = true;
    log(`Triggered restore for project ${projectRef} (HTTP ${restoreStatus}); waiting for PostgREST to recover...`);
  } else if (projectStatus === "RESTORING" || projectStatus === "COMING_UP") {
    log(`Project ${projectRef} is already starting (${projectStatus}); waiting for PostgREST to recover...`);
  } else if (projectStatus === "ACTIVE_HEALTHY") {
    log(`Project ${projectRef} reports ACTIVE_HEALTHY; retrying PostgREST ping...`);
  } else {
    throw new Error(`Project ${projectRef} is in unexpected state ${projectStatus}; manual check required at ${dashboardUrl(projectRef)}.`);
  }

  const deadline = Date.now() + maxWaitMs;
  let lastPing = initialPing;
  let attempts = 0;
  while (attempts === 0 || Date.now() < deadline) {
    if (attempts > 0 || restoreTriggered || projectStatus === "RESTORING" || projectStatus === "COMING_UP") {
      await sleep(pollIntervalMs);
    }
    attempts += 1;
    lastPing = await pingPublicPlan({ supabaseUrl, publishableKey, fetchImpl, timeoutMs });
    if (lastPing.ok) {
      log(`Supabase project ${projectRef} recovered after ${attempts} check(s) (HTTP ${lastPing.status}).`);
      return { action: restoreTriggered ? "resumed" : "recovered", status: lastPing.status, attempts };
    }
    const statusLabel = lastPing.status ? `HTTP ${lastPing.status}` : (lastPing.error || "unreachable");
    log(`Poll ${attempts}: still unreachable (${statusLabel})`);
    if (Date.now() >= deadline) {
      break;
    }
  }

  const finalStatus = await getProjectStatus({ projectRef, accessToken, fetchImpl, timeoutMs }).catch(() => projectStatus);
  throw new Error(
    `Supabase project ${projectRef} did not become reachable within ${Math.round(maxWaitMs / 1000)}s ` +
    `(current status: ${finalStatus}). Check ${dashboardUrl(projectRef)}.`
  );
}

if (require.main === module) {
  runKeepAlive().catch((error) => {
    console.error(error && error.message ? error.message : String(error));
    process.exitCode = 1;
  });
}

module.exports = {
  readPlanConfig,
  projectRefFromUrl,
  dashboardUrl,
  pingPublicPlan,
  isResumableFailure,
  runKeepAlive
};
