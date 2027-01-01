const http = require("http");
const https = require("https");
const crypto = require("crypto");
const localUpdate = require("./local-update.js");

const port = Number(process.env.PORT || 8081);
const host = process.env.HOST || "127.0.0.1";
const appServerOrigin = process.env.AIS_APP_SERVER_ORIGIN || "http://127.0.0.1:19081";
const appServerToken = process.env.AIS_GATEWAY_SHARED_SECRET || "";
const yandexGeocoderApiKey = process.env.YANDEX_GEOCODER_API_KEY || "";
const dgisApiKey = process.env.DGIS_API_KEY || process.env.TWOGIS_API_KEY || "";
const appServerRetryDelays = [0, 250, 500, 1000, 1500, 2000, 2500];
const maxProxyRequestBytes = 48 * 1024 * 1024;
const localDocumentServicesHealthPath = "/api/local-document-services/health";
const ocrHealthUrl = process.env.AIS_OCR_HEALTH_URL || "http://127.0.0.1:8083/health";
const documentEditingHealthUrl = process.env.AIS_DOCUMENT_EDITING_HEALTH_URL
  || process.env.AIS_DOCUMENT_CONVERSION_HEALTH_URL
  || "http://127.0.0.1:8082/healthcheck";
const trustedRemoteAppOrigins = new Set(
  String(process.env.AIS_REMOTE_APP_ORIGINS || "https://edu-plus.ru,https://www.edu-plus.ru")
    .split(",")
    .map((value) => normalizeOrigin(value))
    .filter(Boolean)
);

function send(res, status, body, contentType = "text/plain; charset=utf-8", headers = {}) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    ...headers
  });
  res.end(body);
}

function normalizeOrigin(value) {
  try {
    return new URL(String(value || "").trim()).origin;
  } catch {
    return "";
  }
}

function isLoopbackAddress(value) {
  const address = String(value || "").trim().toLowerCase();
  return address === "127.0.0.1"
    || address === "::1"
    || address === "::ffff:127.0.0.1";
}

function isLoopbackHostname(value) {
  const hostname = String(value || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname === "::1") return true;
  const parts = hostname.split(".");
  return parts.length === 4
    && parts[0] === "127"
    && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function getEffectivePort(url, fallbackProtocol = "http:") {
  if (url.port) return url.port;
  const protocol = url.protocol || fallbackProtocol;
  return protocol === "https:" ? "443" : "80";
}

function isSameRequestOrigin(req, origin) {
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    const requestHost = String(req.headers.host || "").trim().toLowerCase();
    if (originUrl.host.toLowerCase() === requestHost) return true;

    const requestUrl = new URL(`http://${requestHost}`);
    const sameLoopbackMachine = isLoopbackHostname(originUrl.hostname)
      && isLoopbackHostname(requestUrl.hostname)
      && isLoopbackAddress(req.socket.remoteAddress);
    return sameLoopbackMachine
      || (
        originUrl.hostname.toLowerCase() === requestUrl.hostname.toLowerCase()
        && getEffectivePort(originUrl) === getEffectivePort(requestUrl)
      );
  } catch {
    return false;
  }
}

function isRemoteDocumentServicePath(pathname) {
  return pathname === localDocumentServicesHealthPath
    || pathname === "/api/students/education-documents/local-upload"
    || pathname === "/api/documents/template-reveal-local"
    || pathname === "/api/contracts/student-document"
    || pathname.startsWith("/api/contracts/student-document-preview/")
    || pathname.startsWith("/api/students/recognize-documents/")
    || pathname === "/api/students/import-database"
    || pathname.startsWith("/api/students/import-database/")
    || pathname === "/api/students/export-database"
    || pathname.startsWith("/api/students/export-database/")
    || pathname === "/api/photos"
    || pathname === "/api/student-photo"
    || pathname.startsWith("/api/local-documents/");
}

