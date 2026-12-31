"use strict";

// Shared DOM harness for the private quant dashboard tests.
const { JSDOM } = require("jsdom");
const { readSource, settle } = require("./dom.js");

const OWNER = { user: { id: "owner" } };

function quantPageHtml() {
  const source = readSource("quant/index.html").replace(/^---\n[\s\S]*?\n---\n/, "");
  const html = source.replace(/\{\{\s*([^}]*?)\s*\}\}/g, (match, expression) => {
    if (expression.includes("supabase_url")) return "https://example.supabase.co";
    if (expression.includes("supabase_publishable_key")) return "test-key";
    throw new Error("Unhandled Liquid expression in quant/index.html: " + match);
  });
  if (/\{%|\{\{/.test(html)) throw new Error("quant/index.html contains Liquid this helper does not render");
  return '<!doctype html><html lang="en"><head><title>Quant</title></head><body><main>' + html + "</main></body></html>";
}

function createQuantClient(options) {
  const settings = options || {};
  const calls = [];
  let session = settings.session === undefined ? null : settings.session;
  const listeners = [];
  return {
    calls,
    auth: {
      async getSession() { calls.push("getSession"); return { data: { session }, error: null }; },
      async signInWithOAuth(args) { calls.push(["signInWithOAuth", args]); return { data: {}, error: null }; },
      async signOut() { calls.push("signOut"); session = null; return { error: null }; },
      onAuthStateChange(callback) { listeners.push(callback); return { data: { subscription: { unsubscribe() {} } } }; }
    },
    async rpc(name, args) {
      calls.push(["rpc", name, args]);
      if (settings.rpcError) return { data: null, error: { message: settings.rpcError } };
      const kind = (args && args.p_kind) || "paper";
      if (kind === "data") return { data: settings.dataRows || [], error: null };
      return { data: settings.rows || [], error: null };
    }
  };
}

async function loadQuantPage(client, options) {
  const settings = typeof options === "string" ? { url: options } : (options || {});
  const dom = new JSDOM(quantPageHtml(), {
    url: settings.url || "https://miyaal.github.io/quant/",
    runScripts: "outside-only",
    pretendToBeVisual: true
  });
  const { window } = dom;
  if (settings.now != null) {
    window.Date.now = () => settings.now;
  }
  window.QuantDashboardClient = client;
  window.eval(readSource("assets/js/quant-core.js"));
  window.eval(readSource("assets/js/quant-app.js"));
  await settle();
  return {
    window,
    $: (selector) => window.document.querySelector(selector),
    $$: (selector) => Array.from(window.document.querySelectorAll(selector))
  };
}

module.exports = { OWNER, quantPageHtml, createQuantClient, loadQuantPage, settle };
