(function (root, factory) {
  "use strict";

  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.PlanStore = api;
  }
}(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var CACHE_KEY = "miyaal-plan-public-v1";
  var DEFAULT_TIMEOUT_MS = 8000;
  var UNREACHABLE_PATTERN = /failed to fetch|fetch failed|load failed|networkerror|network request failed|timed?\s*out|err_name_not_resolved|econnrefused|enotfound|etimedout/i;
  var PAUSED_PATTERN = /\b540\b|project\s+is\s+paused/i;

  function safeStorage(storage) {
    return storage || {
      getItem: function () { return null; },
      setItem: function () {},
      removeItem: function () {}
    };
  }

  function projectRefFromUrl(url) {
    var match = String(url || "").match(/^https?:\/\/([a-z0-9-]+)\.supabase\.co(?:\/|$)/i);
    return match ? match[1] : "";
  }

  function dashboardUrl(url) {
    var ref = projectRefFromUrl(url);
    return ref ? "https://supabase.com/dashboard/project/" + ref : "https://supabase.com/dashboard";
  }

  function withStatus(error, status) {
    if (!status || (error && (error.status || error.statusCode))) {
      return error;
    }
    var copy = new Error(error && error.message ? error.message : "Sync failed");
    if (error && typeof error === "object") {
      Object.keys(error).forEach(function (key) {
        copy[key] = error[key];
      });
    }
    copy.status = status;
    return copy;
  }

  function normalizeError(error, options) {
    var opts = options || {};
    var message = error && error.message ? String(error.message) : "Sync failed";
    var normalized = new Error(message);
    normalized.cause = error;
    normalized.code = error && error.code ? error.code : "sync_error";
    var status = Number(error && (error.status || error.statusCode) || 0);
    if (status > 0) {
      normalized.status = status;
    }
    if (normalized.message.indexOf("version_conflict") >= 0) {
      normalized.code = "version_conflict";
      return normalized;
    }
    if (normalized.message.indexOf("not_plan_owner") >= 0) {
      normalized.code = "not_plan_owner";
      return normalized;
    }
    if (normalized.code === "not_configured") {
      return normalized;
    }
    if (status === 540 || normalized.code === "supabase_paused" || PAUSED_PATTERN.test(normalized.message)) {
      normalized.code = "supabase_paused";
      normalized.status = status || 540;
      return normalized;
    }
    var timedOut = Boolean(
      (error && (error.code === "request_timeout" || error.name === "AbortError")) ||
      /timed?\s*out/i.test(normalized.message)
    );
    var isNetworkFailure = Boolean(
      timedOut ||
      normalized.code === "supabase_unreachable" ||
      normalized.code === "browser_offline" ||
      (error && error.name === "AuthRetryableFetchError") ||
      (status >= 500 && status < 600) ||
      UNREACHABLE_PATTERN.test(normalized.message)
    );
    if (isNetworkFailure) {
      var browserOffline = typeof opts.offline === "boolean"
        ? opts.offline
        : (typeof navigator !== "undefined" && navigator.onLine === false);
      normalized.code = browserOffline ? "browser_offline" : "supabase_unreachable";
      if (timedOut) {
        normalized.timedOut = true;
      }
    }
    return normalized;
  }

  function createSupabaseAdapter(config, options) {
    var settings = config || {};
    var dependencies = options || {};
    var storage = safeStorage(dependencies.storage || (typeof localStorage !== "undefined" ? localStorage : null));
    var supabaseGlobal = dependencies.supabase || (typeof globalThis !== "undefined" ? globalThis.supabase : null);
    var fetchImpl = dependencies.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    var timeoutMs = Number(dependencies.timeoutMs) > 0 ? Number(dependencies.timeoutMs) : DEFAULT_TIMEOUT_MS;
    var configured = Boolean(settings.url && settings.publishableKey && supabaseGlobal && supabaseGlobal.createClient);

    function timedFetch(input, init) {
      if (!fetchImpl) {
        return Promise.reject(new Error("fetch_unavailable"));
      }
      if (typeof AbortController === "undefined") {
        return Promise.resolve(fetchImpl(input, init));
      }
      var controller = new AbortController();
      var timedOut = false;
      var callerSignal = init && init.signal;
      var onCallerAbort = null;
      if (callerSignal) {
        if (callerSignal.aborted) {
          controller.abort(callerSignal.reason);
        } else {
          onCallerAbort = function () { controller.abort(callerSignal.reason); };
          callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        }
      }
      var timer = setTimeout(function () {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      var requestInit = Object.assign({}, init || {}, { signal: controller.signal });
      function cleanup() {
        clearTimeout(timer);
        if (callerSignal && onCallerAbort) {
          callerSignal.removeEventListener("abort", onCallerAbort);
        }
      }
      return Promise.resolve(fetchImpl(input, requestInit)).then(function (response) {
        cleanup();
        if (response && response.status === 540) {
          var paused = new Error("Supabase project is paused (HTTP 540)");
          paused.status = 540;
          paused.code = "supabase_paused";
          throw paused;
        }
        return response;
      }, function (error) {
        cleanup();
        if (timedOut) {
          var timeoutError = new Error("Supabase request timed out");
          timeoutError.code = "request_timeout";
          throw timeoutError;
        }
        throw error;
      });
    }

    var clientOptions = {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    };
    if (fetchImpl) {
      clientOptions.global = { fetch: timedFetch };
    }
    var client = configured
      ? supabaseGlobal.createClient(settings.url, settings.publishableKey, clientOptions)
      : null;

    function cachedPublic() {
      try {
        var value = storage.getItem(CACHE_KEY);
        return value ? JSON.parse(value) : null;
      } catch (_) {
        return null;
      }
    }

    function cachePublic(record) {
      if (!record) {
        return;
      }
      try {
        storage.setItem(CACHE_KEY, JSON.stringify(record));
      } catch (_) {
        // A failed cache must never block the live plan.
      }
    }

    async function loadPublic() {
      if (!client) {
        return { record: cachedPublic(), offline: true, configured: false };
      }
      try {
        var response = await client
          .from("fitness_plan_public")
          .select("version,snapshot,updated_at")
          .eq("plan_key", "fitness")
          .maybeSingle();
        if (response.error) {
          throw withStatus(response.error, response.status);
        }
        var record = response.data ? {
          version: response.data.version,
          snapshot: response.data.snapshot,
          updatedAt: response.data.updated_at
        } : null;
        cachePublic(record);
        return { record: record, offline: false, configured: true };
      } catch (error) {
        var cached = cachedPublic();
        if (cached) {
          return { record: cached, offline: true, configured: true, error: normalizeError(error) };
        }
        throw normalizeError(error);
      }
    }

    async function getSession() {
      if (!client) {
        return null;
      }
      var response = await client.auth.getSession();
      if (response.error) {
        throw normalizeError(withStatus(response.error, response.status));
      }
      return response.data.session;
    }

    async function signIn() {
      if (!client) {
        throw normalizeError({ message: "supabase_not_configured", code: "not_configured" });
      }
      var redirectTo = settings.redirectTo || (typeof location !== "undefined"
        ? location.origin + "/plan/"
        : undefined);
      var response = await client.auth.signInWithOAuth({
        provider: "github",
        options: { redirectTo: redirectTo }
      });
      if (response.error) {
        throw normalizeError(withStatus(response.error, response.status));
      }
      return response.data;
    }

    async function signOut() {
      if (!client) {
        return;
      }
      var response = await client.auth.signOut();
      if (response.error) {
        throw normalizeError(withStatus(response.error, response.status));
      }
    }

    async function loadPrivate() {
      if (!client) {
        throw normalizeError({ message: "supabase_not_configured", code: "not_configured" });
      }
      var response = await client.rpc("load_private_fitness_plan");
      if (response.error) {
        throw normalizeError(withStatus(response.error, response.status));
      }
      var row = Array.isArray(response.data) ? response.data[0] : response.data;
      if (!row) {
        return null;
      }
      return {
        version: Number(row.version || 0),
        state: row.state,
        updatedAt: row.updated_at
      };
    }

    async function save(expectedVersion, state, snapshot) {
      if (!client) {
        throw normalizeError({ message: "supabase_not_configured", code: "not_configured" });
      }
      var response = await client.rpc("save_fitness_plan", {
        p_expected_version: Number(expectedVersion || 0),
        p_state: state,
        p_snapshot: snapshot
      });
      if (response.error) {
        throw normalizeError(withStatus(response.error, response.status));
      }
      var version = Array.isArray(response.data) ? response.data[0] : response.data;
      var record = {
        version: Number(version),
        snapshot: Object.assign({}, snapshot, { version: Number(version) }),
        updatedAt: new Date().toISOString()
      };
      cachePublic(record);
      return record;
    }

    function onAuthChange(callback) {
      if (!client) {
        return function () {};
      }
      var subscription = client.auth.onAuthStateChange(function (event, session) {
        callback(event, session);
      });
      return function () {
        if (subscription.data && subscription.data.subscription) {
          subscription.data.subscription.unsubscribe();
        }
      };
    }

    return {
      kind: "supabase",
      configured: configured,
      loadPublic: loadPublic,
      loadPrivate: loadPrivate,
      save: save,
      getSession: getSession,
      signIn: signIn,
      signOut: signOut,
      onAuthChange: onAuthChange,
      cachedPublic: cachedPublic
    };
  }

  return {
    createSupabaseAdapter: createSupabaseAdapter,
    normalizeError: normalizeError,
    dashboardUrl: dashboardUrl
  };
}));