function hasTrustedForwardedGatewayIdentity(req) {
  const providedToken = String(req.headers["x-ais-gateway-token"] || "");
  const userId = String(req.headers["x-ais-user-id"] || "").trim();
  const role = String(req.headers["x-ais-user-role"] || "").trim();
  if (!appServerToken || !providedToken || !userId || !["admin", "manager", "partner"].includes(role)) {
    return false;
  }
  const expected = Buffer.from(appServerToken, "utf8");
  const actual = Buffer.from(providedToken, "utf8");
  return expected.length === actual.length
    && expected.length > 0
    && crypto.timingSafeEqual(expected, actual);
}

function getRequestAccessContext(req, url) {
  const origin = normalizeOrigin(req.headers.origin);
  const crossOrigin = Boolean(origin) && !isSameRequestOrigin(req, origin);
  const trustedForwardedGatewayIdentity = isLoopbackAddress(req.socket.remoteAddress)
    && hasTrustedForwardedGatewayIdentity(req);
  const trustedRemoteService = crossOrigin
    && trustedRemoteAppOrigins.has(origin)
    && isLoopbackAddress(req.socket.remoteAddress)
    && isRemoteDocumentServicePath(url.pathname);
  return {
    origin,
    crossOrigin,
    trustedRemoteService,
    trustedForwardedGatewayIdentity,
    attachGatewayIdentity: Boolean(appServerToken) && isLoopbackAddress(req.socket.remoteAddress),
    forwardedHost: trustedRemoteService ? new URL(origin).host : String(req.headers.host || `${host}:${port}`)
  };
}

function getRemoteServiceCorsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Requested-With, X-Document-Generation-Id",
    "Access-Control-Allow-Private-Network": "true",
    "Access-Control-Expose-Headers": "Content-Disposition, X-Generated-Document-Format, X-Generated-Document-File-Name, X-Document-Conversion-Fallback, X-Document-Conversion-Error, X-Document-Preview-Token, X-Document-Preview-Expires-At, X-Document-Preview-Server-Time, X-Document-Preview-Revision, X-Document-Editor-Available, X-Yandex-Disk-Saved, X-Yandex-Disk-Path, X-Yandex-Disk-Error, X-Local-Document-Saved, X-Local-Document-Path, X-Local-Document-Error, X-Local-Document-Cancelled, X-Local-Document-Revealed, X-Local-Document-Reveal-Error, X-AIS-Processing, X-Additional-Documents-Result",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin, Access-Control-Request-Private-Network"
  };
}

async function testHttpService(url, timeoutMilliseconds = 1800) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMilliseconds);
  try {
    const response = await fetch(url, {
      method: "GET",
      cache: "no-store",
      signal: controller.signal
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function readHttpServiceHealth(url, timeoutMilliseconds = 1800) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMilliseconds);
  try {
    const response = await fetch(url, {
      method: "GET",
      cache: "no-store",
      signal: controller.signal
    });
    if (!response.ok) return null;
    const payload = await response.json().catch(() => null);
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function handleLocalDocumentServicesHealth(req, res, accessContext) {
  const [appServerHealth, ocrServiceAvailable, documentEditingServiceAvailable] = await Promise.all([
    readHttpServiceHealth(new URL("/api/health", appServerOrigin).toString()),
    testHttpService(ocrHealthUrl),
    testHttpService(documentEditingHealthUrl)
  ]);
  const appServerAvailable = appServerHealth?.ok === true;
  const ocrAvailable = appServerAvailable && ocrServiceAvailable;
  const documentConversionAvailable = appServerAvailable
    && appServerHealth.highQualityPdfConversionAvailable === true;
  const documentEditingAvailable = appServerAvailable && documentEditingServiceAvailable;
  const workstation = process.env.AIS_CLOUD_CLIENT === "1" && !accessContext.trustedRemoteService;
  const payload = JSON.stringify({
    ok: appServerAvailable && (
      ocrAvailable || documentConversionAvailable || documentEditingAvailable
    ),
    appServerAvailable,
    ...(workstation ? { standaloneUi: true } : {}),
    ocrAvailable,
    documentConversionAvailable,
    documentEditingAvailable,
    localDocumentsAvailable: appServerAvailable && !workstation
      && appServerHealth.localDocumentsAvailable === true,
    studentAwardLocalUploadAvailable: appServerAvailable && !workstation
      && appServerHealth.studentAwardLocalUploadAvailable === true,
    openDocumentsLocally: appServerAvailable && !workstation
      && appServerHealth.openDocumentsLocally === true
  });
  const headers = accessContext.trustedRemoteService
    ? getRemoteServiceCorsHeaders(accessContext.origin)
    : {};
  headers["X-AIS-Processing"] = "local-docker";
  send(
    res,
    200,
    req.method === "HEAD" ? "" : payload,
    "application/json; charset=utf-8",
    headers
  );
}

function normalizePostalIndex(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits.length === 6 ? digits : "";
}

function normalizeAddressQuery(query) {
  return String(query || "")
    .replace(/^индекс\s+/i, "")
    .replace(/(^|[\s,])пр-?т\.?(?=([\s,]|$))/giu, "$1проспект")
    .replace(/(^|[\s,])пр\.?(?=([\s,]|$))/giu, "$1проспект")
    .replace(/(^|[\s,])ул\.?(?=([\s,]|$))/giu, "$1улица")
    .replace(/(^|[\s,])пер\.?(?=([\s,]|$))/giu, "$1переулок")
    .replace(/(^|[\s,])наб\.?(?=([\s,]|$))/giu, "$1набережная")
    .replace(/(^|[\s,])пл\.?(?=([\s,]|$))/giu, "$1площадь")
    .replace(/(^|[\s,])ш\.?(?=([\s,]|$))/giu, "$1шоссе")
    .replace(/,\s*(?:кв|квартира|оф|офис|пом|помещение|комн|комната)\.?\s*[^,]+/giu, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function findPostalIndexWith2gis(query) {
  if (!dgisApiKey) return "";
  const address = normalizeAddressQuery(query);
  if (!address) return "";
  const searchParams = new URLSearchParams({
    key: dgisApiKey,
    q: address,
    locale: "ru_RU",
    type: "building",
    fields: "items.address,items.full_address_name",
    page_size: "3"
  });
  const response = await fetch(`https://catalog.api.2gis.com/3.0/items/geocode?${searchParams.toString()}`, {
    headers: {
      "Accept": "application/json",
      "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.6",
      "User-Agent": "WebAIS/1.0 local postal index lookup"
    }
  });
  if (!response.ok) return "";
  const data = await response.json();
  const items = data?.result?.items || [];
  for (const item of items) {
    const index = normalizePostalIndex(item?.address?.postcode);
    if (index) return index;
  }
  return "";
}

async function findPostalIndexWithYandexGeocoder(query) {
  if (!yandexGeocoderApiKey) return "";
  const address = normalizeAddressQuery(query);
  if (!address) return "";
  const searchParams = new URLSearchParams({
    apikey: yandexGeocoderApiKey,
    geocode: address,
    format: "json",
    lang: "ru_RU",
    results: "5"
  });
  const response = await fetch(`https://geocode-maps.yandex.ru/v1/?${searchParams.toString()}`, {
    headers: {
      "Accept": "application/json",
      "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.6",
      "User-Agent": "WebAIS/1.0 local postal index lookup"
    }
  });
  if (!response.ok) return "";
  const data = await response.json();
  const items = data?.response?.GeoObjectCollection?.featureMember || [];
  for (const item of items) {
    const metadata = item?.GeoObject?.metaDataProperty?.GeocoderMetaData;
    const kind = metadata?.kind || "";
    const index = normalizePostalIndex(metadata?.Address?.postal_code);
    if (index && kind === "house") return index;
  }
  for (const item of items) {
    const metadata = item?.GeoObject?.metaDataProperty?.GeocoderMetaData;
    const index = normalizePostalIndex(metadata?.Address?.postal_code);
    if (index && !/000$/.test(index)) return index;
  }
  return "";
}

async function findPostalIndexWithNominatim(query) {
  const address = normalizeAddressQuery(query);
  if (!address) return "";
  const searchParams = new URLSearchParams({
    format: "jsonv2",
    addressdetails: "1",
    limit: "5",
    countrycodes: "ru",
    q: address
  });
  const response = await fetch(`https://nominatim.openstreetmap.org/search?${searchParams.toString()}`, {
    headers: {
      "Accept": "application/json",
      "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.6",
      "User-Agent": "WebAIS/1.0 local postal index lookup"
    }
  });
  if (!response.ok) return "";
  const results = await response.json();
  if (!Array.isArray(results)) return "";
  for (const result of results) {
    const hasHouse = Boolean(result?.address?.house_number);
    const addressIndex = normalizePostalIndex(result?.address?.postcode);
    if (addressIndex && !(hasHouse && /000$/.test(addressIndex))) return addressIndex;
    const displayIndex = normalizePostalIndex(result?.display_name);
    if (displayIndex && !(hasHouse && /000$/.test(displayIndex))) return displayIndex;
  }
  return "";
}

async function handlePostalIndex(req, res, url) {
  const query = String(url.searchParams.get("query") || "").trim();
  if (!query) {
    send(res, 400, JSON.stringify({ index: "" }), "application/json; charset=utf-8");
    return;
  }
  try {
    const yandexIndex = await findPostalIndexWithYandexGeocoder(query);
    if (yandexIndex) {
      send(res, 200, JSON.stringify({ index: yandexIndex, source: "Yandex Geocoder" }), "application/json; charset=utf-8");
      return;
    }
    const dgisIndex = await findPostalIndexWith2gis(query);
    if (dgisIndex) {
      send(res, 200, JSON.stringify({ index: dgisIndex, source: "2GIS" }), "application/json; charset=utf-8");
      return;
    }
    const index = await findPostalIndexWithNominatim(query);
    send(res, 200, JSON.stringify({ index, source: index ? "OpenStreetMap Nominatim" : "" }), "application/json; charset=utf-8");
  } catch (error) {
    send(res, 200, JSON.stringify({ index: "", source: "" }), "application/json; charset=utf-8");
  }
}

function readProxyRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxProxyRequestBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(new Error("Пакет данных превышает допустимый размер."));
        return;
      }
      resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0));
    });
    req.on("error", reject);
  });
}

function isRetryableAppServerError(error) {
  return ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(String(error?.code || ""));
}

function forwardToAppServer(req, res, body, accessContext, attempt = 0) {
  const target = new URL(req.url, appServerOrigin);
  const forwardedGatewayIdentity = accessContext.trustedForwardedGatewayIdentity
    ? {
        "x-ais-session-id": req.headers["x-ais-session-id"],
        "x-ais-user-id": req.headers["x-ais-user-id"],
        "x-ais-user-login": req.headers["x-ais-user-login"],
        "x-ais-user-name": req.headers["x-ais-user-name"],
        "x-ais-user-role": req.headers["x-ais-user-role"],
        "x-ais-employee-id": req.headers["x-ais-employee-id"]
      }
    : null;
  const headers = {
    ...req.headers,
    "x-forwarded-host": accessContext.forwardedHost,
    "x-forwarded-proto": accessContext.trustedRemoteService ? "https" : "http",
    "x-forwarded-for": req.socket.remoteAddress || ""
  };
  for (const name of [
    "x-ais-gateway-token",
    "x-ais-session-id",
    "x-ais-user-id",
    "x-ais-user-login",
    "x-ais-user-name",
    "x-ais-user-role",
    "x-ais-employee-id"
  ]) delete headers[name];
  if (accessContext.attachGatewayIdentity) {
    headers["x-ais-gateway-token"] = appServerToken;
    if (forwardedGatewayIdentity) {
      Object.entries(forwardedGatewayIdentity).forEach(([name, value]) => {
        if (value !== undefined && value !== null && String(value).trim()) headers[name] = String(value);
      });
    } else if (accessContext.trustedRemoteService) {
      headers["x-ais-session-id"] = "local-browser-services";
      headers["x-ais-user-id"] = "local-browser-services";
      headers["x-ais-user-login"] = "local-services";
      headers["x-ais-user-name"] = "Local services";
      headers["x-ais-user-role"] = "manager";
    }
  }
  delete headers["transfer-encoding"];
  headers["content-length"] = String(body.length);
  let appServerConnected = false;
  const proxyReq = http.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port,
    method: req.method,
    path: `${target.pathname}${target.search}`,
    headers
  }, (proxyRes) => {
    const responseHeaders = { ...proxyRes.headers };
    if (accessContext.trustedRemoteService) {
      Object.assign(responseHeaders, getRemoteServiceCorsHeaders(accessContext.origin));
      responseHeaders["x-ais-processing"] = "local-docker";
    }
    res.writeHead(proxyRes.statusCode || 502, responseHeaders);
    proxyRes.pipe(res);
  });
  proxyReq.once("socket", (socket) => {
    if (socket.connecting) socket.once("connect", () => { appServerConnected = true; });
    else appServerConnected = true;
  });

  proxyReq.on("error", (error) => {
    const nextAttempt = attempt + 1;
    const requestCanBeRepeated = !appServerConnected
      || ["GET", "HEAD", "OPTIONS"].includes(String(req.method || "GET").toUpperCase());
    if (
      !res.headersSent
      && requestCanBeRepeated
      && isRetryableAppServerError(error)
      && nextAttempt < appServerRetryDelays.length
    ) {
      setTimeout(
        () => forwardToAppServer(req, res, body, accessContext, nextAttempt),
        appServerRetryDelays[nextAttempt]
      );
      return;
    }
    if (!res.headersSent) {
      send(
        res,
        502,
        JSON.stringify({
          error: `Сервер приложения ${appServerOrigin} не ответил после автоматического восстановления. Повторите операцию.`
        }),
        "application/json; charset=utf-8"
      );
      return;
    }
    res.destroy();
  });

  proxyReq.end(body);
}

async function proxyToAppServer(req, res, accessContext) {
  try {
    const body = await readProxyRequestBody(req);
    forwardToAppServer(req, res, body, accessContext);
  } catch (error) {
    if (!res.headersSent) {
      send(res, 413, JSON.stringify({ error: error.message }), "application/json; charset=utf-8");
    }
  }
}

// BEGIN standalone API
// A workstation installs the UI and document tools, but has no copy of users or
// shared data. Keep the site's secure session in this process only. Neither LAN
// servers nor the existing signed document tunnel use this path.
function createClientApiBridge(requestHttps = https.request) {
  const sessions = new Map();
  const authority = "127.0.0.1:" + port;
  const origin = "http://" + authority;
  const cookieName = "AIS_WORKSTATION";
  const cookieOptions = "; Path=/; HttpOnly; SameSite=Strict";
  const inputHeaders = ["accept", "content-type", "content-length", "range", "if-range", "if-none-match",
    "x-requested-with", "x-document-generation-id", "x-ais-document-queue", "x-ais-pdf-background"];
  const outputHeaders = ["content-type", "content-length", "content-disposition", "content-range", "accept-ranges",
    "content-encoding", "retry-after", "etag", "last-modified", "content-security-policy", "x-additional-documents-result"];
  const allowedData = new Set(["/data/seed.js", "/data/program-registry.js", "/data/program-payment-registry.js",
    "/data/max-messenger-icon.png"]);
  const localRoutes = new Set(["/api/health", "/api/postal-index", "/api/local-document-services/health",
    "/api/contracts/student-document-preview/editor-file", "/api/contracts/student-document-preview/editor-callback",
    "/api/students/education-documents/local-upload"]);

  function syncSession(path, previous, upstream, headers) {
    const values = [].concat(upstream.headers["set-cookie"] || []);
    const cookie = values.reverse().find(value => value.startsWith("AIS_SESSION="));
    const id = cookie?.slice("AIS_SESSION=".length).split(";")[0];
    if (path === "/api/auth/logout" || (cookie && (!id || id === "deleted" || /;\s*max-age=0\b/i.test(cookie)))) {
      sessions.delete(previous);
      headers["set-cookie"] = cookieName + "=; Max-Age=0" + cookieOptions;
      return;
    }
    if (!id || !/^[a-zA-Z0-9,-]{16,256}$/.test(id)) return;
    if (previous && !sessions.has(previous)) return; // A later logout or login superseded this response.
    if (sessions.get(previous)?.id === id && path !== "/api/auth/login") return;
    sessions.delete(previous);
    while (sessions.size >= 256) sessions.delete(sessions.keys().next().value);
    const key = crypto.randomBytes(32).toString("hex");
    sessions.set(key, { id, expires: Date.now() + 12 * 60 * 60 * 1000 });
    headers["set-cookie"] = cookieName + "=" + key + cookieOptions;
  }

  return function bridge(req, res, url) {
    const path = url.pathname;
    if (localRoutes.has(path) || path.startsWith("/api/local-update/") || path.startsWith("/api/document-conversion/source/")) return false;
    if (!path.startsWith("/api/") && !allowedData.has(path) && path !== "/send-mail.php") return false;
    const fail = (status, error) => {
      if (!res.headersSent && !res.destroyed) send(res, status, JSON.stringify({ ok: false, error }), "application/json; charset=utf-8");
      else if (!res.writableEnded) res.destroy();
      return true;
    };
    const source = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    if (!isLoopbackAddress(req.socket.remoteAddress) || req.headers.host !== authority || url.origin !== origin
      || (source !== undefined && source !== origin) || (site && site !== "same-origin" && site !== "none")
      || (!["GET", "HEAD"].includes(req.method) && source !== origin && site !== "same-origin")) {
      return fail(403, "Откройте локальную АИС по адресу " + origin + "/.");
    }
    if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(req.method)
      || req.url.startsWith("//") || /\\|%(?:2f|5c|00|0d|0a)/i.test(path)) return fail(400, "Недопустимый запрос.");
    const now = Date.now();
    for (const [key, record] of sessions) if (record.expires <= now) sessions.delete(key);
    const localId = /(?:^|;\s*)AIS_WORKSTATION=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || "")?.[1];
    const session = sessions.get(localId);
    const headers = {};
    for (const name of inputHeaders) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    if (source) headers.origin = "https://edu-plus.ru";
    if (session) headers.cookie = "AIS_SESSION=" + session.id;
    if (path === "/api/auth/logout" && req.method === "POST") {
      // Logging out locally must also work if the site is temporarily unavailable.
      sessions.delete(localId);
      res.setHeader("Set-Cookie", cookieName + "=; Max-Age=0" + cookieOptions);
    }
    // Fixed HTTPS destination, no user-supplied host, redirects or retry of writes.
    const unavailable = () => fail(502, "Не удалось связаться с общей базой АИС. Проверьте подключение к интернету.");
    const upstream = requestHttps({
      hostname: "edu-plus.ru", path: "/lms" + path + url.search, method: req.method, headers
    }, remote => {
      remote.on("error", unavailable);
      if (remote.statusCode >= 300 && remote.statusCode < 400 && remote.statusCode !== 304) {
        remote.resume();
        unavailable();
        return;
      }
      const result = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
      for (const [name, value] of Object.entries(remote.headers)) {
        if (outputHeaders.includes(name) || /^x-(?:ais-(?:processing|document-queue|pdf-background)$|document-|generated-document-|local-document-|frdo-|yandex-disk-)/.test(name)) {
          result[name] = value;
        }
      }
      syncSession(path, session ? localId : "", remote, result);
      if (res.destroyed || res.headersSent) { remote.destroy(); return; }
      res.writeHead(remote.statusCode, result);
      remote.pipe(res);
    });
    upstream.on("error", unavailable);
    upstream.setTimeout(300000, () => upstream.destroy(new Error("Shared API timeout")));
    req.once("aborted", () => upstream.destroy());
    res.once("close", () => { if (!res.writableEnded) upstream.destroy(); });
    req.pipe(upstream);
    return true;
  };
}
// END standalone API
const clientApiBridge = process.env.AIS_CLOUD_CLIENT === "1" ? createClientApiBridge() : null;

// Only a browser on this machine can confirm a BAT or shortcut launch, even on a LAN server.
const openedLaunches = new Map();
function handleDesktopLaunch(req, res, url) {
  const id = /^\/api\/local-launch\/([a-f0-9]{32})$/.exec(url.pathname)?.[1];
  if (!isLoopbackAddress(req.socket.localAddress) || !id || req.url !== url.pathname) return send(res, 404, "Not found");
  const authority = "127.0.0.1:" + port;
  const headers = req.headers;
  if (!isLoopbackAddress(req.socket.remoteAddress) || headers.host !== authority || headers.cookie
    || headers.authorization || headers["transfer-encoding"] || Number(headers["content-length"] || 0) !== 0) {
    return send(res, 403, "Forbidden");
  }
  const now = Date.now();
  for (const [key, expires] of openedLaunches) if (expires <= now) openedLaunches.delete(key);
  if (req.method === "GET" && headers.origin === undefined) {
    return send(res, 200, JSON.stringify({ opened: openedLaunches.has(id) }), "application/json; charset=utf-8");
  }
  if (req.method !== "POST" || headers.origin !== "http://" + authority || headers["x-requested-with"] !== "AIS-Web"
    || (headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "same-origin")) return send(res, 403, "Forbidden");
  openedLaunches.delete(id);
  if (openedLaunches.size >= 64) openedLaunches.delete(openedLaunches.keys().next().value);
  openedLaunches.set(id, now + 60000);
  return send(res, 204, "");
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${host}:${port}`}`);
  if (url.pathname === "/api/local-launch" || url.pathname.startsWith("/api/local-launch/")) return handleDesktopLaunch(req, res, url);
  const accessContext = getRequestAccessContext(req, url);
  if (accessContext.crossOrigin && !accessContext.trustedRemoteService) {
    console.warn(
      `Cross-origin request denied: ${req.method || "GET"} ${url.pathname}; `
      + `origin=${accessContext.origin || "(none)"}; host=${req.headers.host || "(none)"}; `
      + `remote=${req.socket.remoteAddress || "(unknown)"}`
    );
    send(res, 403, "Cross-origin request denied.");
    return;
  }
  if (req.method === "OPTIONS" && accessContext.trustedRemoteService) {
    send(res, 204, "", "text/plain; charset=utf-8", getRemoteServiceCorsHeaders(accessContext.origin));
    return;
  }
  if (url.pathname === "/api/local-update/status" && !accessContext.trustedRemoteService) {
    if (req.method === "GET") {send(res,200,JSON.stringify({protocol:1,...localUpdate.readStatus(__dirname)}),"application/json; charset=utf-8");return;}
    if (req.method !== "POST" || !req.headers.origin || !isSameRequestOrigin(req,req.headers.origin)
      || !String(req.headers["content-type"]||"").startsWith("application/json")) {send(res,403,"Forbidden");return;}
    let body="";
    req.on("data",chunk=>{body+=chunk;if(body.length>1024)req.destroy();});
    req.on("end",()=>{
      try {
        const data=JSON.parse(body);
        localUpdate.writeLease(__dirname,data.id,data.ready,data.release===true);
        if(data.updateNow===true || data.retryUpdate===true){
          try {
            if(data.release===true)throw Error("Окно системы уже закрывается.");
            if(data.updateNow===true && data.retryUpdate===true)throw Error("Выберите одно действие обновления.");
            if(data.retryUpdate===true)localUpdate.requestUpdateRetry(__dirname,data);
            else localUpdate.requestImmediateUpdate(__dirname,data);
          } catch(error){send(res,409,JSON.stringify({error:error.message}),"application/json; charset=utf-8");return;}
        }
        send(res,200,JSON.stringify({protocol:1,...localUpdate.readStatus(__dirname),...(data.updateNow===true?{updateNowAccepted:true}:{}),...(data.retryUpdate===true?{retryAccepted:true}:{})}),"application/json; charset=utf-8");
      }
      catch {send(res,400,"Invalid update status request");}
    });
    return;
  }
  if (localUpdate.BLOCKING.has(localUpdate.readStatus(__dirname).phase) && !["/api/health","/api/local-update/runtime","/local-update-client.js"].includes(url.pathname)) {
    if(req.method === "GET" && ["/","/index.html"].includes(url.pathname)) {
      send(res,503,'<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Обновление АИС</title><body style="background:#edf4ef;font:16px Segoe UI;padding:32px"><h1>Обновление системы</h1><p>Дождитесь завершения. Страница откроется автоматически.</p><script src="local-update-client.js?v=maintenance" defer></script></body></html>',"text/html; charset=utf-8",{"Retry-After":"5"});return;
    }
    send(res,503,JSON.stringify({error:"Выполняется обновление локальной системы. Дождитесь завершения."}),"application/json; charset=utf-8",{"Retry-After":"5"});return;
  }
  if (
    ["GET", "HEAD"].includes(String(req.method || "GET").toUpperCase())
    && url.pathname === localDocumentServicesHealthPath
  ) {
    handleLocalDocumentServicesHealth(req, res, accessContext).catch((error) => {
      if (!res.headersSent) {
        send(res, 500, JSON.stringify({ ok: false, error: error.message }), "application/json; charset=utf-8");
      }
    });
    return;
  }
  if (url.pathname === "/api/postal-index") {
    handlePostalIndex(req, res, url);
    return;
  }
  if (clientApiBridge && !accessContext.trustedRemoteService && !accessContext.trustedForwardedGatewayIdentity
    && clientApiBridge(req, res, url)) return;
  proxyToAppServer(req, res, accessContext);
});

// A standalone installation starts this gateway after setup, after a reboot,
// and when the updater restarts the servers of an existing workstation.
function ensureWorkstationShortcut() {
  if (process.platform !== "win32" || process.env.AIS_CLOUD_CLIENT !== "1" || process.env.AIS_SERVICE_MODE === "1"
    || host !== "127.0.0.1" || port !== 8081) return;
  const path = require("node:path");
  if (!require("node:fs").existsSync(path.join(__dirname, ".runtime", "standalone-install.json"))) return;
  const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = path.join(__dirname, "scripts", "desktop-ais.ps1");
  require("node:child_process").execFile(shell, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "RemoteSigned",
    "-WindowStyle", "Hidden", "-File", script, "-Install"
  ], { cwd: __dirname, windowsHide: true, timeout: 30000 }, (error, stdout, stderr) => {
    if (error) console.warn("Не удалось создать ярлык АИС на рабочем столе:", stderr.trim() || error.message);
  });
}

server.listen(port, host, () => {
  console.log(`Web AIS local server: http://${host}:${port}/ -> ${appServerOrigin}`);
  ensureWorkstationShortcut();
});
